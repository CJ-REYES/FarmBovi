using System.Diagnostics;
using System.Runtime.InteropServices;
using FarmBovi.Api.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Migrations;
using MySql.Data.MySqlClient;

using var stop = new CancellationTokenSource();
Console.CancelKeyPress += (_, signal) => { signal.Cancel = true; stop.Cancel(); };
using var terminate = PosixSignalRegistration.Create(PosixSignal.SIGTERM, signal =>
{
    signal.Cancel = true;
    stop.Cancel();
});
var clock = Stopwatch.StartNew();
try
{
    if (args is ["railway-startup", "--dataset", var railwayDataset])
        return await RailwayStartup.Run(railwayDataset, stop.Token);

    if (args.FirstOrDefault() is "export" or "import" or "verify-dataset" or "verify-published-dataset")
        return await DatasetCommand.RunAsync(args, stop.Token);

    if (args is not [("seed" or "verify") and var mode, "--local-demo", var configPath])
    {
        Console.Error.WriteLine("Uso: GanaBivi.Demo seed|verify --local-demo /ruta/.ganabivi-demo/secrets.json");
        return 2;
    }

    var config = DemoConfig.Load(configPath);
    using var workspaceLock = DemoConfig.LockWorkspace(config.Directory);
    var connectionString = config.ConnectionString;
    var options = new DbContextOptionsBuilder<FarmDbContext>().UseMySQL(connectionString)
        .ReplaceService<IHistoryRepository, MariaDbCompatibleHistoryRepository>().Options;
    await using var db = new FarmDbContext(options);
    db.ChangeTracker.AutoDetectChangesEnabled = false;
    await using var session = new MySqlConnection(connectionString);
    await session.OpenAsync(stop.Token);
    var database = new DemoDatabase(session, db);
    await database.CheckTarget(config, stop.Token);
    await database.AcquireLock(config.Database, stop.Token);

    var media = new DemoMedia(config.Directory);
    var plan = new DemoPlan(config);
    media.CheckLayout(plan);
    var manifest = await database.ReadManifest(stop.Token);
    if (manifest is not null)
    {
        DemoConfig.Require(manifest.Value.Configuration == plan.Signature(media.Checksum),
            "La semilla, fecha o versión de la carga difiere de la base existente.");
        DemoConfig.Require((await db.Database.GetAppliedMigrationsAsync(stop.Token)).SequenceEqual(db.Database.GetMigrations()),
            "La base de demostración no tiene la secuencia exacta de migraciones.");
        var (digest, counts) = await database.Fingerprint(stop.Token);
        DemoConfig.Require(digest == manifest.Value.Digest,
            "Hay datos de demostración modificados o ajenos. Se conservaron sin cambios.");
        await media.VerifyAll(plan, stop.Token);
        await plan.CheckCredentials(db, stop.Token);
        Console.WriteLine("Demostración íntegra. Filas y archivos conservados sin escrituras.");
        await database.Report(counts, stop.Token);
        Console.WriteLine($"Segundos: {clock.Elapsed.TotalSeconds:F2}");
        return 0;
    }

    DemoConfig.Require(mode == "seed", "La base todavía no contiene una carga confirmada.");
    await database.CheckEmpty(stop.Token);
    if (await DatabaseMigrationCommand.RunAsync(db, ["--migrate-database"],
            Console.Out, Console.Error, stop.Token) != 0)
        return 1;
    await database.CreateManifestTable(stop.Token);
    await using var transaction = await db.Database.BeginTransactionAsync(stop.Token);
    await database.CheckEmpty(stop.Token, transaction);
    var writer = new DemoWriter(db, plan, media, stop.Token);
    await writer.Write();
    await media.VerifyAll(plan, stop.Token);
    var (fingerprint, seededCounts) = await database.Fingerprint(stop.Token, transaction);
    await database.ValidateData(stop.Token, transaction);
    await database.WriteManifest(plan.Signature(media.Checksum), fingerprint, stop.Token, transaction);
    await transaction.CommitAsync(stop.Token);
    Console.WriteLine("Carga confirmada.");
    await database.Report(seededCounts, stop.Token);
    Console.WriteLine($"Segundos: {clock.Elapsed.TotalSeconds:F2}");
    return 0;
}
catch (OperationCanceledException) when (stop.IsCancellationRequested)
{
    Console.Error.WriteLine("Ejecución interrumpida. Vuelve a ejecutar el mismo comando para reanudar.");
    return 130;
}
catch (DemoException error)
{
    Console.Error.WriteLine(error.Message);
    return 2;
}
catch (MySqlException error)
{
    Console.Error.WriteLine($"La operación fue rechazada por el motor de datos. Código: {error.Number}.");
    return 1;
}
catch (Exception error)
{
    var dbError = error.GetBaseException() as MySqlException;
    Console.Error.WriteLine(dbError is null
        ? $"La operación terminó con {error.GetType().Name}."
        : $"La operación terminó con {error.GetType().Name}. Código del motor: {dbError.Number}.");
    return 1;
}
