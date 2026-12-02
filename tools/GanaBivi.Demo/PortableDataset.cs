using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using FarmBovi.Api.Data;
using FarmBovi.Api.Models;
using Microsoft.EntityFrameworkCore;

internal sealed record DatasetFile(int Rows, string Sha256, string DataSha256);
internal sealed record DatasetAsset(string Sha256, int Bytes, string MimeType, string Notice);
internal sealed record DatasetManifest(
    int FormatVersion,
    string SourceSha,
    int Seed,
    DateOnly ReferenceDate,
    DateTimeOffset ExportedAt,
    string[] SchemaMigrations,
    Dictionary<string, DatasetFile> Entities,
    DatasetAsset Image,
    string[] Excluded);

internal sealed record DatasetUser(Guid IdUsuario, string Nombre, string Correo, string Estado, DateTime CreadoEn);

internal static class PortableDataset
{
    private const int MaxEntityBytes = 40 * 1024 * 1024;
    private static readonly byte[] Fixture = DemoMedia.ReadFixture();
    private static readonly string FixtureDigest = Sha(Fixture);
    private static readonly byte[] Newline = [(byte)'\n'];
    internal const string PublishedDigest = "6d2906d9c0d634716cd47ff6081ecedc4ff4f7ee57370e448dbd0ac1454ad2cc";
    internal const string ManifestName = "manifest.json";
    internal const string ImageName = "ilustracion-demostracion.png";
    internal static readonly string[] Exclusions =
    [
        "Contraseñas y hashes de cuentas, perfiles privados y configuración personal",
        "Sesiones, dispositivos, cookies, tokens y eventos de seguridad",
        "Cambios y recibos técnicos de sincronización",
        "Ubicaciones físicas de medios y material criptográfico"
    ];
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        TypeInfoResolver = new DefaultJsonTypeInfoResolver
        {
            Modifiers = { type =>
            {
                foreach (var name in new[] { "actualizadoEn", "procedenciaDetalle", "rutaArchivo" })
                {
                    var property = type.Properties.FirstOrDefault(p => p.Name == name);
                    if (property is not null) type.Properties.Remove(property);
                }
                if (type.Type == typeof(ArchivoMultimedia))
                {
                    var selection = type.Properties.FirstOrDefault(property => property.Name == "fechaSeleccionPerfil");
                    if (selection is not null) type.Properties.Remove(selection);
                }
            } }
        }
    };

    internal static readonly DatasetTable[] Tables =
    [
        new DatasetTable<DatasetUser>("Usuario", 15, db => db.Usuarios.AsNoTracking()
            .OrderBy(u => u.IdUsuario)
            .Select(u => new DatasetUser(u.IdUsuario, u.Nombre, u.Correo, u.Estado, u.CreadoEn))),
        Table<Rancho>("Rancho", 30, nameof(Rancho.IdRancho)),
        Table<UsuarioRancho>("UsuarioRancho", 30, nameof(UsuarioRancho.IdUsuarioRancho)),
        Table<Lote>("Lote", 90, nameof(Lote.IdLote)),
        Table<Potrero>("Potrero", 90, nameof(Potrero.IdPotrero)),
        Table<Animal>("Animal", 6750, nameof(Animal.IdAnimal)),
        Table<EventoSanitario>("EventoSanitario", 6750, nameof(EventoSanitario.IdEventoSanitario)),
        Table<Tratamiento>("Tratamiento", 563, nameof(Tratamiento.IdTratamiento)),
        Table<Alimentacion>("Alimentacion", 945, nameof(Alimentacion.IdAlimentacion)),
        Table<MovimientoAnimal>("MovimientoAnimal", 9810, nameof(MovimientoAnimal.IdMovimiento)),
        Table<GenealogiaAnimal>("GenealogiaAnimal", 180, nameof(GenealogiaAnimal.IdGenealogia)),
        Table<EventoReproductivo>("EventoReproductivo", 360, nameof(EventoReproductivo.IdEventoReproductivo)),
        Table<Recordatorio>("Recordatorio", 1800, nameof(Recordatorio.IdRecordatorio)),
        Table<ArchivoMultimedia>("ArchivoMultimedia", 6750, nameof(ArchivoMultimedia.IdArchivo)),
        Table<Pesaje>("Pesaje", 30457, nameof(Pesaje.IdPesaje))
    ];

    private static DatasetTable<T> Table<T>(string name, int count, string id) where T : class =>
        new(name, count, db => db.Set<T>().AsNoTracking().OrderBy(row => EF.Property<Guid>(row, id)));

    internal static bool IsSha(string? value) =>
        value is { Length: 64 } && value.All(Uri.IsHexDigit);
    internal static string Sha(ReadOnlySpan<byte> value) => Convert.ToHexStringLower(SHA256.HashData(value));

    internal static async Task<string> ShaFile(string path, CancellationToken ct)
    {
        await using var stream = File.OpenRead(path);
        return Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, ct));
    }

    internal static async Task<DatasetManifest> VerifyPublished(string path, CancellationToken ct)
    {
        var manifestPath = Path.Combine(path, ManifestName);
        RequirePublishedDigest(await ShaFile(manifestPath, ct));
        var manifest = await Verify(path, ct);
        RequirePublishedDigest(await ShaFile(manifestPath, ct));
        return manifest;
    }

    private static void RequirePublishedDigest(string digest) =>
        DemoConfig.Require(digest == PublishedDigest, "El manifiesto no corresponde a la publicación autorizada de GanaBivi.");

    internal static async Task<DatasetManifest> Verify(string path, CancellationToken ct)
    {
        DemoConfig.Require(DemoConfig.DirectoryTreeIsPhysical(path), "El directorio del dataset debe ser físico.");
        var inventory = Directory.EnumerateFileSystemEntries(path).Select(Path.GetFileName)
            .ToHashSet(StringComparer.Ordinal);
        DemoConfig.Require(inventory.SetEquals(Tables.Select(table => table.FileName).Append(ImageName).Append(ManifestName)),
            "El dataset contiene archivos inesperados o incompletos.");
        foreach (var name in inventory)
        {
            var entry = new FileInfo(Path.Combine(path, name!));
            DemoConfig.Require(entry.Exists && entry.LinkTarget is null && entry.Length is > 0 and <= MaxEntityBytes,
                "Un archivo del dataset no es físico o excede el tamaño admitido.");
        }

        var manifestPath = Path.Combine(path, ManifestName);
        DemoConfig.Require(new FileInfo(manifestPath).Length < 32768, "El manifiesto excede el tamaño admitido.");
        var manifest = JsonSerializer.Deserialize<DatasetManifest>(await File.ReadAllBytesAsync(manifestPath, ct), Json);
        DemoConfig.Require(manifest is { FormatVersion: 1, Seed: 20261201, SourceSha.Length: 40, SchemaMigrations.Length: > 0 }
            && manifest.ReferenceDate == new DateOnly(2026, 12, 1)
            && manifest.SourceSha.All(Uri.IsHexDigit)
            && manifest.Excluded is not null && manifest.Excluded.SequenceEqual(Exclusions)
            && manifest.Entities is not null && manifest.Entities.Count == Tables.Length
            && manifest.Image is { MimeType: "image/png" } image && image.Notice == ImageNotice,
            "El manifiesto no corresponde a GanaBivi dataset v1.");
        DemoConfig.Require(manifest!.Image.Bytes == Fixture.Length &&
            manifest.Image.Sha256 == FixtureDigest && await ShaFile(Path.Combine(path, ImageName), ct) == manifest.Image.Sha256,
            "La ilustración no coincide con el recurso autorizado de GanaBivi.");

        foreach (var table in Tables)
        {
            DemoConfig.Require(manifest.Entities!.TryGetValue(table.Name, out var entry) && entry is not null &&
                entry.Rows == table.Count && IsSha(entry.Sha256) && IsSha(entry.DataSha256),
                $"La entrada de {table.Name} no coincide con el formato v1.");
            await table.Verify(path, entry!, ct);
        }
        return manifest;
    }

    internal const string ImageNotice = "Ilustración genérica sintética de GanaBivi para redistribución con el dataset. No representa al animal asociado.";

    internal abstract class DatasetTable(string name, int count)
    {
        internal string Name => name;
        internal int Count => count;
        internal string FileName => name + ".jsonl.gz";
        internal abstract Task<DatasetFile> Export(FarmDbContext db, string path, CancellationToken ct);
        internal abstract Task Verify(string path, DatasetFile entry, CancellationToken ct);
        internal abstract Task Load(FarmDbContext db, string path, DatasetFile file, DemoPlan plan, DemoMedia media, CancellationToken ct);
        internal abstract Task CheckPersisted(FarmDbContext db, DatasetFile dataset, CancellationToken ct);
    }

    private sealed class DatasetTable<T>(string name, int count, Func<FarmDbContext, IQueryable<T>> query)
        : DatasetTable(name, count) where T : class
    {
        internal override async Task<DatasetFile> Export(FarmDbContext db, string path, CancellationToken ct)
        {
            var file = Path.Combine(path, FileName);
            (int Rows, string Digest) result;
            await using (var target = File.Open(file, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            await using (var compressed = new GZipStream(target, CompressionLevel.SmallestSize))
                result = await DigestDatabase(db, compressed, ct);

            DemoConfig.Require(result.Rows == Count, $"El conteo de {Name} difiere de la instantánea autorizada.");
            return new DatasetFile(result.Rows, await ShaFile(file, ct), result.Digest);
        }

        internal override async Task Verify(string path, DatasetFile entry, CancellationToken ct)
        {
            var file = Path.Combine(path, FileName);
            DemoConfig.Require(await ShaFile(file, ct) == entry.Sha256, $"El archivo {Name} no coincide con su SHA-256.");
            using var decoded = await ReadBounded(file, ct);
            DemoConfig.Require(Sha(decoded.GetBuffer().AsSpan(0, (int)decoded.Length)) == entry.DataSha256,
                $"Los datos de {Name} no coinciden con su SHA-256.");
            using var reader = new StreamReader(decoded, new UTF8Encoding(false, true));
            var rows = 0;
            var emails = new HashSet<string>(StringComparer.Ordinal);
            while (await reader.ReadLineAsync(ct) is { } line)
            {
                DemoConfig.Require(++rows <= entry.Rows && line.Length <= 32_768, $"Una fila de {Name} supera el límite del formato.");
                var item = Deserialize(line);
                if (item is DatasetUser user)
                {
                    var known = Enumerable.Range(0, DemoPlan.Users).Any(index => DemoPlan.Email(index) == user.Correo);
                    DemoConfig.Require(known && user.Estado == "Activo" && emails.Add(user.Correo),
                        "El dataset contiene una cuenta ajena, inactiva o repetida.");
                }
            }
            DemoConfig.Require(rows == entry.Rows, $"El número de filas de {Name} difiere del manifiesto.");
        }

        internal override async Task Load(FarmDbContext db, string path, DatasetFile file, DemoPlan plan, DemoMedia media, CancellationToken ct)
        {
            using var content = await ReadBounded(Path.Combine(path, FileName), ct);
            DemoConfig.Require(Sha(content.GetBuffer().AsSpan(0, (int)content.Length)) == file.DataSha256,
                $"El archivo {Name} fue modificado después de validarlo.");
            using var reader = new StreamReader(content, new UTF8Encoding(false, true));
            var credentials = typeof(T) == typeof(DatasetUser)
                ? plan.Credentials(create: true).ToDictionary(item => item.Correo)
                : null;
            var rows = 0;
            while (await reader.ReadLineAsync(ct) is { } line)
            {
                var record = Deserialize(line);
                if (record is DatasetUser user)
                {
                    var account = new Usuario
                    {
                        IdUsuario = user.IdUsuario, Correo = user.Correo, Estado = user.Estado,
                        Nombre = user.Nombre, CreadoEn = user.CreadoEn
                    };
                    account.Contrasena = plan.HashPassword(account, credentials![user.Correo]);
                    db.Usuarios.Add(account);
                }
                else if (record is ArchivoMultimedia photo)
                {
                    var image = await media.Write(photo.IdRancho, photo.IdAnimal!.Value, photo.IdArchivo, ct);
                    photo.RutaArchivo = image.Key;
                    db.ArchivosMultimedia.Add(photo);
                }
                else db.Add(record);
                if (++rows % 200 == 0) await Flush(db, ct);
            }
            await Flush(db, ct);
            DemoConfig.Require(rows == file.Rows, $"El número de filas importadas de {Name} difiere del manifiesto.");
        }

        private static T Deserialize(string line)
        {
            var item = JsonSerializer.Deserialize<T>(line, Json) ?? throw new DemoException("El dataset contiene una fila vacía.");
            if (item is ArchivoMultimedia photo)
            {
                DemoConfig.Require(photo.IdAnimal.HasValue && photo.IdAnimal == photo.IdEntidadRelacionada &&
                    photo.Estado == EstadosArchivoMultimedia.Disponible && photo.Tipo == "FotoPerfil" &&
                    photo.EntidadRelacionada == "cattle" && photo.ProveedorAlmacenamiento == "LocalFileSystem" &&
                    photo.MimeType == "image/png" && photo.Extension == ".png" &&
                    photo.TamanoBytes == Fixture.Length && photo.ChecksumSha256 == FixtureDigest,
                    "Un archivo multimedia contiene metadatos incompatibles con el recurso autorizado.");
            }
            return item;
        }

        internal override async Task CheckPersisted(FarmDbContext db, DatasetFile dataset, CancellationToken ct)
        {
            var result = await DigestDatabase(db, null, ct);
            DemoConfig.Require(result.Rows == dataset.Rows && result.Digest == dataset.DataSha256,
                $"La huella persistida de {Name} difiere de la fuente.");
        }

        private async Task<(int Rows, string Digest)> DigestDatabase(FarmDbContext db, Stream? output, CancellationToken ct)
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var rows = 0;
            await foreach (var row in query(db).AsAsyncEnumerable().WithCancellation(ct))
            {
                var line = JsonSerializer.SerializeToUtf8Bytes(row, Json);
                hash.AppendData(line);
                hash.AppendData(Newline);
                if (output is not null)
                {
                    await output.WriteAsync(line, ct);
                    await output.WriteAsync(Newline, ct);
                }
                rows++;
            }
            return (rows, Convert.ToHexStringLower(hash.GetHashAndReset()));
        }

        private static async Task Flush(FarmDbContext db, CancellationToken ct)
        {
            await db.SaveChangesAsync(ct);
            db.ChangeTracker.Clear();
        }
    }

    private static async Task<MemoryStream> ReadBounded(string path, CancellationToken ct)
    {
        await using var compressed = new GZipStream(File.OpenRead(path), CompressionMode.Decompress);
        var data = new MemoryStream();
        try
        {
            var buffer = new byte[65_536];
            while (await compressed.ReadAsync(buffer, ct) is var read && read > 0)
            {
                DemoConfig.Require(data.Length + read <= MaxEntityBytes, "Los datos descomprimidos exceden el límite.");
                data.Write(buffer, 0, read);
            }
            data.Position = 0;
            return data;
        }
        catch
        {
            data.Dispose();
            throw;
        }
    }
}
