using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using FarmBovi.Api.Services;
using MySql.Data.MySqlClient;

internal sealed record DemoConfig
{
    private const UnixFileMode PrivateDirectory =
        UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
    internal const UnixFileMode PrivateFile = UnixFileMode.UserRead | UnixFileMode.UserWrite;

    public required string Database { get; init; }
    public required uint Port { get; init; }
    public required string Hostname { get; init; }
    public required string Account { get; init; }
    public required string Password { get; init; }
    public required int Seed { get; init; }
    public required DateOnly ReferenceDate { get; init; }
    internal string Directory { get; private set; } = "";
    internal string? MediaRoot { get; private init; }
    internal DateTime Reference => ReferenceDate.ToDateTime(TimeOnly.MinValue, DateTimeKind.Utc);

    internal string ConnectionString => new MySqlConnectionStringBuilder
    {
        Server = "127.0.0.1",
        Port = Port,
        Database = Database,
        UserID = Account,
        Password = Password,
        Pooling = false,
        AllowPublicKeyRetrieval = true,
        SslMode = MySqlSslMode.Preferred,
        DefaultCommandTimeout = 120
    }.ConnectionString;

    internal static DemoConfig ForRailway(RailwayHosting target, string password) => new()
    {
        Database = RailwayHosting.Schema,
        Port = target.SqlPort,
        Hostname = target.SqlHost,
        Account = RailwayHosting.AdminAccount,
        Password = password,
        Seed = 20261201,
        ReferenceDate = new DateOnly(2026, 12, 1),
        Directory = RailwayHosting.ProvisioningPath,
        MediaRoot = RailwayHosting.MediaPath
    };

    internal static DemoConfig Load(string path)
    {
        if (OperatingSystem.IsWindows()) throw new DemoException("Esta herramienta requiere permisos privados POSIX.");
        Require(Environment.GetEnvironmentVariable("GANABIVI_DEMO_MODE") == "local" &&
            new[] { "ASPNETCORE_ENVIRONMENT", "DOTNET_ENVIRONMENT" }
                .Select(Environment.GetEnvironmentVariable)
                .All(value => value is null or "Development" or "Testing" or "Demo"),
            "Configura GANABIVI_DEMO_MODE=local en un entorno Development, Testing o Demo.");
        return LoadPrivate(path, ".ganabivi-demo", "ganabivi_demo");
    }

    internal static DemoConfig LoadPresentation(string path)
    {
        if (OperatingSystem.IsWindows()) throw new DemoException("Esta herramienta requiere permisos privados POSIX.");
        Require(Environment.GetEnvironmentVariable("GANABIVI_PRESENTATION_MODE") == "import" &&
            Environment.GetEnvironmentVariable("ASPNETCORE_ENVIRONMENT") == "Production" &&
            Environment.GetEnvironmentVariable("DOTNET_ENVIRONMENT") is null or "Production",
            "Configura GANABIVI_PRESENTATION_MODE=import y ASPNETCORE_ENVIRONMENT=Production para el comando administrativo.");
        return LoadPrivate(path, ".ganabivi-presentacion", "ganabivi_presentacion");
    }

    private static DemoConfig LoadPrivate(string path, string workspace, string databasePrefix)
    {
        if (OperatingSystem.IsWindows()) throw new DemoException("Esta herramienta requiere permisos privados POSIX.");
        var fullPath = Path.GetFullPath(path);
        var parent = Path.GetDirectoryName(fullPath)!;
        Require(Path.GetFileName(fullPath) == "secrets.json" && Path.GetFileName(parent) == workspace,
            $"La configuración debe estar en el directorio privado {workspace}, en el archivo secrets.json.");
        Require(DirectoryTreeIsPhysical(parent) && (File.GetUnixFileMode(parent) & (UnixFileMode)511) == PrivateDirectory,
            $"El directorio {workspace} debe ser físico y tener permisos 0700.");
        CheckPrivateFile(fullPath);
        DemoConfig config;
        try
        {
            config = JsonSerializer.Deserialize<DemoConfig>(File.ReadAllText(fullPath),
                new JsonSerializerOptions(JsonSerializerDefaults.Web)
                {
                    UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow
                }) ?? throw new DemoException("Configuración de demostración vacía.");
        }
        catch (JsonException)
        {
            throw new DemoException("Revisa el formato y los campos requeridos en secrets.json.");
        }

        Require(config.Database is { } database && Regex.IsMatch(database,
                $"\\A{Regex.Escape(databasePrefix)}(?:_[a-z0-9]{{1,20}})?\\z", RegexOptions.CultureInvariant) &&
            config.Account == database && config.Port is > 0 and <= 65535 &&
            config.Hostname is { Length: > 0 and <= 255 } && config.Password is { Length: >= 16 },
            $"El destino requiere un esquema {databasePrefix}, una cuenta exclusiva con el mismo nombre, puerto local, hostname y contraseña.");
        Require(config.ReferenceDate >= new DateOnly(2000, 1, 1) && config.Reference <= DateTime.UtcNow.Date,
            "Usa una fecha de referencia ISO, desde el año 2000 hasta el día actual en UTC.");
        config.Directory = parent;
        return config;
    }

    internal static FileStream LockWorkspace(string path)
    {
        var lockPath = Path.Combine(path, ".seed.lock");
        Require(new FileInfo(lockPath).LinkTarget is null, "El bloqueo local debe ser un archivo físico.");
        return new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
    }

    internal static void CheckPrivateFile(string path)
    {
        Require(File.Exists(path) && new FileInfo(path).LinkTarget is null,
            "Falta un archivo privado requerido.");
        if (!OperatingSystem.IsWindows())
            Require((File.GetUnixFileMode(path) & (UnixFileMode)511) == PrivateFile,
                "Los archivos de secretos y credenciales requieren permisos 0600.");
    }

    internal static bool DirectoryTreeIsPhysical(string path)
    {
        for (var directory = new DirectoryInfo(path); directory is not null; directory = directory.Parent)
            if (!directory.Exists || directory.LinkTarget is not null)
                return false;
        return true;
    }

    internal static string ReferenceText(DateOnly value) => value.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);

    internal static void Require(bool condition, string message)
    {
        if (!condition) throw new DemoException(message);
    }
}

internal sealed class DemoException(string message) : Exception(message);
