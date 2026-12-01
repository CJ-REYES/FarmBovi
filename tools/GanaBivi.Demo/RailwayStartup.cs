using System.Data;
using System.Globalization;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using FarmBovi.Api.Data;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using MySql.Data.MySqlClient;

internal static class RailwayStartup
{
    private const string Import = "import-v1";
    private const string Migrate = "migrate";
    private const string VolumeMarker = RailwayHosting.ProvisioningPath + "/volume-id";
    private static readonly string[] RuntimeGrants = ["SELECT", "INSERT", "UPDATE", "DELETE"];
    private static readonly string[] AdminGrants = [..RuntimeGrants, "CREATE", "DROP", "REFERENCES", "INDEX", "ALTER", "TRIGGER"];

    internal static async Task<int> Run(string datasetPath, CancellationToken ct)
    {
        if (!OperatingSystem.IsLinux())
            throw new DemoException("El aprovisionamiento Railway requiere Linux.");
        var config = new ConfigurationBuilder().AddEnvironmentVariables().Build();
        RailwayHosting target;
        try
        {
            target = new RailwayHosting(config);
            _ = JwtAuthOptions.FromConfiguration(config, secureDeployment: true);
        }
        catch (InvalidOperationException error)
        {
            throw new DemoException(error.Message);
        }
        var action = config["GANABIVI_RAILWAY_PROVISION"];
        var adminPassword = config["GANABIVI_RAILWAY_ADMIN_PASSWORD"];
        DemoConfig.Require(action is null or "" or Import or Migrate &&
            (string.IsNullOrEmpty(action) == string.IsNullOrEmpty(adminPassword)),
            "El aprovisionamiento requiere una acción explícita y una contraseña administrativa temporal.");
        var adminConnection = string.IsNullOrEmpty(action)
            ? null
            : target.BuildConnection(RailwayHosting.AdminAccount, adminPassword, pooling: false);

        using var workspaceLock = DemoConfig.LockWorkspace(RailwayHosting.ProvisioningPath);
        var volume = PrepareVolume(config, action == Import);
        var signature = PortableDataset.Sha(Encoding.UTF8.GetBytes($"ganabivi-railway:v1:{volume}"));

        await using var runtime = OpenContext(target.RuntimeConnection);
        await WaitForMySql(runtime, ct);
        var runtimeSession = (MySqlConnection)runtime.Database.GetDbConnection();
        await CheckSqlIdentity(runtimeSession, target, RailwayHosting.RuntimeAccount, RuntimeGrants, ct);
        var runtimeDb = new DemoDatabase(runtimeSession, runtime, presentation: true);

        if (adminConnection is not null)
        {
            await using var admin = OpenContext(adminConnection);
            admin.ChangeTracker.AutoDetectChangesEnabled = false;
            await admin.Database.OpenConnectionAsync(ct);
            var session = (MySqlConnection)admin.Database.GetDbConnection();
            await CheckSqlIdentity(session, target, RailwayHosting.AdminAccount, AdminGrants, ct);
            var database = new DemoDatabase(session, admin, presentation: true);
            // Usar esta sesión también para EF. Si se pierde, el bloqueo y la transacción se pierden juntos.
            await database.AcquireLock(RailwayHosting.Schema, ct);

            int result;
            if (action == Import)
            {
                var dataset = await PortableDataset.VerifyPublished(datasetPath, ct);
                var demo = DemoConfig.ForRailway(target, adminPassword!);
                result = await DatasetCommand.Import(demo, admin, database, datasetPath, dataset,
                    PortableDataset.PublishedDigest, ct, signature);
            }
            else
            {
                await RequireManifest(database, signature, ct);
                result = await DatabaseMigrationCommand.RunAsync(admin, ["--migrate-database"], Console.Out, Console.Error, ct);
            }
            if (result != 0)
                return result;
        }

        await RequireManifest(runtimeDb, signature, ct);
        DemoConfig.Require((await runtime.Database.GetAppliedMigrationsAsync(ct)).SequenceEqual(runtime.Database.GetMigrations()),
            "El historial de migraciones de Railway está incompleto o no corresponde a esta versión.");
        Console.WriteLine("GanaBivi Railway: esquema, manifiesto y volumen persistente verificados.");
        return 0;
    }

    private static FarmDbContext OpenContext(string connection) => new(new DbContextOptionsBuilder<FarmDbContext>()
        .UseMySQL(connection).ReplaceService<IHistoryRepository, MariaDbCompatibleHistoryRepository>().Options);

    private static async Task WaitForMySql(FarmDbContext context, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(90));
        try
        {
            while (true)
            {
                try
                {
                    await context.Database.OpenConnectionAsync(deadline.Token);
                    return;
                }
                catch (MySqlException error) when (error.Number is 0 or 1042 or 2002 or 2003 or 2006 or 2013)
                {
                    await Task.Delay(TimeSpan.FromSeconds(2), deadline.Token);
                }
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new DemoException("MySQL privado no estuvo disponible en 90 segundos.");
        }
    }

    private static async Task CheckSqlIdentity(MySqlConnection session, RailwayHosting target,
        string account, string[] expectedGrants, CancellationToken ct)
    {
        const string accountHost = "%";
        using var identity = session.CreateCommand();
        identity.CommandText = "SELECT DATABASE(), @@port, VERSION(), @@server_uuid, CURRENT_USER(), CURRENT_ROLE(), @@partial_revokes";
        bool partialRevokes;
        await using (var row = await identity.ExecuteReaderAsync(CommandBehavior.SingleRow, ct))
        {
            DemoConfig.Require(await row.ReadAsync(ct) && row.GetString(0) == RailwayHosting.Schema &&
                Convert.ToUInt16(row.GetValue(1), CultureInfo.InvariantCulture) == target.SqlPort &&
                row.GetString(2).StartsWith("8.0.", StringComparison.Ordinal) &&
                Guid.TryParseExact(row.GetString(3), "D", out var uuid) && uuid == target.ServerUuid &&
                row.GetString(4) == $"{account}@{accountHost}" && row.GetString(5) == "NONE",
                "MySQL privado no coincide con el puerto, motor, UUID, esquema o cuenta autorizados.");
            partialRevokes = Convert.ToBoolean(row.GetValue(6), CultureInfo.InvariantCulture);
        }

        using var command = session.CreateCommand();
        command.CommandText = "SHOW GRANTS";
        await using var grants = await command.ExecuteReaderAsync(ct);
        var lines = new List<string>();
        while (await grants.ReadAsync(ct))
            lines.Add(grants.GetString(0));

        var schema = partialRevokes ? RailwayHosting.Schema : RailwayHosting.Schema.Replace("_", "\\_", StringComparison.Ordinal);
        var grantee = $"`{account}`@`{accountHost}`";
        var suffix = $" ON `{schema}`.* TO {grantee}";
        var schemaGrant = lines.FirstOrDefault(line => line.StartsWith("GRANT ", StringComparison.Ordinal) &&
            line.EndsWith(suffix, StringComparison.Ordinal));
        DemoConfig.Require(lines.Count == 2 && lines.Contains($"GRANT USAGE ON *.* TO {grantee}") &&
            schemaGrant is not null && schemaGrant["GRANT ".Length..^suffix.Length].Split(", ")
                .ToHashSet(StringComparer.Ordinal).SetEquals(expectedGrants),
            "La cuenta Railway requiere solo USAGE global y las concesiones documentadas del esquema exacto.");
    }

    private static async Task RequireManifest(DemoDatabase database, string signature, CancellationToken ct)
    {
        var manifest = await database.ReadManifest(ct);
        DemoConfig.Require(manifest.HasValue && manifest.Value.Digest == PortableDataset.PublishedDigest &&
            manifest.Value.Configuration == signature,
            "No hay un manifiesto Railway válido para este dataset y volumen. Se conservaron los datos existentes.");
    }

    [SupportedOSPlatform("linux")]
    private static string PrepareVolume(IConfiguration config, bool provision)
    {
        var certificate = RailwayHosting.CertificatePath;
        var password = config["LocalStorage:KeyEncryptionCertificatePassword"];
        DemoConfig.Require(!string.IsNullOrWhiteSpace(password), "Configura la contraseña privada del certificado PKCS#12.");
        if (!File.Exists(certificate))
        {
            var encoded = config["GANABIVI_RAILWAY_CERTIFICATE_BASE64"];
            DemoConfig.Require(provision && !File.Exists(VolumeMarker) && encoded is { Length: > 0 and <= 65536 },
                "Falta el certificado persistente. Restaura el volumen o proporciona el certificado para la instalación inicial.");
            var bytes = Convert.FromBase64String(encoded!);
            using var candidate = X509CertificateLoader.LoadPkcs12(bytes, password, X509KeyStorageFlags.EphemeralKeySet);
            using var rsa = candidate.GetRSAPrivateKey();
            DemoConfig.Require(rsa is { KeySize: >= 2048 }, "El certificado requiere una clave privada RSA de al menos 2048 bits.");
            WritePrivateFile(certificate, bytes);
        }
        DemoConfig.CheckPrivateFile(certificate);

        foreach (var path in Directory.EnumerateFileSystemEntries(RailwayHosting.KeysPath))
        {
            DemoConfig.Require(Path.GetFileName(path).StartsWith("key-", StringComparison.Ordinal) && Path.GetExtension(path) == ".xml",
                "El anillo persistente contiene una entrada no reconocida.");
            DemoConfig.Require(File.Exists(path) && new FileInfo(path).LinkTarget is null &&
                (File.GetUnixFileMode(path) & (UnixFileMode)511 & ~DemoConfig.PrivateFile) == 0,
                "Restringe los archivos físicos del anillo al usuario del servicio.");
        }

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddGanaBiviDataProtection(config, requireProtectedKeyRing: true);
        using var provider = services.BuildServiceProvider();
        var protector = provider.GetRequiredService<IDataProtectionProvider>().CreateProtector("GanaBivi.Railway.Volume.v1");
        if (!File.Exists(VolumeMarker))
        {
            DemoConfig.Require(provision, "Falta la identidad del volumen. Restaura el volumen de GanaBivi.");
            WritePrivateFile(VolumeMarker, Encoding.UTF8.GetBytes(protector.Protect(Guid.NewGuid().ToString("D"))));
        }
        DemoConfig.CheckPrivateFile(VolumeMarker);
        var volume = protector.Unprotect(File.ReadAllText(VolumeMarker));
        DemoConfig.Require(Guid.TryParseExact(volume, "D", out _), "La identidad persistente del volumen es inválida.");
        return volume;
    }

    [SupportedOSPlatform("linux")]
    private static void WritePrivateFile(string destination, byte[] bytes)
    {
        var temp = Path.Combine(RailwayHosting.ProvisioningPath, $".railway-{Guid.NewGuid():N}.tmp");
        try
        {
            using (var file = new FileStream(temp, new FileStreamOptions
            {
                Mode = FileMode.CreateNew, Access = FileAccess.Write, UnixCreateMode = DemoConfig.PrivateFile
            }))
            {
                file.Write(bytes);
                file.Flush(flushToDisk: true);
            }
            File.Move(temp, destination);
        }
        finally
        {
            File.Delete(temp);
        }
    }
}
