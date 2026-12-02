using System.Data;
using System.Text.Json;
using FarmBovi.Api.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Migrations;
using MySql.Data.MySqlClient;

internal static class DatasetCommand
{
    internal static async Task<int> RunAsync(string[] args, CancellationToken ct)
    {
        if (args is ["verify-dataset", "--dataset", var dataset])
        {
            var verified = await PortableDataset.Verify(Path.GetFullPath(dataset), ct);
            Console.WriteLine($"Dataset v{verified.FormatVersion} verificado. {verified.Entities.Count} entidades.");
            return 0;
        }

        if (args is ["verify-published-dataset", "--dataset", var published])
        {
            var verified = await PortableDataset.VerifyPublished(Path.GetFullPath(published), ct);
            Console.WriteLine($"Dataset v{verified.FormatVersion} publicado: {verified.Entities.Count} entidades y {verified.Entities.Values.Sum(file => file.Rows)} filas.");
            return 0;
        }

        if (args is ["export", "--local-demo", var source, "--dataset", var output, "--source-sha", var sha])
        {
            DemoConfig.Require(sha.Length == 40 && sha.All(Uri.IsHexDigit),
                "Indica el SHA completo y comprobado de la base local.");
            var config = DemoConfig.Load(source);
            DemoConfig.Require(config.Database == "ganabivi_demo",
                "La exportación pública requiere el esquema original ganabivi_demo.");
            return await WithTarget(config, false, (db, target) =>
                Export(config, db, target, Path.GetFullPath(output), sha.ToLowerInvariant(), ct), ct);
        }

        if (args is ["import", "--presentation", var destination, "--dataset", var input])
        {
            var config = DemoConfig.LoadPresentation(destination);
            var path = Path.GetFullPath(input);
            var initialDigest = await PortableDataset.ShaFile(Path.Combine(path, PortableDataset.ManifestName), ct);
            var manifest = await PortableDataset.Verify(path, ct);
            DemoConfig.Require(await PortableDataset.ShaFile(Path.Combine(path, PortableDataset.ManifestName), ct) == initialDigest,
                "El manifiesto cambió durante la validación.");
            DemoConfig.Require(manifest.Seed == config.Seed && manifest.ReferenceDate == config.ReferenceDate,
                "La configuración del destino no corresponde a la semilla y fecha del dataset.");
            return await WithTarget(config, true, (db, target) =>
                Import(config, db, target, path, manifest, initialDigest, ct), ct);
        }

        Console.Error.WriteLine("""
            Uso:
              GanaBivi.Demo export --local-demo <secrets.json> --dataset <directorio-nuevo> --source-sha <SHA>
              GanaBivi.Demo import --presentation <secrets.json> --dataset <directorio>
              GanaBivi.Demo verify-dataset --dataset <directorio>
            """);
        return 2;
    }

    private static async Task<int> WithTarget(DemoConfig config, bool presentation,
        Func<FarmDbContext, DemoDatabase, Task<int>> operation, CancellationToken ct)
    {
        using var workspaceLock = DemoConfig.LockWorkspace(config.Directory);
        var options = new DbContextOptionsBuilder<FarmDbContext>().UseMySQL(config.ConnectionString)
            .ReplaceService<IHistoryRepository, MariaDbCompatibleHistoryRepository>().Options;
        await using var db = new FarmDbContext(options);
        db.ChangeTracker.AutoDetectChangesEnabled = false;
        await using var session = new MySqlConnection(config.ConnectionString);
        await session.OpenAsync(ct);
        var target = new DemoDatabase(session, db, presentation);
        await target.CheckTarget(config, ct);
        await target.AcquireLock(config.Database, ct);
        return await operation(db, target);
    }

    private static async Task<int> Export(DemoConfig config, FarmDbContext db, DemoDatabase target,
        string output, string sha, CancellationToken ct)
    {
        var parent = Path.GetDirectoryName(output)!;
        DemoConfig.Require(DemoConfig.DirectoryTreeIsPhysical(parent) && !Directory.Exists(output) && !File.Exists(output),
            "Especifica un directorio de salida nuevo, bajo un directorio físico.");
        var staging = Path.Combine(parent, $".dataset-{Guid.NewGuid():N}");
        Directory.CreateDirectory(staging);

        try
        {
            await db.Database.OpenConnectionAsync(ct);
            // El motor rechaza escrituras en esta sesión. Todas las tablas se leen de la misma vista MVCC.
            await db.Database.ExecuteSqlRawAsync("SET SESSION TRANSACTION READ ONLY", ct);
            await using var transaction = await db.Database.BeginTransactionAsync(IsolationLevel.RepeatableRead, ct);
            var plan = new DemoPlan(config);
            var media = new DemoMedia(config.Directory);
            var baseline = await target.ReadManifest(ct, transaction);
            DemoConfig.Require(baseline.HasValue && baseline.Value.Configuration == plan.Signature(media.Checksum),
                "La base local no tiene una carga de demostración conocida.");
            var (sourceDigest, counts) = await target.Fingerprint(ct, transaction);
            if (sourceDigest != baseline!.Value.Digest)
            {
                foreach (var (table, rows) in counts) Console.WriteLine($"{table}: {rows}");
                throw new DemoException("La base contiene cambios posteriores. Requiere una revisión expresa de qué filas pueden hacerse públicas.");
            }

            var migrations = (await db.Database.GetAppliedMigrationsAsync(ct)).ToArray();
            DemoConfig.Require(migrations.SequenceEqual(db.Database.GetMigrations()),
                "El esquema de origen no coincide con la secuencia oficial.");
            await target.ValidateData(ct, transaction);
            await media.VerifyAll(plan, ct);
            var sections = new Dictionary<string, DatasetFile>(StringComparer.Ordinal);
            foreach (var table in PortableDataset.Tables)
                sections.Add(table.Name, await table.Export(db, staging, ct));

            var fixture = DemoMedia.ReadFixture();
            var path = DemoMedia.Key(plan.Id("ranch", 0), plan.Id("animal", 0), plan.Id("media", 0));
            // Leer una copia efectiva de los archivos que acaban de verificarse en el almacén.
            var actual = await File.ReadAllBytesAsync(Path.Combine(config.Directory, "media", path), ct);
            DemoConfig.Require(actual.AsSpan().SequenceEqual(fixture), "La ilustración del origen cambió durante la exportación.");
            await File.WriteAllBytesAsync(Path.Combine(staging, PortableDataset.ImageName), actual, ct);
            var manifest = new DatasetManifest(1, sha, config.Seed, config.ReferenceDate, DateTimeOffset.UtcNow,
                migrations, sections, new DatasetAsset(media.Checksum, fixture.Length, "image/png", PortableDataset.ImageNotice),
                PortableDataset.Exclusions);
            await File.WriteAllBytesAsync(Path.Combine(staging, PortableDataset.ManifestName),
                JsonSerializer.SerializeToUtf8Bytes(manifest, new JsonSerializerOptions(PortableDataset.Json) { WriteIndented = true }), ct);
            await PortableDataset.Verify(staging, ct);
            await transaction.CommitAsync(ct);
            Directory.Move(staging, output);
            Console.WriteLine($"Exportación v{manifest.FormatVersion} confirmada. Fuente {manifest.SourceSha}.");
            return 0;
        }
        finally
        {
            if (Directory.Exists(staging)) Directory.Delete(staging, true);
        }
    }

    internal static async Task<int> Import(DemoConfig config, FarmDbContext db, DemoDatabase target, string path,
        DatasetManifest dataset, string digest, CancellationToken ct, string? volumeSignature = null)
    {
        var currentSchema = db.Database.GetMigrations().ToArray();
        // El dataset publicado conserva su manifiesto y su proyección v1. La única migración
        // adicional admitida deja sus fotos históricas con la selección de perfil sin asignar.
        var compatiblePublishedSchema = digest == PortableDataset.PublishedDigest &&
            currentSchema.Length == dataset.SchemaMigrations.Length + 1 &&
            currentSchema[^1] == "20261202082900_TrackCattleProfileSelection" &&
            dataset.SchemaMigrations.SequenceEqual(currentSchema.Take(dataset.SchemaMigrations.Length));
        DemoConfig.Require(dataset.SchemaMigrations.SequenceEqual(currentSchema) || compatiblePublishedSchema,
            "El dataset v1 requiere importar con un esquema compatible con el manifiesto publicado.");
        var plan = new DemoPlan(config);
        var media = new DemoMedia(config.Directory, config.MediaRoot);
        var signature = volumeSignature ?? plan.Signature(media.Checksum);
        var existing = await target.ReadManifest(ct);
        if (existing is not null)
        {
            DemoConfig.Require(existing.Value.Digest == digest && existing.Value.Configuration == signature,
                "El destino tiene otro dataset. Se conservaron sus datos.");
            DemoConfig.Require((await db.Database.GetAppliedMigrationsAsync(ct)).SequenceEqual(currentSchema),
                "El destino tiene migraciones pendientes o un historial incompatible.");
            Console.WriteLine("El dataset ya está instalado. Las operaciones posteriores se conservaron sin escrituras.");
            return 0;
        }

        await target.CheckEmpty(ct);
        media.CheckLayout(plan);
        if (await DatabaseMigrationCommand.RunAsync(db, ["--migrate-database"], Console.Out, Console.Error, ct) != 0)
            return 1;
        await target.CreateManifestTable(ct);

        // El servidor conserva la propia historia transparente de Pull a través de FarmDbContext.
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        await target.CheckEmpty(ct, transaction);
        media.PrepareStaging();
        foreach (var table in PortableDataset.Tables)
        {
            var file = dataset.Entities[table.Name];
            await table.Load(db, path, file, plan, media, ct);
            Console.WriteLine($"{table.Name}: {file.Rows} filas preparadas.");
        }
        await media.VerifyAll(plan, ct);
        foreach (var table in PortableDataset.Tables)
            await table.CheckPersisted(db, dataset.Entities[table.Name], ct);
        await target.ValidateData(ct, transaction);
        await plan.CheckCredentials(db, ct);
        media.PrepareStaging();
        await target.WritePresentationManifest(signature, digest, dataset, ct, transaction);
        await transaction.CommitAsync(ct);
        Console.WriteLine($"Importación v{dataset.FormatVersion} confirmada y equivalente a los datos de negocio publicados.");
        return 0;
    }
}
