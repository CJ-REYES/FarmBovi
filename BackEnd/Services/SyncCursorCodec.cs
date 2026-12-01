using System.Globalization;
using System.Text;

namespace FarmBovi.Api.Services;

/// <summary>
/// Codificador/decodificador unificado de cursores opacos Base64URL (<c>cursorOpaco</c>)
/// utilizado por todos los endpoints paginados de sincronización (<c>GET /api/sync/cambios</c>
/// y <c>GET /api/sync/auditoria</c>).
/// </summary>
public static class SyncCursorCodec
{
    public static string Encode(DateTime occurredAtUtc, Guid changeId)
    {
        var normalized = occurredAtUtc.Kind switch
        {
            DateTimeKind.Utc => occurredAtUtc,
            DateTimeKind.Local => occurredAtUtc.ToUniversalTime(),
            _ => DateTime.SpecifyKind(occurredAtUtc, DateTimeKind.Utc)
        };

        var raw = $"{normalized.ToString("O", CultureInfo.InvariantCulture)}|{changeId:D}";
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(raw))
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');
    }

    public static bool TryDecode(string? cursor, out DateTime occurredAtUtc, out Guid changeId)
    {
        occurredAtUtc = default;
        changeId = Guid.Empty;

        if (string.IsNullOrWhiteSpace(cursor))
            return false;

        try
        {
            var base64 = cursor.Trim().Replace('-', '+').Replace('_', '/');
            base64 += new string('=', (4 - base64.Length % 4) % 4);
            var decoded = Encoding.UTF8.GetString(Convert.FromBase64String(base64));
            var parts = decoded.Split('|', 2);
            if (parts.Length != 2 ||
                !DateTime.TryParse(
                    parts[0],
                    CultureInfo.InvariantCulture,
                    DateTimeStyles.RoundtripKind,
                    out var parsedDate) ||
                !Guid.TryParse(parts[1], out changeId) ||
                changeId == Guid.Empty)
            {
                occurredAtUtc = default;
                changeId = Guid.Empty;
                return false;
            }

            occurredAtUtc = parsedDate.Kind switch
            {
                DateTimeKind.Utc => parsedDate,
                DateTimeKind.Local => parsedDate.ToUniversalTime(),
                _ => DateTime.SpecifyKind(parsedDate, DateTimeKind.Utc)
            };
            return true;
        }
        catch (FormatException)
        {
            return false;
        }
    }
}
