using System.ComponentModel.DataAnnotations;
using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Controllers;

public sealed record LoginRequest(
    [Required, EmailAddress, StringLength(254)] string Correo,
    [Required, StringLength(200, MinimumLength = 8)] string Contrasena,
    [StringLength(120)] string? IdDispositivo = null,
    [StringLength(120)] string? NombreDispositivo = null,
    [StringLength(40)] string? Plataforma = null,
    [StringLength(40)] string? VersionApp = null);

public sealed record LoginResponse(
    string Token,
    DateTime ExpiraEn,
    Guid IdUsuario,
    string Nombre,
    IReadOnlyList<LoginRancho> Ranchos,
    string? Correo = null,
    string? FotoPerfilUrl = null,
    UserConfigDto? Configuracion = null,
    DateTime? FechaServidorUtc = null,
    string? RefreshToken = null,
    DateTime? RefreshExpiraEn = null,
    Guid? IdSesion = null,
    Guid? IdDispositivoUsuario = null,
    string? IdDispositivo = null);

public sealed record LoginRancho(Guid IdRancho, string Nombre, string Rol);

public sealed record SessionInfoResponse(
    DateTime ExpiraEn,
    Guid IdUsuario,
    string Nombre,
    IReadOnlyList<LoginRancho> Ranchos,
    string? Correo = null,
    string? FotoPerfilUrl = null,
    UserConfigDto? Configuracion = null,
    string? Token = null,
    DateTime? FechaServidorUtc = null,
    Guid? IdSesion = null,
    Guid? IdDispositivoUsuario = null,
    string? IdDispositivo = null,
    string? EstadoSesion = null,
    string? EstadoDispositivo = null);

public sealed record RegisterDeviceRequest(
    [Required, StringLength(120, MinimumLength = 3)] string IdDispositivo,
    [StringLength(120)] string? NombreDispositivo = null,
    [StringLength(40)] string? Plataforma = null,
    [StringLength(40)] string? VersionApp = null);

public sealed record DeviceSummaryResponse(
    Guid IdDispositivoUsuario,
    string IdDispositivo,
    string NombreDispositivo,
    string Plataforma,
    string? VersionApp,
    string Estado,
    DateTime RegistradoEnUtc,
    DateTime UltimaActividadUtc,
    DateTime? RevocadoEnUtc);

public sealed record RefreshSessionRequest(
    [Required, StringLength(256, MinimumLength = 20)] string RefreshToken,
    [StringLength(120)] string? IdDispositivo = null);

public sealed record LogoutRequest(
    [StringLength(256)] string? RefreshToken = null);

public sealed record RevokeAllSessionsRequest(bool IncluirActual = true);

public sealed record DeviceSessionSummaryResponse(
    Guid IdSesion,
    Guid IdDispositivoUsuario,
    string IdDispositivo,
    string NombreDispositivo,
    string Plataforma,
    string? VersionApp,
    string EstadoSesion,
    string EstadoDispositivo,
    bool EsSesionActual,
    DateTime CreadaEnUtc,
    DateTime UltimaRevalidacionUtc,
    DateTime ExpiraEnUtc,
    DateTime? RevocadaEnUtc,
    string? MotivoRevocacion);

public sealed record RevalidateSessionRequest(
    IReadOnlyList<Guid>? RanchosConocidosCliente = null,
    [StringLength(120)] string? IdDispositivo = null);

public sealed record RevalidateSessionResponse(
    bool Autorizado,
    bool PermitirSincronizacion,
    Guid IdUsuario,
    string Nombre,
    string Correo,
    Guid? IdSesion,
    Guid? IdDispositivoUsuario,
    string? IdDispositivo,
    string EstadoSesion,
    string EstadoDispositivo,
    IReadOnlyList<LoginRancho> Ranchos,
    IReadOnlyList<Guid> RanchosRevocados,
    DateTime FechaServidorUtc);

public sealed record SecurityEventResponse(
    Guid IdEvento,
    Guid? IdSesion,
    Guid? IdDispositivoUsuario,
    string TipoEvento,
    string Detalle,
    string? IpOrigen,
    DateTime OcurrioEnUtc);

public sealed record OperationMessageResponse(string Mensaje);

public sealed record RevokeSessionResponse(string Mensaje, Guid IdSesion);

public sealed record RevokeAllSessionsResponse(string Mensaje, int SesionesRevocadas);

public sealed record RevokeDeviceResponse(
    string Mensaje,
    Guid IdDispositivoUsuario,
    int SesionesRevocadas);

[ApiController]
[Route("api/auth")]
public sealed class AuthController(
    FarmDbContext db,
    IConfiguration configuration,
    ProfilePhotoStorageService? photoStorage = null,
    IJwtTokenService? jwtTokenService = null,
    IDeviceSessionService? deviceSessionService = null) : ControllerBase
{
    public const string AuthCookieName = "farmbovi_auth";
    private static readonly PasswordHasher<Usuario> Hasher = new();

    private IJwtTokenService TokenService =>
        jwtTokenService ?? new JwtTokenService(JwtAuthOptions.FromConfiguration(configuration));

    private IDeviceSessionService SessionService =>
        deviceSessionService ?? new DeviceSessionService(
            db,
            TokenService,
            SessionSecurityOptions.FromConfiguration(configuration));

    private ObjectResult AuthProblem(int statusCode, string title, string detail, string errorCode)
    {
        var problem = FarmBoviAuthSetup.CreateAuthProblemDetails(
            HttpContext,
            statusCode,
            title,
            detail,
            errorCode);
        return new ObjectResult(problem)
        {
            StatusCode = statusCode,
            ContentTypes = { "application/problem+json" }
        };
    }

    private string? ResolveClientIp() =>
        HttpContext?.Connection.RemoteIpAddress?.ToString();

    private string? ResolveUserAgent() =>
        Request?.Headers.UserAgent.ToString();

    private string? ResolveHeaderDeviceId() =>
        Request?.Headers["X-Device-Id"].FirstOrDefault();

    [HttpPost("login")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(LoginResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<LoginResponse>> Login(LoginRequest input, CancellationToken ct)
    {
        var correo = input.Correo.Trim().ToLowerInvariant();
        var usuario = await db.Usuarios.AsNoTracking()
            .FirstOrDefaultAsync(u => u.Correo.ToLower() == correo, ct);
        if (usuario is null || !usuario.Estado.Equals("Activo", StringComparison.OrdinalIgnoreCase))
        {
            await SessionService.LogSecurityEventAsync(
                usuario?.IdUsuario,
                null,
                null,
                "LOGIN_FAILED",
                $"Intento de inicio de sesión rechazado para '{correo}' (cuenta inexistente o inactiva).",
                ResolveClientIp(),
                ct);
            return this.UnauthorizedProblem("Correo o contraseña incorrectos.", "AUTH_INVALID_CREDENTIALS");
        }

        var resultado = Hasher.VerifyHashedPassword(usuario, usuario.Contrasena, input.Contrasena);
        if (resultado == PasswordVerificationResult.Failed)
        {
            await SessionService.LogSecurityEventAsync(
                usuario.IdUsuario,
                null,
                null,
                "LOGIN_FAILED",
                "Intento de inicio de sesión rechazado por contraseña incorrecta.",
                ResolveClientIp(),
                ct);
            return this.UnauthorizedProblem("Correo o contraseña incorrectos.", "AUTH_INVALID_CREDENTIALS");
        }

        var deviceContext = new DeviceClientContext(
            IdentificadorCliente: input.IdDispositivo ?? ResolveHeaderDeviceId(),
            NombreDispositivo: input.NombreDispositivo,
            Plataforma: input.Plataforma,
            VersionApp: input.VersionApp,
            IpOrigen: ResolveClientIp(),
            UserAgent: ResolveUserAgent());

        var response = await BuildLoginResponseWithSessionAsync(usuario, deviceContext, ct);
        AppendAuthCookie(response.Token, response.ExpiraEn);
        return Ok(response);
    }

    [HttpGet("session")]
    [Authorize]
    [ProducesResponseType(typeof(SessionInfoResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<SessionInfoResponse>> GetSession(CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null)
            return this.UnauthorizedProblem("Sesión no válida o expirada.", "AUTH_SESSION_INVALID");

        var usuario = await db.Usuarios.AsNoTracking()
            .FirstOrDefaultAsync(u => u.IdUsuario == userId.Value && u.Estado.ToLower() == "activo", ct);
        if (usuario is null)
            return this.UnauthorizedProblem("La cuenta ya no se encuentra activa.", "AUTH_ACCOUNT_INACTIVE");

        var sessionId = DeviceSessionService.GetSessionId(User);
        SesionDispositivo? session = null;
        DispositivoUsuario? device = null;
        if (sessionId.HasValue)
        {
            var validation = await SessionService.ValidateActiveSessionAsync(userId.Value, sessionId.Value, ct);
            if (!validation.IsValid)
            {
                return AuthProblem(
                    StatusCodes.Status401Unauthorized,
                    "Sesión no válida.",
                    validation.Detail ?? "La sesión del dispositivo fue revocada o expiró.",
                    validation.ErrorCode ?? "AUTH_SESSION_REVOKED");
            }

            session = validation.Session;
            device = validation.Device;
            if (session is not null && device is not null)
            {
                await SessionService.TouchSessionRevalidationAsync(session.IdSesion, device.IdDispositivoUsuario, ct);
            }
        }

        var expClaim = User.FindFirstValue(JwtRegisteredClaimNames.Exp) ?? User.FindFirstValue("exp");
        var expiraEn = long.TryParse(expClaim, out var expSeconds)
            ? DateTimeOffset.FromUnixTimeSeconds(expSeconds).UtcDateTime
            : TokenService.ResolveFallbackExpiration();

        var activeToken = ExtractActiveRequestToken();
        var ranchos = await LoadActiveRanchesAsync(usuario.IdUsuario, ct);
        return Ok(new SessionInfoResponse(
            ExpiraEn: expiraEn,
            IdUsuario: usuario.IdUsuario,
            Nombre: usuario.Nombre,
            Ranchos: ranchos,
            Correo: usuario.Correo,
            FotoPerfilUrl: photoStorage is not null
                ? photoStorage.ToPublicUrl(usuario.FotoPerfilRuta)
                : ProfilePhotoStorageService.ToPublicUrlStatic(usuario.FotoPerfilRuta),
            Configuracion: UserConfigDto.ParseOrDefault(usuario.ConfiguracionJson),
            Token: activeToken,
            FechaServidorUtc: DateTime.UtcNow,
            IdSesion: session?.IdSesion,
            IdDispositivoUsuario: device?.IdDispositivoUsuario,
            IdDispositivo: device?.IdentificadorCliente,
            EstadoSesion: session?.Estado ?? "Activa",
            EstadoDispositivo: device?.Estado ?? "Activo"));
    }

    [HttpPost("refresh")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(LoginResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<LoginResponse>> Refresh(RefreshSessionRequest input, CancellationToken ct)
    {
        var result = await SessionService.RefreshSessionAsync(
            input.RefreshToken,
            input.IdDispositivo ?? ResolveHeaderDeviceId(),
            ResolveClientIp(),
            ResolveUserAgent(),
            ct);

        if (!result.Success || result.Usuario is null || result.AccessToken is null ||
            result.Session is null || result.Device is null || result.RawRefreshToken is null)
        {
            return AuthProblem(
                StatusCodes.Status401Unauthorized,
                "Renovación rechazada.",
                result.Detail ?? "No se pudo renovar la sesión.",
                result.ErrorCode ?? "AUTH_REFRESH_TOKEN_INVALID");
        }

        var ranchos = await LoadActiveRanchesAsync(result.Usuario.IdUsuario, ct);
        AppendAuthCookie(result.AccessToken.Token, result.AccessToken.ExpiresAtUtc);

        return Ok(new LoginResponse(
            Token: result.AccessToken.Token,
            ExpiraEn: result.AccessToken.ExpiresAtUtc,
            IdUsuario: result.Usuario.IdUsuario,
            Nombre: result.Usuario.Nombre,
            Ranchos: ranchos,
            Correo: result.Usuario.Correo,
            FotoPerfilUrl: photoStorage is not null
                ? photoStorage.ToPublicUrl(result.Usuario.FotoPerfilRuta)
                : ProfilePhotoStorageService.ToPublicUrlStatic(result.Usuario.FotoPerfilRuta),
            Configuracion: UserConfigDto.ParseOrDefault(result.Usuario.ConfiguracionJson),
            FechaServidorUtc: DateTime.UtcNow,
            RefreshToken: result.RawRefreshToken,
            RefreshExpiraEn: result.RefreshExpiresAtUtc,
            IdSesion: result.Session.IdSesion,
            IdDispositivoUsuario: result.Device.IdDispositivoUsuario,
            IdDispositivo: result.Device.IdentificadorCliente));
    }

    [HttpPost("devices/register")]
    [Authorize]
    [ProducesResponseType(typeof(DeviceSummaryResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    public async Task<ActionResult<DeviceSummaryResponse>> RegisterDevice(
        RegisterDeviceRequest input,
        CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null)
            return this.UnauthorizedProblem();

        var (device, error) = await SessionService.RegisterOrUpdateDeviceAsync(
            userId.Value,
            new DeviceClientContext(
                IdentificadorCliente: input.IdDispositivo,
                NombreDispositivo: input.NombreDispositivo,
                Plataforma: input.Plataforma,
                VersionApp: input.VersionApp,
                IpOrigen: ResolveClientIp(),
                UserAgent: ResolveUserAgent()),
            ct);

        if (device is null)
        {
            return error?.Contains("revocado", StringComparison.OrdinalIgnoreCase) == true
                ? AuthProblem(
                    StatusCodes.Status403Forbidden,
                    "Dispositivo revocado.",
                    error,
                    "AUTH_DEVICE_REVOKED")
                : this.ValidationError(error ?? "No se pudo registrar el dispositivo.", "idDispositivo");
        }

        return Ok(new DeviceSummaryResponse(
            device.IdDispositivoUsuario,
            device.IdentificadorCliente,
            device.NombreDispositivo,
            device.Plataforma,
            device.VersionApp,
            device.Estado,
            device.RegistradoEnUtc,
            device.UltimaActividadUtc,
            device.RevocadoEnUtc));
    }

    [HttpGet("sessions")]
    [Authorize]
    [ProducesResponseType(typeof(IReadOnlyList<DeviceSessionSummaryResponse>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<IReadOnlyList<DeviceSessionSummaryResponse>>> ListSessions(CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null)
            return this.UnauthorizedProblem();

        var currentSessionId = DeviceSessionService.GetSessionId(User);
        var rows = await (
            from s in db.SesionesDispositivo.AsNoTracking()
            join d in db.DispositivosUsuario.AsNoTracking() on s.IdDispositivoUsuario equals d.IdDispositivoUsuario
            where s.IdUsuario == userId.Value
            orderby s.UltimaRevalidacionUtc descending
            select new DeviceSessionSummaryResponse(
                s.IdSesion,
                d.IdDispositivoUsuario,
                d.IdentificadorCliente,
                d.NombreDispositivo,
                d.Plataforma,
                d.VersionApp,
                s.Estado,
                d.Estado,
                currentSessionId.HasValue && s.IdSesion == currentSessionId.Value,
                s.CreadaEnUtc,
                s.UltimaRevalidacionUtc,
                s.ExpiraEnUtc,
                s.RevocadaEnUtc,
                s.MotivoRevocacion)).ToListAsync(ct);

        return Ok(rows);
    }

    [HttpPost("sessions/{idSesion:guid}/revoke")]
    [Authorize]
    [ProducesResponseType(typeof(RevokeSessionResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<RevokeSessionResponse>> RevokeSession(Guid idSesion, CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null)
            return this.UnauthorizedProblem();

        var revoked = await SessionService.RevokeSessionAsync(
            userId.Value,
            idSesion,
            "Sesión revocada manualmente por el usuario.",
            "SESSION_REVOKED",
            ResolveClientIp(),
            ct);
        if (!revoked)
            return this.NotFoundProblem("La sesión especificada no existe para esta cuenta.");

        var currentSessionId = DeviceSessionService.GetSessionId(User);
        if (currentSessionId == idSesion)
            DeleteAuthCookie();

        return Ok(new RevokeSessionResponse("Sesión revocada correctamente.", idSesion));
    }

    [HttpPost("sessions/revoke-all")]
    [Authorize]
    [ProducesResponseType(typeof(RevokeAllSessionsResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<RevokeAllSessionsResponse>> RevokeAllSessions(
        [FromBody] RevokeAllSessionsRequest? input,
        CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null)
            return this.UnauthorizedProblem();

        var includeCurrent = input?.IncluirActual ?? true;
        var currentSessionId = DeviceSessionService.GetSessionId(User);
        var exceptId = includeCurrent ? null : currentSessionId;

        var count = await SessionService.RevokeAllUserSessionsAsync(
            userId.Value,
            exceptId,
            includeCurrent
                ? "Revocación global de todas las sesiones solicitada por el usuario."
                : "Revocación de todas las demás sesiones solicitada por el usuario.",
            "ALL_SESSIONS_REVOKED",
            ResolveClientIp(),
            ct);

        if (includeCurrent)
            DeleteAuthCookie();

        return Ok(new RevokeAllSessionsResponse("Sesiones revocadas correctamente.", count));
    }

    [HttpPost("devices/{idDispositivoUsuario:guid}/revoke")]
    [Authorize]
    [ProducesResponseType(typeof(RevokeDeviceResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<RevokeDeviceResponse>> RevokeDevice(Guid idDispositivoUsuario, CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null)
            return this.UnauthorizedProblem();

        var (found, revokedSessions) = await SessionService.RevokeDeviceAsync(
            userId.Value,
            idDispositivoUsuario,
            "Dispositivo revocado por el usuario.",
            ResolveClientIp(),
            ct);
        if (!found)
            return this.NotFoundProblem("El dispositivo especificado no existe para esta cuenta.");

        return Ok(new RevokeDeviceResponse(
            "Dispositivo y sesiones asociadas revocados correctamente.",
            idDispositivoUsuario,
            revokedSessions));
    }

    /// <summary>
    /// Revalidación integral para dispositivos que recuperan conectividad tras trabajar offline:
    /// valida cuenta activa, sesión activa, dispositivo autorizado, recalcula ranchos y permisos
    /// desde base de datos (sin confiar en ranchos declarados por el cliente) y reporta revocaciones.
    /// </summary>
    [HttpPost("revalidate")]
    [Authorize]
    [ProducesResponseType(typeof(RevalidateSessionResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<RevalidateSessionResponse>> Revalidate(
        [FromBody] RevalidateSessionRequest? input,
        CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null)
            return this.UnauthorizedProblem();

        var usuario = await db.Usuarios.AsNoTracking()
            .FirstOrDefaultAsync(u => u.IdUsuario == userId.Value && u.Estado.ToLower() == "activo", ct);
        if (usuario is null)
        {
            return AuthProblem(
                StatusCodes.Status401Unauthorized,
                "Cuenta inactiva.",
                "La cuenta de usuario ya no se encuentra activa.",
                "AUTH_ACCOUNT_INACTIVE");
        }

        var sessionId = DeviceSessionService.GetSessionId(User);
        SesionDispositivo? session = null;
        DispositivoUsuario? device = null;

        if (sessionId.HasValue)
        {
            var validation = await SessionService.ValidateActiveSessionAsync(userId.Value, sessionId.Value, ct);
            if (!validation.IsValid)
            {
                await SessionService.LogSecurityEventAsync(
                    userId.Value,
                    validation.Session?.IdSesion,
                    validation.Device?.IdDispositivoUsuario,
                    "OFFLINE_REVALIDATION_REJECTED",
                    validation.Detail ?? "Revalidación post-offline rechazada por sesión o dispositivo revocado.",
                    ResolveClientIp(),
                    ct);
                return AuthProblem(
                    StatusCodes.Status401Unauthorized,
                    "Revalidación rechazada.",
                    validation.Detail ?? "La sesión o dispositivo fue revocado.",
                    validation.ErrorCode ?? "AUTH_SESSION_REVOKED");
            }

            session = validation.Session;
            device = validation.Device;

            var declaredDevice = input?.IdDispositivo ?? ResolveHeaderDeviceId();
            if (!string.IsNullOrWhiteSpace(declaredDevice) &&
                device is not null &&
                !string.Equals(declaredDevice.Trim(), device.IdentificadorCliente, StringComparison.Ordinal))
            {
                await SessionService.LogSecurityEventAsync(
                    userId.Value,
                    session?.IdSesion,
                    device.IdDispositivoUsuario,
                    "OFFLINE_REVALIDATION_REJECTED",
                    "Identificador de dispositivo inconsistente durante revalidación post-offline.",
                    ResolveClientIp(),
                    ct);
                return AuthProblem(
                    StatusCodes.Status401Unauthorized,
                    "Dispositivo no coincide.",
                    "El identificador del dispositivo no coincide con la sesión autenticada.",
                    "AUTH_DEVICE_MISMATCH");
            }

            if (session is not null && device is not null)
            {
                await SessionService.TouchSessionRevalidationAsync(session.IdSesion, device.IdDispositivoUsuario, ct);
            }
        }

        var authorizedRanches = await LoadActiveRanchesAsync(usuario.IdUsuario, ct);
        var authorizedSet = authorizedRanches.Select(r => r.IdRancho).ToHashSet();
        var revokedRanches = (input?.RanchosConocidosCliente ?? Array.Empty<Guid>())
            .Where(id => id != Guid.Empty && !authorizedSet.Contains(id))
            .Distinct()
            .ToList();

        await SessionService.LogSecurityEventAsync(
            usuario.IdUsuario,
            session?.IdSesion,
            device?.IdDispositivoUsuario,
            "OFFLINE_REVALIDATION_SUCCESS",
            $"Revalidación post-offline confirmada (ranchos autorizados: {authorizedRanches.Count}, ranchos revocados: {revokedRanches.Count}).",
            ResolveClientIp(),
            ct);

        return Ok(new RevalidateSessionResponse(
            Autorizado: true,
            PermitirSincronizacion: true,
            IdUsuario: usuario.IdUsuario,
            Nombre: usuario.Nombre,
            Correo: usuario.Correo,
            IdSesion: session?.IdSesion,
            IdDispositivoUsuario: device?.IdDispositivoUsuario,
            IdDispositivo: device?.IdentificadorCliente,
            EstadoSesion: session?.Estado ?? "Activa",
            EstadoDispositivo: device?.Estado ?? "Activo",
            Ranchos: authorizedRanches,
            RanchosRevocados: revokedRanches,
            FechaServidorUtc: DateTime.UtcNow));
    }

    [HttpGet("security-events")]
    [Authorize]
    [ProducesResponseType(typeof(IReadOnlyList<SecurityEventResponse>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<IReadOnlyList<SecurityEventResponse>>> ListSecurityEvents(
        [FromQuery] int limite = 50,
        CancellationToken ct = default)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null)
            return this.UnauthorizedProblem();

        var cap = Math.Clamp(limite, 1, 100);
        var events = await db.EventosSeguridadSesion.AsNoTracking()
            .Where(e => e.IdUsuario == userId.Value)
            .OrderByDescending(e => e.OcurrioEnUtc)
            .Take(cap)
            .Select(e => new SecurityEventResponse(
                e.IdEvento,
                e.IdSesion,
                e.IdDispositivoUsuario,
                e.TipoEvento,
                e.Detalle,
                e.IpOrigen,
                e.OcurrioEnUtc))
            .ToListAsync(ct);

        return Ok(events);
    }

    [HttpPost("logout")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(OperationMessageResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<OperationMessageResponse>> Logout([FromBody] LogoutRequest? input = null, CancellationToken ct = default)
    {
        var userId = RanchAccessService.GetUserId(User);
        var sessionId = DeviceSessionService.GetSessionId(User);
        await SessionService.LogoutBySessionOrTokenAsync(
            userId,
            sessionId,
            input?.RefreshToken,
            ResolveClientIp(),
            ct);

        DeleteAuthCookie();
        return Ok(new OperationMessageResponse("Sesión cerrada correctamente."));
    }

    [HttpPost("register")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(LoginResponse), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<LoginResponse>> Register(RegisterRequest input, CancellationToken ct)
    {
        var nombre = input.Nombre.Trim();
        var correo = input.Correo.Trim().ToLowerInvariant();

        if (nombre.Length < 2)
            return this.ValidationError("El nombre completo debe tener al menos 2 caracteres.", "nombre");

        var exists = await db.Usuarios.AsNoTracking()
            .AnyAsync(u => u.Correo.ToLower() == correo, ct);
        if (exists)
            return this.ConflictProblem("Ya existe una cuenta registrada con ese correo electrónico.");

        var usuario = new Usuario
        {
            IdUsuario = Guid.NewGuid(),
            Nombre = nombre,
            Correo = correo,
            Estado = "Activo",
            FotoPerfilRuta = null,
            ConfiguracionJson = UserConfigDto.Default.ToJson(),
            CreadoEn = DateTime.UtcNow
        };
        usuario.Contrasena = Hasher.HashPassword(usuario, input.Contrasena);

        db.Usuarios.Add(usuario);
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            return this.ConflictProblem("Ya existe una cuenta registrada con ese correo electrónico.");
        }

        var deviceContext = new DeviceClientContext(
            IdentificadorCliente: ResolveHeaderDeviceId(),
            NombreDispositivo: null,
            Plataforma: "web",
            VersionApp: null,
            IpOrigen: ResolveClientIp(),
            UserAgent: ResolveUserAgent());

        var response = await BuildLoginResponseWithSessionAsync(usuario, deviceContext, ct);
        return StatusCode(StatusCodes.Status201Created, response);
    }

    private async Task<LoginResponse> BuildLoginResponseWithSessionAsync(
        Usuario usuario,
        DeviceClientContext deviceContext,
        CancellationToken ct)
    {
        var created = await SessionService.CreateSessionAsync(usuario, deviceContext, ct);
        var ranchos = await LoadActiveRanchesAsync(usuario.IdUsuario, ct);

        return new LoginResponse(
            Token: created.AccessToken.Token,
            ExpiraEn: created.AccessToken.ExpiresAtUtc,
            IdUsuario: usuario.IdUsuario,
            Nombre: usuario.Nombre,
            Ranchos: ranchos,
            Correo: usuario.Correo,
            FotoPerfilUrl: photoStorage is not null
                ? photoStorage.ToPublicUrl(usuario.FotoPerfilRuta)
                : ProfilePhotoStorageService.ToPublicUrlStatic(usuario.FotoPerfilRuta),
            Configuracion: UserConfigDto.ParseOrDefault(usuario.ConfiguracionJson),
            FechaServidorUtc: DateTime.UtcNow,
            RefreshToken: created.RawRefreshToken,
            RefreshExpiraEn: created.RefreshExpiresAtUtc,
            IdSesion: created.Session.IdSesion,
            IdDispositivoUsuario: created.Device.IdDispositivoUsuario,
            IdDispositivo: created.Device.IdentificadorCliente);
    }

    private string? ExtractActiveRequestToken()
    {
        var authHeader = Request?.Headers.Authorization.ToString();
        if (!string.IsNullOrWhiteSpace(authHeader) &&
            authHeader.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
        {
            var bearer = authHeader["Bearer ".Length..].Trim();
            if (!string.IsNullOrWhiteSpace(bearer)) return bearer;
        }

        if (Request?.Cookies.TryGetValue(AuthCookieName, out var cookieToken) == true &&
            !string.IsNullOrWhiteSpace(cookieToken))
        {
            return cookieToken.Trim();
        }

        return null;
    }

    private Task<List<LoginRancho>> LoadActiveRanchesAsync(Guid userId, CancellationToken ct) =>
        (from ur in db.UsuarioRanchos.AsNoTracking()
         join r in db.Ranchos.AsNoTracking() on ur.IdRancho equals r.IdRancho
         where ur.IdUsuario == userId && ur.FechaBaja == null &&
               ur.Estado.ToLower() == "activo" && r.EliminadoEn == null
         orderby r.Nombre
         select new LoginRancho(r.IdRancho, r.Nombre, ur.Rol)).ToListAsync(ct);

    private CookieOptions BuildAuthCookieOptions(DateTimeOffset? expires = null) =>
        TokenService.BuildAuthCookieOptions(Request, expires);

    private void AppendAuthCookie(string token, DateTime expirationUtc)
    {
        if (Response is null) return;
        Response.Cookies.Append(
            AuthCookieName,
            token,
            BuildAuthCookieOptions(new DateTimeOffset(DateTime.SpecifyKind(expirationUtc, DateTimeKind.Utc))));
    }

    private void DeleteAuthCookie()
    {
        if (Response is null) return;
        Response.Cookies.Delete(AuthCookieName, BuildAuthCookieOptions());
    }
}
