using System.Globalization;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.Data;
using FarmBovi.Api.Models;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Services;

public sealed class SessionSecurityOptions
{
    public const string SectionName = "Sessions";
    public const int DefaultRefreshTokenDays = 30;
    public const int MinRefreshTokenDays = 1;
    public const int MaxRefreshTokenDays = 90;

    public int RefreshTokenDays { get; init; } = DefaultRefreshTokenDays;

    public static SessionSecurityOptions FromConfiguration(IConfiguration configuration) => new()
    {
        RefreshTokenDays = Math.Clamp(
            configuration.GetValue("Sessions:RefreshTokenDays", DefaultRefreshTokenDays),
            MinRefreshTokenDays,
            MaxRefreshTokenDays)
    };
}

public sealed record DeviceClientContext(
    string? IdentificadorCliente,
    string? NombreDispositivo,
    string? Plataforma,
    string? VersionApp,
    string? IpOrigen,
    string? UserAgent);

public sealed record CreatedDeviceSession(
    IssuedJwtToken AccessToken,
    string RawRefreshToken,
    DateTime RefreshExpiresAtUtc,
    SesionDispositivo Session,
    DispositivoUsuario Device);

public sealed record SessionValidationResult(
    bool IsValid,
    string? ErrorCode,
    string? Detail,
    SesionDispositivo? Session = null,
    DispositivoUsuario? Device = null);

public sealed record RefreshSessionResult(
    bool Success,
    string? ErrorCode,
    string? Detail,
    Usuario? Usuario = null,
    IssuedJwtToken? AccessToken = null,
    string? RawRefreshToken = null,
    DateTime? RefreshExpiresAtUtc = null,
    SesionDispositivo? Session = null,
    DispositivoUsuario? Device = null);

public interface IDeviceSessionService
{
    Task<CreatedDeviceSession> CreateSessionAsync(
        Usuario usuario,
        DeviceClientContext client,
        CancellationToken ct = default);

    Task<(DispositivoUsuario? Device, string? Error)> RegisterOrUpdateDeviceAsync(
        Guid userId,
        DeviceClientContext client,
        CancellationToken ct = default);

    Task<SessionValidationResult> ValidateActiveSessionAsync(
        Guid userId,
        Guid sessionId,
        CancellationToken ct = default);

    Task<RefreshSessionResult> RefreshSessionAsync(
        string rawRefreshToken,
        string? clientDeviceId,
        string? ipOrigen,
        string? userAgent,
        CancellationToken ct = default);

    Task<bool> RevokeSessionAsync(
        Guid userId,
        Guid sessionId,
        string reason,
        string eventType,
        string? ipOrigen,
        CancellationToken ct = default);

    Task<int> RevokeAllUserSessionsAsync(
        Guid userId,
        Guid? exceptSessionId,
        string reason,
        string eventType,
        string? ipOrigen,
        CancellationToken ct = default);

    Task<(bool Found, int RevokedSessions)> RevokeDeviceAsync(
        Guid userId,
        Guid deviceId,
        string reason,
        string? ipOrigen,
        CancellationToken ct = default);

    Task<bool> LogoutBySessionOrTokenAsync(
        Guid? userId,
        Guid? sessionId,
        string? rawRefreshToken,
        string? ipOrigen,
        CancellationToken ct = default);

    Task TouchSessionRevalidationAsync(
        Guid sessionId,
        Guid deviceId,
        CancellationToken ct = default);

    Task LogSecurityEventAsync(
        Guid? userId,
        Guid? sessionId,
        Guid? deviceId,
        string eventType,
        string detail,
        string? ipOrigen,
        CancellationToken ct = default);
}

public sealed partial class DeviceSessionService(
    FarmDbContext db,
    IJwtTokenService jwtTokenService,
    SessionSecurityOptions? options = null) : IDeviceSessionService
{
    public const string SessionIdClaimType = "sid";
    public const string DeviceIdClaimType = "device_id";

    // El primer byte del hash asigna cada token a uno de los grupos de exclusión mutua fijos.
    private static readonly SemaphoreSlim[] RefreshHashLocks = Enumerable.Range(0, 256)
        .Select(_ => new SemaphoreSlim(1, 1))
        .ToArray();
    private readonly SessionSecurityOptions _options = options ?? new SessionSecurityOptions();

    [GeneratedRegex(@"^[A-Za-z0-9._:@-]{3,120}$", RegexOptions.CultureInvariant)]
    private static partial Regex DeviceIdRegex();

    public static Guid? GetSessionId(ClaimsPrincipal? principal)
    {
        var raw = principal?.FindFirstValue(SessionIdClaimType);
        return Guid.TryParse(raw, out var id) && id != Guid.Empty ? id : null;
    }

    public static string? GetDeviceIdClaim(ClaimsPrincipal? principal)
    {
        var raw = principal?.FindFirstValue(DeviceIdClaimType);
        return string.IsNullOrWhiteSpace(raw) ? null : raw.Trim();
    }

    public static string GenerateOpaqueRefreshToken()
    {
        var bytes = RandomNumberGenerator.GetBytes(32);
        return Convert.ToBase64String(bytes)
            .Replace('+', '-')
            .Replace('/', '_')
            .TrimEnd('=');
    }

    public static string ComputeTokenHash(string rawToken)
    {
        var hashBytes = SHA256.HashData(Encoding.UTF8.GetBytes(rawToken.Trim()));
        return Convert.ToHexString(hashBytes).ToLowerInvariant();
    }

    private static string NormalizeDeviceId(string? raw)
    {
        if (!string.IsNullOrWhiteSpace(raw))
        {
            var trimmed = raw.Trim();
            if (DeviceIdRegex().IsMatch(trimmed))
                return trimmed;
        }
        return $"web-{Guid.NewGuid():N}";
    }

    private static string NormalizeDeviceName(string? raw, string? platform)
    {
        if (!string.IsNullOrWhiteSpace(raw))
        {
            var trimmed = raw.Trim();
            return trimmed.Length > 120 ? trimmed[..120] : trimmed;
        }
        return string.IsNullOrWhiteSpace(platform)
            ? "Dispositivo GanaBivi"
            : $"GanaBivi ({platform.Trim()})";
    }

    private static string NormalizePlatform(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "web";
        var clean = raw.Trim().ToLowerInvariant();
        return clean.Length > 40 ? clean[..40] : clean;
    }

    private static string? Truncate(string? raw, int maxLen)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var clean = raw.Trim();
        return clean.Length > maxLen ? clean[..maxLen] : clean;
    }

    private static string SanitizeDetail(string detail)
    {
        var clean = detail.Trim();
        return clean.Length > 500 ? clean[..500] : clean;
    }

    public async Task<CreatedDeviceSession> CreateSessionAsync(
        Usuario usuario,
        DeviceClientContext client,
        CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        var normalizedClientId = NormalizeDeviceId(client.IdentificadorCliente);
        var platform = NormalizePlatform(client.Plataforma);
        var deviceName = NormalizeDeviceName(client.NombreDispositivo, platform);
        var appVersion = Truncate(client.VersionApp, 40);

        await using var tx = db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(ct)
            : null;

        var device = await db.DispositivosUsuario
            .FirstOrDefaultAsync(d =>
                d.IdUsuario == usuario.IdUsuario &&
                d.IdentificadorCliente == normalizedClientId, ct);

        var reactivatedRevokedDevice = false;
        if (device is null)
        {
            device = new DispositivoUsuario
            {
                IdDispositivoUsuario = Guid.NewGuid(),
                IdUsuario = usuario.IdUsuario,
                IdentificadorCliente = normalizedClientId,
                NombreDispositivo = deviceName,
                Plataforma = platform,
                VersionApp = appVersion,
                Estado = "Activo",
                RegistradoEnUtc = now,
                UltimaActividadUtc = now
            };
            db.DispositivosUsuario.Add(device);
        }
        else
        {
            reactivatedRevokedDevice = !string.Equals(device.Estado, "Activo", StringComparison.OrdinalIgnoreCase);
            device.NombreDispositivo = deviceName;
            device.Plataforma = platform;
            if (appVersion is not null) device.VersionApp = appVersion;
            device.Estado = "Activo";
            device.RevocadoEnUtc = null;
            device.MotivoRevocacion = null;
            device.UltimaActividadUtc = now;
        }

        var rawRefreshToken = GenerateOpaqueRefreshToken();
        var refreshHash = ComputeTokenHash(rawRefreshToken);
        var refreshExpiry = now.AddDays(_options.RefreshTokenDays);

        var session = new SesionDispositivo
        {
            IdSesion = Guid.NewGuid(),
            IdUsuario = usuario.IdUsuario,
            IdDispositivoUsuario = device.IdDispositivoUsuario,
            FamiliaTokenId = Guid.NewGuid(),
            RefreshTokenHash = refreshHash,
            Estado = "Activa",
            CreadaEnUtc = now,
            UltimaRevalidacionUtc = now,
            ExpiraEnUtc = refreshExpiry,
            IpOrigen = Truncate(client.IpOrigen, 64),
            UserAgent = Truncate(client.UserAgent, 256),
            VersionRegistro = 1
        };
        db.SesionesDispositivo.Add(session);

        db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
        {
            IdEvento = Guid.NewGuid(),
            IdUsuario = usuario.IdUsuario,
            IdSesion = session.IdSesion,
            IdDispositivoUsuario = device.IdDispositivoUsuario,
            TipoEvento = reactivatedRevokedDevice ? "DEVICE_REAUTHORIZED_ON_LOGIN" : "LOGIN_SUCCESS",
            Detalle = SanitizeDetail(
                $"Sesión iniciada en dispositivo '{device.IdentificadorCliente}' ({device.Plataforma})."),
            IpOrigen = Truncate(client.IpOrigen, 64),
            OcurrioEnUtc = now
        });

        await db.SaveChangesAsync(ct);
        if (tx is not null)
            await tx.CommitAsync(ct);

        var hasExplicitClientDeviceId = !string.IsNullOrWhiteSpace(client.IdentificadorCliente) &&
                                        DeviceIdRegex().IsMatch(client.IdentificadorCliente.Trim());
        var accessToken = jwtTokenService.IssueToken(
            usuario,
            sessionId: session.IdSesion,
            deviceId: hasExplicitClientDeviceId ? device.IdentificadorCliente : null,
            nowUtc: now);

        return new CreatedDeviceSession(accessToken, rawRefreshToken, refreshExpiry, session, device);
    }

    public async Task<(DispositivoUsuario? Device, string? Error)> RegisterOrUpdateDeviceAsync(
        Guid userId,
        DeviceClientContext client,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(client.IdentificadorCliente) ||
            !DeviceIdRegex().IsMatch(client.IdentificadorCliente.Trim()))
        {
            return (null, "El identificador de dispositivo (idDispositivo) debe tener entre 3 y 120 caracteres válidos.");
        }

        var cleanClientId = client.IdentificadorCliente.Trim();
        var now = DateTime.UtcNow;
        var platform = NormalizePlatform(client.Plataforma);
        var deviceName = NormalizeDeviceName(client.NombreDispositivo, platform);
        var appVersion = Truncate(client.VersionApp, 40);

        var existing = await db.DispositivosUsuario
            .FirstOrDefaultAsync(d =>
                d.IdUsuario == userId &&
                d.IdentificadorCliente == cleanClientId, ct);

        if (existing is not null && !string.Equals(existing.Estado, "Activo", StringComparison.OrdinalIgnoreCase))
        {
            return (null, "Este dispositivo fue revocado. Inicia sesión nuevamente con tus credenciales para reautorizarlo.");
        }

        if (existing is null)
        {
            existing = new DispositivoUsuario
            {
                IdDispositivoUsuario = Guid.NewGuid(),
                IdUsuario = userId,
                IdentificadorCliente = cleanClientId,
                NombreDispositivo = deviceName,
                Plataforma = platform,
                VersionApp = appVersion,
                Estado = "Activo",
                RegistradoEnUtc = now,
                UltimaActividadUtc = now
            };
            db.DispositivosUsuario.Add(existing);
        }
        else
        {
            existing.NombreDispositivo = deviceName;
            existing.Plataforma = platform;
            if (appVersion is not null) existing.VersionApp = appVersion;
            existing.UltimaActividadUtc = now;
        }

        db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
        {
            IdEvento = Guid.NewGuid(),
            IdUsuario = userId,
            IdDispositivoUsuario = existing.IdDispositivoUsuario,
            TipoEvento = "DEVICE_REGISTERED",
            Detalle = SanitizeDetail($"Dispositivo '{existing.IdentificadorCliente}' registrado/actualizado ({existing.Plataforma})."),
            IpOrigen = Truncate(client.IpOrigen, 64),
            OcurrioEnUtc = now
        });

        await db.SaveChangesAsync(ct);
        return (existing, null);
    }

    public async Task<SessionValidationResult> ValidateActiveSessionAsync(
        Guid userId,
        Guid sessionId,
        CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        var session = await db.SesionesDispositivo.AsNoTracking()
            .FirstOrDefaultAsync(s => s.IdSesion == sessionId && s.IdUsuario == userId, ct);
        if (session is null)
        {
            return new SessionValidationResult(
                false,
                "AUTH_SESSION_REVOKED",
                "La sesión del dispositivo ya no existe o fue revocada.");
        }

        if (!string.Equals(session.Estado, "Activa", StringComparison.OrdinalIgnoreCase))
        {
            var code = string.Equals(session.Estado, "Expirada", StringComparison.OrdinalIgnoreCase)
                ? "AUTH_SESSION_EXPIRED"
                : "AUTH_SESSION_REVOKED";
            return new SessionValidationResult(
                false,
                code,
                session.MotivoRevocacion ?? "La sesión de este dispositivo fue revocada o expiró.",
                session);
        }

        if (session.ExpiraEnUtc <= now)
        {
            return new SessionValidationResult(
                false,
                "AUTH_SESSION_EXPIRED",
                "La sesión del dispositivo ha expirado. Inicia sesión nuevamente.",
                session);
        }

        var device = await db.DispositivosUsuario.AsNoTracking()
            .FirstOrDefaultAsync(d =>
                d.IdDispositivoUsuario == session.IdDispositivoUsuario &&
                d.IdUsuario == userId, ct);
        if (device is null || !string.Equals(device.Estado, "Activo", StringComparison.OrdinalIgnoreCase))
        {
            return new SessionValidationResult(
                false,
                "AUTH_DEVICE_REVOKED",
                device?.MotivoRevocacion ?? "Este dispositivo fue revocado y ya no tiene autorización.",
                session,
                device);
        }

        var usuarioActivo = await db.Usuarios.AsNoTracking()
            .AnyAsync(u => u.IdUsuario == userId && u.Estado.ToLower() == "activo", ct);
        if (!usuarioActivo)
        {
            return new SessionValidationResult(
                false,
                "AUTH_ACCOUNT_INACTIVE",
                "La cuenta de usuario se encuentra inactiva o suspendida.",
                session,
                device);
        }

        return new SessionValidationResult(true, null, null, session, device);
    }

    public async Task<RefreshSessionResult> RefreshSessionAsync(
        string rawRefreshToken,
        string? clientDeviceId,
        string? ipOrigen,
        string? userAgent,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(rawRefreshToken) || rawRefreshToken.Trim().Length < 20)
        {
            return new RefreshSessionResult(
                false,
                "AUTH_REFRESH_TOKEN_INVALID",
                "El token de renovación proporcionado no es válido.");
        }

        var tokenHash = ComputeTokenHash(rawRefreshToken);
        var bucket = byte.Parse(tokenHash.AsSpan(0, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        var gate = RefreshHashLocks[bucket];
        await gate.WaitAsync(ct);
        try
        {
            var now = DateTime.UtcNow;

            await using var tx = db.Database.IsRelational()
                ? await db.Database.BeginTransactionAsync(ct)
                : null;

            // 1. Detección de reutilización de refresh token previamente rotado o revocado
            var reusedHistory = await db.TokensRenovacionHistorial.AsNoTracking()
                .FirstOrDefaultAsync(h => h.TokenHash == tokenHash, ct);
            if (reusedHistory is not null)
            {
                await RevokeTokenFamilyInternalAsync(
                    reusedHistory.IdUsuario,
                    reusedHistory.FamiliaTokenId,
                    "Reutilización detectada de un refresh token previamente rotado o revocado.",
                    ipOrigen,
                    now,
                    ct);
                await db.SaveChangesAsync(ct);
                if (tx is not null) await tx.CommitAsync(ct);

                return new RefreshSessionResult(
                    false,
                    "AUTH_REFRESH_TOKEN_REUSE",
                    "Se detectó reutilización de un token de renovación revocado. Por seguridad, toda la sesión fue revocada.");
            }

            // 2. Buscar sesión por hash SHA-256 activo
            var session = await db.SesionesDispositivo
                .FirstOrDefaultAsync(s => s.RefreshTokenHash == tokenHash, ct);
            if (session is null)
            {
                return new RefreshSessionResult(
                    false,
                    "AUTH_REFRESH_TOKEN_INVALID",
                    "El token de renovación no es válido o ya no está activo.");
            }

            if (string.Equals(session.Estado, "Revocada", StringComparison.OrdinalIgnoreCase))
            {
                await RevokeTokenFamilyInternalAsync(
                    session.IdUsuario,
                    session.FamiliaTokenId,
                    "Intento de uso de refresh token perteneciente a una sesión revocada.",
                    ipOrigen,
                    now,
                    ct);
                await db.SaveChangesAsync(ct);
                if (tx is not null) await tx.CommitAsync(ct);

                return new RefreshSessionResult(
                    false,
                    "AUTH_REFRESH_TOKEN_REUSE",
                    "La sesión asociada fue revocada. Inicia sesión nuevamente con tus credenciales.");
            }

            if (session.ExpiraEnUtc <= now ||
                string.Equals(session.Estado, "Expirada", StringComparison.OrdinalIgnoreCase))
            {
                session.Estado = "Expirada";
                session.VersionRegistro += 1;
                db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
                {
                    IdEvento = Guid.NewGuid(),
                    IdUsuario = session.IdUsuario,
                    IdSesion = session.IdSesion,
                    IdDispositivoUsuario = session.IdDispositivoUsuario,
                    TipoEvento = "SESSION_EXPIRED",
                    Detalle = "Intento de renovación sobre una sesión expirada.",
                    IpOrigen = Truncate(ipOrigen, 64),
                    OcurrioEnUtc = now
                });
                await db.SaveChangesAsync(ct);
                if (tx is not null) await tx.CommitAsync(ct);

                return new RefreshSessionResult(
                    false,
                    "AUTH_SESSION_EXPIRED",
                    "La sesión ha expirado. Inicia sesión nuevamente con tus credenciales.");
            }

            var device = await db.DispositivosUsuario
                .FirstOrDefaultAsync(d =>
                    d.IdDispositivoUsuario == session.IdDispositivoUsuario &&
                    d.IdUsuario == session.IdUsuario, ct);
            if (device is null || !string.Equals(device.Estado, "Activo", StringComparison.OrdinalIgnoreCase))
            {
                session.Estado = "Revocada";
                session.RevocadaEnUtc = now;
                session.MotivoRevocacion = "Dispositivo revocado.";
                session.VersionRegistro += 1;
                ArchiveRefreshHashIfMissing(session, tokenHash, now);
                db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
                {
                    IdEvento = Guid.NewGuid(),
                    IdUsuario = session.IdUsuario,
                    IdSesion = session.IdSesion,
                    IdDispositivoUsuario = session.IdDispositivoUsuario,
                    TipoEvento = "REFRESH_REJECTED_DEVICE_REVOKED",
                    Detalle = "Renovación rechazada porque el dispositivo está revocado.",
                    IpOrigen = Truncate(ipOrigen, 64),
                    OcurrioEnUtc = now
                });
                await db.SaveChangesAsync(ct);
                if (tx is not null) await tx.CommitAsync(ct);

                return new RefreshSessionResult(
                    false,
                    "AUTH_DEVICE_REVOKED",
                    "Este dispositivo fue revocado y no puede renovar la sesión.");
            }

            if (!string.IsNullOrWhiteSpace(clientDeviceId) &&
                !string.Equals(clientDeviceId.Trim(), device.IdentificadorCliente, StringComparison.Ordinal))
            {
                db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
                {
                    IdEvento = Guid.NewGuid(),
                    IdUsuario = session.IdUsuario,
                    IdSesion = session.IdSesion,
                    IdDispositivoUsuario = device.IdDispositivoUsuario,
                    TipoEvento = "REFRESH_DEVICE_MISMATCH",
                    Detalle = "El identificador de dispositivo enviado no coincide con la sesión del refresh token.",
                    IpOrigen = Truncate(ipOrigen, 64),
                    OcurrioEnUtc = now
                });
                await db.SaveChangesAsync(ct);
                if (tx is not null) await tx.CommitAsync(ct);

                return new RefreshSessionResult(
                    false,
                    "AUTH_DEVICE_MISMATCH",
                    "El dispositivo enviado no corresponde a la sesión autenticada.");
            }

            var usuario = await db.Usuarios.AsNoTracking()
                .FirstOrDefaultAsync(u => u.IdUsuario == session.IdUsuario, ct);
            if (usuario is null || !string.Equals(usuario.Estado, "Activo", StringComparison.OrdinalIgnoreCase))
            {
                await RevokeTokenFamilyInternalAsync(
                    session.IdUsuario,
                    session.FamiliaTokenId,
                    "Cuenta de usuario inactiva o desactivada.",
                    ipOrigen,
                    now,
                    ct);
                await db.SaveChangesAsync(ct);
                if (tx is not null) await tx.CommitAsync(ct);

                return new RefreshSessionResult(
                    false,
                    "AUTH_ACCOUNT_INACTIVE",
                    "La cuenta ya no se encuentra activa.");
            }

            // 3. Rotación atómica: archivar hash anterior + emitir nuevo refresh token
            var nextRawRefreshToken = GenerateOpaqueRefreshToken();
            var nextRefreshHash = ComputeTokenHash(nextRawRefreshToken);
            var nextRefreshExpiry = now.AddDays(_options.RefreshTokenDays);

            ArchiveRefreshHashIfMissing(session, tokenHash, now);

            session.RefreshTokenHash = nextRefreshHash;
            session.UltimaRevalidacionUtc = now;
            session.ExpiraEnUtc = nextRefreshExpiry;
            session.IpOrigen = Truncate(ipOrigen, 64) ?? session.IpOrigen;
            session.UserAgent = Truncate(userAgent, 256) ?? session.UserAgent;
            session.VersionRegistro += 1;
            device.UltimaActividadUtc = now;

            db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
            {
                IdEvento = Guid.NewGuid(),
                IdUsuario = usuario.IdUsuario,
                IdSesion = session.IdSesion,
                IdDispositivoUsuario = device.IdDispositivoUsuario,
                TipoEvento = "SESSION_REFRESHED",
                Detalle = SanitizeDetail($"Refresh token rotado en dispositivo '{device.IdentificadorCliente}'."),
                IpOrigen = Truncate(ipOrigen, 64),
                OcurrioEnUtc = now
            });

            try
            {
                await db.SaveChangesAsync(ct);
                if (tx is not null) await tx.CommitAsync(ct);
            }
            catch (DbUpdateConcurrencyException)
            {
                return new RefreshSessionResult(
                    false,
                    "AUTH_REFRESH_TOKEN_CONFLICT",
                    "El token de renovación ya fue rotado por otra solicitud concurrente.");
            }
            catch (DbUpdateException)
            {
                return new RefreshSessionResult(
                    false,
                    "AUTH_REFRESH_TOKEN_CONFLICT",
                    "Conflicto al rotar el token de renovación.");
            }

            var bindDeviceClaim = !device.IdentificadorCliente.StartsWith("web-", StringComparison.Ordinal);
            var accessToken = jwtTokenService.IssueToken(
                usuario,
                sessionId: session.IdSesion,
                deviceId: bindDeviceClaim ? device.IdentificadorCliente : null,
                nowUtc: now);

            return new RefreshSessionResult(
                true,
                null,
                null,
                usuario,
                accessToken,
                nextRawRefreshToken,
                nextRefreshExpiry,
                session,
                device);
        }
        finally
        {
            gate.Release();
        }
    }

    public async Task<bool> RevokeSessionAsync(
        Guid userId,
        Guid sessionId,
        string reason,
        string eventType,
        string? ipOrigen,
        CancellationToken ct = default)
    {
        var session = await db.SesionesDispositivo
            .FirstOrDefaultAsync(s => s.IdSesion == sessionId && s.IdUsuario == userId, ct);
        if (session is null)
            return false;

        var now = DateTime.UtcNow;
        if (string.Equals(session.Estado, "Activa", StringComparison.OrdinalIgnoreCase))
        {
            session.Estado = "Revocada";
            session.RevocadaEnUtc = now;
            session.MotivoRevocacion = Truncate(reason, 200);
            session.VersionRegistro += 1;
            ArchiveRefreshHashIfMissing(session, session.RefreshTokenHash, now);
        }

        db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
        {
            IdEvento = Guid.NewGuid(),
            IdUsuario = userId,
            IdSesion = session.IdSesion,
            IdDispositivoUsuario = session.IdDispositivoUsuario,
            TipoEvento = eventType,
            Detalle = SanitizeDetail(reason),
            IpOrigen = Truncate(ipOrigen, 64),
            OcurrioEnUtc = now
        });

        await db.SaveChangesAsync(ct);
        return true;
    }

    public async Task<int> RevokeAllUserSessionsAsync(
        Guid userId,
        Guid? exceptSessionId,
        string reason,
        string eventType,
        string? ipOrigen,
        CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        var activeSessions = await db.SesionesDispositivo
            .Where(s => s.IdUsuario == userId && s.Estado == "Activa")
            .ToListAsync(ct);

        var revokedCount = 0;
        foreach (var session in activeSessions)
        {
            if (exceptSessionId.HasValue && session.IdSesion == exceptSessionId.Value)
                continue;

            session.Estado = "Revocada";
            session.RevocadaEnUtc = now;
            session.MotivoRevocacion = Truncate(reason, 200);
            session.VersionRegistro += 1;
            ArchiveRefreshHashIfMissing(session, session.RefreshTokenHash, now);
            revokedCount++;
        }

        Guid? validExceptSessionId = null;
        if (exceptSessionId.HasValue)
        {
            var existsInDb = activeSessions.Any(s => s.IdSesion == exceptSessionId.Value) ||
                             await db.SesionesDispositivo.AsNoTracking()
                                 .AnyAsync(s => s.IdSesion == exceptSessionId.Value, ct);
            if (existsInDb)
                validExceptSessionId = exceptSessionId;
        }

        db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
        {
            IdEvento = Guid.NewGuid(),
            IdUsuario = userId,
            IdSesion = validExceptSessionId,
            TipoEvento = eventType,
            Detalle = SanitizeDetail($"{reason} (sesiones revocadas: {revokedCount})."),
            IpOrigen = Truncate(ipOrigen, 64),
            OcurrioEnUtc = now
        });

        await db.SaveChangesAsync(ct);
        return revokedCount;
    }

    public async Task<(bool Found, int RevokedSessions)> RevokeDeviceAsync(
        Guid userId,
        Guid deviceId,
        string reason,
        string? ipOrigen,
        CancellationToken ct = default)
    {
        var device = await db.DispositivosUsuario
            .FirstOrDefaultAsync(d => d.IdDispositivoUsuario == deviceId && d.IdUsuario == userId, ct);
        if (device is null)
            return (false, 0);

        var now = DateTime.UtcNow;
        device.Estado = "Revocado";
        device.RevocadoEnUtc = now;
        device.MotivoRevocacion = Truncate(reason, 200);

        var sessions = await db.SesionesDispositivo
            .Where(s => s.IdUsuario == userId && s.IdDispositivoUsuario == deviceId && s.Estado == "Activa")
            .ToListAsync(ct);

        foreach (var session in sessions)
        {
            session.Estado = "Revocada";
            session.RevocadaEnUtc = now;
            session.MotivoRevocacion = Truncate(reason, 200);
            session.VersionRegistro += 1;
            ArchiveRefreshHashIfMissing(session, session.RefreshTokenHash, now);
        }

        db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
        {
            IdEvento = Guid.NewGuid(),
            IdUsuario = userId,
            IdDispositivoUsuario = device.IdDispositivoUsuario,
            TipoEvento = "DEVICE_REVOKED",
            Detalle = SanitizeDetail($"Dispositivo '{device.IdentificadorCliente}' revocado (sesiones cerradas: {sessions.Count})."),
            IpOrigen = Truncate(ipOrigen, 64),
            OcurrioEnUtc = now
        });

        await db.SaveChangesAsync(ct);
        return (true, sessions.Count);
    }

    public async Task<bool> LogoutBySessionOrTokenAsync(
        Guid? userId,
        Guid? sessionId,
        string? rawRefreshToken,
        string? ipOrigen,
        CancellationToken ct = default)
    {
        SesionDispositivo? session = null;
        if (sessionId.HasValue && userId.HasValue)
        {
            session = await db.SesionesDispositivo
                .FirstOrDefaultAsync(s => s.IdSesion == sessionId.Value && s.IdUsuario == userId.Value, ct);
        }
        else if (!string.IsNullOrWhiteSpace(rawRefreshToken))
        {
            var hash = ComputeTokenHash(rawRefreshToken);
            session = await db.SesionesDispositivo
                .FirstOrDefaultAsync(s => s.RefreshTokenHash == hash, ct);
        }

        if (session is null)
            return false;

        return await RevokeSessionAsync(
            session.IdUsuario,
            session.IdSesion,
            "Cierre de sesión solicitado por el dispositivo.",
            "DEVICE_LOGOUT",
            ipOrigen,
            ct);
    }

    public async Task TouchSessionRevalidationAsync(
        Guid sessionId,
        Guid deviceId,
        CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        var session = await db.SesionesDispositivo.FindAsync([sessionId], ct);
        if (session is not null && string.Equals(session.Estado, "Activa", StringComparison.OrdinalIgnoreCase))
        {
            session.UltimaRevalidacionUtc = now;
        }
        var device = await db.DispositivosUsuario.FindAsync([deviceId], ct);
        if (device is not null)
        {
            device.UltimaActividadUtc = now;
        }
        await db.SaveChangesAsync(ct);
    }

    public async Task LogSecurityEventAsync(
        Guid? userId,
        Guid? sessionId,
        Guid? deviceId,
        string eventType,
        string detail,
        string? ipOrigen,
        CancellationToken ct = default)
    {
        db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
        {
            IdEvento = Guid.NewGuid(),
            IdUsuario = userId,
            IdSesion = sessionId,
            IdDispositivoUsuario = deviceId,
            TipoEvento = Truncate(eventType, 64) ?? "SECURITY_EVENT",
            Detalle = SanitizeDetail(detail),
            IpOrigen = Truncate(ipOrigen, 64),
            OcurrioEnUtc = DateTime.UtcNow
        });
        await db.SaveChangesAsync(ct);
    }

    private async Task RevokeTokenFamilyInternalAsync(
        Guid userId,
        Guid familyId,
        string reason,
        string? ipOrigen,
        DateTime now,
        CancellationToken ct)
    {
        var familySessions = await db.SesionesDispositivo
            .Where(s => s.IdUsuario == userId && s.FamiliaTokenId == familyId)
            .ToListAsync(ct);

        Guid? affectedSessionId = null;
        Guid? affectedDeviceId = null;
        foreach (var s in familySessions)
        {
            affectedSessionId ??= s.IdSesion;
            affectedDeviceId ??= s.IdDispositivoUsuario;
            if (!string.Equals(s.Estado, "Revocada", StringComparison.OrdinalIgnoreCase))
            {
                s.Estado = "Revocada";
                s.RevocadaEnUtc = now;
                s.MotivoRevocacion = Truncate(reason, 200);
                s.VersionRegistro += 1;
            }
            ArchiveRefreshHashIfMissing(s, s.RefreshTokenHash, now);
        }

        db.EventosSeguridadSesion.Add(new EventoSeguridadSesion
        {
            IdEvento = Guid.NewGuid(),
            IdUsuario = userId,
            IdSesion = affectedSessionId,
            IdDispositivoUsuario = affectedDeviceId,
            TipoEvento = "REFRESH_TOKEN_REUSE_DETECTED",
            Detalle = SanitizeDetail(reason),
            IpOrigen = Truncate(ipOrigen, 64),
            OcurrioEnUtc = now
        });
    }

    private void ArchiveRefreshHashIfMissing(SesionDispositivo session, string tokenHash, DateTime now)
    {
        if (string.IsNullOrWhiteSpace(tokenHash)) return;
        var alreadyTracked = db.TokensRenovacionHistorial.Local.Any(h => h.TokenHash == tokenHash) ||
                             db.TokensRenovacionHistorial.AsNoTracking().Any(h => h.TokenHash == tokenHash);
        if (alreadyTracked) return;

        db.TokensRenovacionHistorial.Add(new TokenRenovacionHistorial
        {
            IdHistorial = Guid.NewGuid(),
            IdSesion = session.IdSesion,
            IdUsuario = session.IdUsuario,
            FamiliaTokenId = session.FamiliaTokenId,
            TokenHash = tokenHash,
            ConsumidoEnUtc = now,
            ExpiraEnUtc = session.ExpiraEnUtc
        });
    }
}
