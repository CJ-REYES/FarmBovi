using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using FarmBovi.Api.Data;
using FarmBovi.Api.Models;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;

internal sealed class DemoPlan(DemoConfig config)
{
    internal const int Users = 15;
    internal const int RanchesPerUser = 2;
    internal const int CattlePerRanch = 225;
    internal static readonly int[] LotSizes = [50, 75, 100];
    private static readonly PasswordHasher<Usuario> Hasher = new();
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    private string CredentialsPath => Path.Combine(config.Directory, "credentials.json");
    internal DateTime Day(int days) => config.Reference.AddDays(days);

    internal string Signature(string mediaChecksum) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
            FormattableString.Invariant($"ganabivi-demo:v1:{config.Seed}:{DemoConfig.ReferenceText(config.ReferenceDate)}:{mediaChecksum}"))));

    internal Guid Id(string kind, int index, int sequence = 0)
    {
        var value = FormattableString.Invariant($"ganabivi-demo:v1:{config.Seed}:{kind}:{index}:{sequence}");
        Span<byte> hash = stackalloc byte[32];
        SHA256.HashData(Encoding.UTF8.GetBytes(value), hash);
        hash[6] = (byte)((hash[6] & 0x0F) | 0x80);
        hash[8] = (byte)((hash[8] & 0x3F) | 0x80);
        return new Guid(hash[..16], bigEndian: true);
    }

    internal static string Email(int user) => FormattableString.Invariant($"productor{user + 1:00}@example.test");
    internal static string EarTag(int index) => (index + 1).ToString("D10", CultureInfo.InvariantCulture);
    internal int Variant(int index, int salt, int count)
    {
        Span<byte> hash = stackalloc byte[16];
        Id("variant", index, salt).TryWriteBytes(hash);
        return (int)(System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(hash) % (uint)count);
    }

    internal IReadOnlyList<DemoCredential> Credentials(bool create)
    {
        if (!File.Exists(CredentialsPath) && create && !OperatingSystem.IsWindows())
        {
            var credentials = Enumerable.Range(0, Users)
                .Select(user => new DemoCredential(Email(user), "Aa1!" + Convert.ToHexString(RandomNumberGenerator.GetBytes(24))))
                .ToArray();
            var temporaryPath = Path.Combine(config.Directory, $".credentials-{Guid.NewGuid():N}.tmp");
            try
            {
                using (var file = new FileStream(temporaryPath, new FileStreamOptions
                {
                    Mode = FileMode.CreateNew,
                    Access = FileAccess.Write,
                    UnixCreateMode = DemoConfig.PrivateFile
                }))
                {
                    JsonSerializer.Serialize(file, credentials, JsonOptions);
                    file.Flush(flushToDisk: true);
                }
                File.Move(temporaryPath, CredentialsPath);
            }
            finally
            {
                File.Delete(temporaryPath);
            }
        }
        DemoConfig.CheckPrivateFile(CredentialsPath);
        var stored = JsonSerializer.Deserialize<DemoCredential[]>(File.ReadAllText(CredentialsPath), JsonOptions);
        DemoConfig.Require(stored is { Length: Users } &&
            stored.Select(row => row.Correo).SequenceEqual(Enumerable.Range(0, Users).Select(Email)) &&
            stored.All(row => row.Contrasena is { Length: >= 16 and <= 128 }) &&
            stored.Select(row => row.Contrasena).Distinct(StringComparer.Ordinal).Count() == Users,
            "El archivo local de credenciales no coincide con las cuentas de demostración.");
        return stored!;
    }

    internal string HashPassword(Usuario user, DemoCredential credential) =>
        Hasher.HashPassword(user, credential.Contrasena);

    internal async Task CheckCredentials(FarmDbContext db, CancellationToken ct)
    {
        var credentials = Credentials(create: false);
        var accounts = await db.Usuarios.AsNoTracking().OrderBy(user => user.Correo).ToArrayAsync(ct);
        DemoConfig.Require(accounts.Length == Users && accounts.Zip(credentials).All(pair =>
                pair.First.Correo == pair.Second.Correo &&
                Hasher.VerifyHashedPassword(pair.First, pair.First.Contrasena, pair.Second.Contrasena)
                    != PasswordVerificationResult.Failed),
            "Las credenciales locales ya no corresponden a las cuentas persistidas.");
    }
}

internal sealed record DemoCredential(string Correo, string Contrasena);
