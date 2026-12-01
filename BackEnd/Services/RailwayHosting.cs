using System.Net;
using Microsoft.Extensions.Primitives;
using MySql.Data.MySqlClient;

namespace FarmBovi.Api.Services;

internal sealed class RailwayHosting
{
    internal const string Presentation = "ganabivi-presentacion";
    internal const string Schema = "ganabivi_presentacion";
    internal const string RuntimeAccount = "ganabivi_presentacion_api";
    internal const string AdminAccount = "ganabivi_presentacion_admin";
    internal const string MediaPath = "/data/media";
    internal const string KeysPath = "/data/keys";
    internal const string ProvisioningPath = "/data/provisioning";
    internal const string CertificatePath = ProvisioningPath + "/protection.pfx";
    internal const string ProbeHost = "healthcheck.railway.app";
    internal const string ContentSecurityPolicy = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob: data:; connect-src 'self'; media-src 'self' blob:; worker-src 'self'; manifest-src 'self'";

    internal RailwayHosting(IConfiguration config)
    {
        if (config["Railway:Ingress"] != "DedicatedHttpEdge" ||
            config["ASPNETCORE_ENVIRONMENT"] != "Production" ||
            config["DOTNET_ENVIRONMENT"] is not (null or "Production") ||
            config["RAILWAY_ENVIRONMENT_NAME"] != Presentation)
            throw new InvalidOperationException("Railway requiere Production, un entorno dedicado y el borde HTTP exclusivo.");
        if (!string.IsNullOrEmpty(config["RAILWAY_TCP_PROXY_DOMAIN"]) ||
            !string.IsNullOrEmpty(config["RAILWAY_TCP_PROXY_PORT"]))
            throw new InvalidOperationException("Retira el proxy TCP del servicio GanaBivi para utilizar el borde HTTP exclusivo.");

        PublicHost = config["Railway:PublicHost"] ?? "";
        var origins = config.GetSection("Cors:AllowedOrigins").Get<string[]>() ?? [];
        if (!IsDnsName(PublicHost) || PublicHost.EndsWith(".internal", StringComparison.OrdinalIgnoreCase) ||
            PublicHost.Equals(ProbeHost, StringComparison.OrdinalIgnoreCase) ||
            !origins.SequenceEqual([$"https://{PublicHost}"], StringComparer.OrdinalIgnoreCase) ||
            config.GetValue<bool>("Cors:AllowLocalNetworkOrigins") || config["Jwt:CookieSameSite"] is not (null or "Lax" or "Strict"))
            throw new InvalidOperationException("Configura un dominio público, su único origen HTTPS y SameSite Lax o Strict.");

        if (!ushort.TryParse(config["PORT"], out var port) || port == 0)
            throw new InvalidOperationException("Railway debe proporcionar PORT.");
        Port = port;

        SqlHost = config["MYSQLHOST"] ?? "";
        if (!IsDnsName(SqlHost) || !SqlHost.EndsWith(".railway.internal", StringComparison.OrdinalIgnoreCase) ||
            !ushort.TryParse(config["MYSQLPORT"], out var sqlPort) || sqlPort == 0 ||
            config["MYSQLDATABASE"] != Schema)
            throw new InvalidOperationException("Configura el MySQL privado, su puerto interno y el esquema ganabivi_presentacion.");
        SqlPort = sqlPort;
        if (!Guid.TryParseExact(config["Railway:MySqlServerUuid"], "D", out var serverUuid) || serverUuid == Guid.Empty)
            throw new InvalidOperationException("Configura Railway:MySqlServerUuid con el UUID del volumen MySQL autorizado.");
        ServerUuid = serverUuid;

        var explicitConnection = config.GetConnectionString("GanaBivi");
        var password = config["MYSQLPASSWORD"];
        if (!string.IsNullOrWhiteSpace(explicitConnection))
        {
            MySqlConnectionStringBuilder parsed;
            try { parsed = new MySqlConnectionStringBuilder(explicitConnection); }
            catch (ArgumentException) { throw new InvalidOperationException("ConnectionStrings:GanaBivi tiene un formato inválido."); }
            if (!parsed.Server.Equals(SqlHost, StringComparison.OrdinalIgnoreCase) || parsed.Port != SqlPort ||
                parsed.Database != Schema || parsed.UserID != RuntimeAccount)
                throw new InvalidOperationException("ConnectionStrings:GanaBivi debe apuntar a la cuenta y destino privados autorizados.");
            password = parsed.Password;
        }
        else if (config["MYSQLUSER"] != RuntimeAccount)
        {
            throw new InvalidOperationException("MYSQLUSER debe ser la cuenta de ejecución de GanaBivi.");
        }

        RuntimeConnection = BuildConnection(RuntimeAccount, password, pooling: true);

        if (config["RAILWAY_VOLUME_MOUNT_PATH"] != "/data" ||
            config["MediaStorage:PrivateRootPath"] != MediaPath ||
            config["LocalStorage:KeyRingPath"] != KeysPath ||
            config["LocalStorage:KeyEncryptionCertificatePath"] != CertificatePath)
            throw new InvalidOperationException("Configura las rutas persistentes de medios, claves y aprovisionamiento bajo /data.");
    }

    internal string PublicHost { get; }
    internal ushort Port { get; }
    internal string SqlHost { get; }
    internal ushort SqlPort { get; }
    internal Guid ServerUuid { get; }
    internal string RuntimeConnection { get; }

    internal string BuildConnection(string user, string? password, bool pooling)
    {
        if (string.IsNullOrWhiteSpace(password) || password.Length < 16)
            throw new InvalidOperationException("Configura una contraseña privada para la cuenta SQL requerida.");
        return new MySqlConnectionStringBuilder
        {
            Server = SqlHost,
            Port = SqlPort,
            Database = Schema,
            UserID = user,
            Password = password,
            SslMode = MySqlSslMode.Required,
            ConnectionTimeout = 5,
            DefaultCommandTimeout = 120,
            Pooling = pooling,
            PersistSecurityInfo = false
        }.ConnectionString;
    }

    internal bool IsProbe(HttpRequest request) =>
        string.Equals(request.Host.Host, ProbeHost, StringComparison.OrdinalIgnoreCase) &&
        request.Path == "/health" && (HttpMethods.IsGet(request.Method) || HttpMethods.IsHead(request.Method));

    internal bool TryApplyIngress(HttpContext context)
    {
        var request = context.Request;
        // Límite de confianza: el borde HTTP reemplaza estas cabeceras. El entorno privado
        // solo contiene MySQL y la aplicación, sin proxy TCP ni otro ingreso a este puerto.
        if (!string.Equals(request.Host.Value, PublicHost, StringComparison.OrdinalIgnoreCase) ||
            !IsSingleValue(request.Headers["X-Forwarded-Host"], PublicHost) ||
            !IsSingleValue(request.Headers["X-Forwarded-Proto"], "https") ||
            request.Headers["X-Real-IP"] is not { Count: 1 } client ||
            client[0] is not { } address || address.IndexOfAny([',', '%', '[', ']']) >= 0 ||
            !IPAddress.TryParse(address, out var ip))
            return false;

        request.Scheme = "https";
        context.Connection.RemoteIpAddress = ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip;
        return true;
    }

    private static bool IsSingleValue(StringValues values, string expected) =>
        values.Count == 1 && string.Equals(values[0], expected, StringComparison.OrdinalIgnoreCase);

    private static bool IsDnsName(string host) =>
        host.Contains('.') && Uri.CheckHostName(host) == UriHostNameType.Dns && !host.EndsWith('.') &&
        host.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '.');
}
