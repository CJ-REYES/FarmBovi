using System.ComponentModel.DataAnnotations;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Controllers;

public sealed record UsuarioRequest(
    [Required, StringLength(120)] string Nombre,
    [Required, EmailAddress, StringLength(254)] string Correo,
    [StringLength(200, MinimumLength = 8)] string? Contrasena,
    [Required, StringLength(20)] string Estado,
    Guid? IdUsuario = null,
    [StringLength(200)] string? ContrasenaActual = null);

public sealed record UsuarioResponse(
    Guid IdUsuario,
    string Nombre,
    string Correo,
    string Estado,
    DateTime CreadoEn,
    string? FotoPerfilUrl = null,
    UserConfigDto? Configuracion = null);

/// <summary>
/// Reglas de permisos:
/// <list type="bullet">
/// <item>Cualquier usuario autenticado puede consultar y actualizar su propio perfil, contraseña,
/// configuración y fotografía de perfil bajo <c>/api/usuarios/me</c> (sin cambiar su estado).</item>
/// <item>Un administrador (rol Admin/Administrador/Propietario) puede consultar a los usuarios de sus ranchos.</item>
/// <item>Crear usuarios vía <c>POST /api/usuarios</c> requiere ser administrador de al menos un rancho
/// (el registro público se atiende en <c>POST /api/auth/register</c>).</item>
/// <item>Modificar, restablecer contraseña o eliminar a otro usuario requiere ser administrador de todos
/// los ranchos a los que pertenece ese usuario. Nadie puede eliminarse a sí mismo.</item>
/// </list>
/// </summary>
[ApiController]
[Route("api/usuarios")]
[Authorize]
public sealed class UsuarioController(
    FarmDbContext db,
    RanchAccessService access,
    ProfilePhotoStorageService? photoStorage = null,
    IDeviceSessionService? sessionService = null) : ControllerBase
{
    private static readonly PasswordHasher<Usuario> Hasher = new();

    private ProfilePhotoStorageService Storage =>
        photoStorage ?? new ProfilePhotoStorageService(AppContext.BaseDirectory);

    private UsuarioResponse ToResponse(Usuario user) =>
        new(
            user.IdUsuario,
            user.Nombre,
            user.Correo,
            user.Estado,
            user.CreadoEn,
            ProfilePhotoStorageService.ToPublicUrlStatic(user.FotoPerfilRuta),
            UserConfigDto.ParseOrDefault(user.ConfiguracionJson));

    private static bool IsActiveUser(Usuario user) =>
        string.Equals(user.Estado, "Activo", StringComparison.OrdinalIgnoreCase);

    [HttpGet("me")]
    [ProducesResponseType(typeof(UsuarioResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<UsuarioResponse>> GetMe(CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        var item = await db.Usuarios.AsNoTracking().FirstOrDefaultAsync(u => u.IdUsuario == me, ct);
        if (item is null) return this.NotFoundProblem("Usuario no encontrado.");
        if (!IsActiveUser(item)) return this.ForbiddenProblem("La cuenta no se encuentra activa.");
        return Ok(ToResponse(item));
    }

    [HttpPut("me")]
    [ProducesResponseType(typeof(UsuarioResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<UsuarioResponse>> UpdateMe(UpdateProfileRequest input, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        var item = await db.Usuarios.FindAsync([me], ct);
        if (item is null) return this.NotFoundProblem("Usuario no encontrado.");
        if (!IsActiveUser(item)) return this.ForbiddenProblem("La cuenta no se encuentra activa.");

        var nombre = input.Nombre.Trim();
        var correo = input.Correo.Trim().ToLowerInvariant();
        if (nombre.Length < 2)
            return this.ValidationError("El nombre completo debe tener al menos 2 caracteres.", "nombre");

        var duplicateEmail = await db.Usuarios.AsNoTracking()
            .AnyAsync(u => u.IdUsuario != me && u.Correo.ToLower() == correo, ct);
        if (duplicateEmail)
            return this.ConflictProblem("Ya existe un usuario con ese correo electrónico.");

        item.Nombre = nombre;
        item.Correo = correo;
        item.VersionRegistro += 1;
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            return this.ConflictProblem("Ya existe un usuario con ese correo electrónico.");
        }

        return Ok(ToResponse(item));
    }

    [HttpPut("me/contrasena")]
    [ProducesResponseType(typeof(OperationMessageResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<OperationMessageResponse>> ChangeMyPassword(ChangePasswordRequest input, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        var item = await db.Usuarios.FindAsync([me], ct);
        if (item is null) return this.NotFoundProblem("Usuario no encontrado.");
        if (!IsActiveUser(item)) return this.ForbiddenProblem("La cuenta no se encuentra activa.");

        if (string.IsNullOrWhiteSpace(input.ContrasenaActual) ||
            Hasher.VerifyHashedPassword(item, item.Contrasena, input.ContrasenaActual) == PasswordVerificationResult.Failed)
        {
            return this.ValidationError("La contraseña actual no es correcta.", "contrasenaActual");
        }

        if (string.IsNullOrWhiteSpace(input.NuevaContrasena) || input.NuevaContrasena.Length < 8)
            return this.ValidationError("La nueva contraseña debe tener al menos 8 caracteres.", "nuevaContrasena");

        if (string.Equals(input.ContrasenaActual, input.NuevaContrasena, StringComparison.Ordinal))
            return this.ValidationError("La nueva contraseña debe ser distinta a la contraseña actual.", "nuevaContrasena");

        item.Contrasena = Hasher.HashPassword(item, input.NuevaContrasena);
        item.VersionRegistro += 1;
        await db.SaveChangesAsync(ct);

        // Revocar todas las demás sesiones activas del usuario al cambiar su contraseña
        if (sessionService is not null)
        {
            var currentSessionId = DeviceSessionService.GetSessionId(User);
            await sessionService.RevokeAllUserSessionsAsync(
                me,
                exceptSessionId: currentSessionId,
                reason: "Cambio de contraseña realizado por el usuario; otras sesiones invalidadas.",
                eventType: "PASSWORD_CHANGED_SESSIONS_REVOKED",
                ipOrigen: HttpContext?.Connection.RemoteIpAddress?.ToString(),
                ct: ct);
        }

        return Ok(new OperationMessageResponse("Contraseña actualizada correctamente."));
    }

    [HttpPut("me/configuracion")]
    [ProducesResponseType(typeof(UsuarioResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<UsuarioResponse>> UpdateMyConfig(UserConfigDto input, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        var item = await db.Usuarios.FindAsync([me], ct);
        if (item is null) return this.NotFoundProblem("Usuario no encontrado.");
        if (!IsActiveUser(item)) return this.ForbiddenProblem("La cuenta no se encuentra activa.");

        var (isValid, error, normalized) = UserConfigDto.ValidateAndNormalize(input);
        if (!isValid)
            return this.ValidationError(error ?? "La configuración de usuario no es válida.");

        if (normalized.RanchoPredeterminadoId is { } preferredRanchId)
        {
            var hasAccess = await access.CanAccessAsync(me, preferredRanchId, ct);
            if (!hasAccess)
                return this.ForbiddenProblem("No tienes acceso al rancho seleccionado como predeterminado.");
        }

        item.ConfiguracionJson = normalized.ToJson();
        item.VersionRegistro += 1;
        await db.SaveChangesAsync(ct);

        return Ok(ToResponse(item));
    }

    [HttpPost("me/foto")]
    [RequestSizeLimit(ProfilePhotoStorageService.MaxPhotoBytes + 1024 * 64)]
    [ProducesResponseType(typeof(UsuarioResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<UsuarioResponse>> UploadMyPhoto(IFormFile? archivo, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        var item = await db.Usuarios.FindAsync([me], ct);
        if (item is null) return this.NotFoundProblem("Usuario no encontrado.");
        if (!IsActiveUser(item)) return this.ForbiddenProblem("La cuenta no se encuentra activa.");

        var (ok, relativePath, error) = await Storage.SaveUserProfilePhotoAsync(me, archivo, ct);
        if (!ok || string.IsNullOrWhiteSpace(relativePath))
            return this.ValidationError(error ?? "No se pudo guardar la foto de perfil.", "archivo");

        var previousPath = item.FotoPerfilRuta;
        // Solo se guarda la dirección relativa del archivo en la base de datos.
        item.FotoPerfilRuta = relativePath;
        item.VersionRegistro += 1;
        await db.SaveChangesAsync(ct);

        if (!string.IsNullOrWhiteSpace(previousPath) &&
            !string.Equals(previousPath, relativePath, StringComparison.OrdinalIgnoreCase))
        {
            Storage.DeleteIfExists(previousPath);
        }

        return Ok(ToResponse(item));
    }

    [HttpDelete("me/foto")]
    [ProducesResponseType(typeof(UsuarioResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<UsuarioResponse>> DeleteMyPhoto(CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        var item = await db.Usuarios.FindAsync([me], ct);
        if (item is null) return this.NotFoundProblem("Usuario no encontrado.");
        if (!IsActiveUser(item)) return this.ForbiddenProblem("La cuenta no se encuentra activa.");

        var previousPath = item.FotoPerfilRuta;
        item.FotoPerfilRuta = null;
        item.VersionRegistro += 1;
        await db.SaveChangesAsync(ct);

        if (!string.IsNullOrWhiteSpace(previousPath))
            Storage.DeleteIfExists(previousPath);

        return Ok(ToResponse(item));
    }

    [HttpGet]
    [ProducesResponseType(typeof(List<UsuarioResponse>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<List<UsuarioResponse>>> GetAll(CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        var adminRanchIds = access.AdminRanchIds(me);
        var visibleUserIds = db.UsuarioRanchos.AsNoTracking()
            .Where(ur => ur.FechaBaja == null && adminRanchIds.Contains(ur.IdRancho))
            .Select(ur => ur.IdUsuario);
        var users = await db.Usuarios.AsNoTracking()
            .Where(u => u.IdUsuario == me || visibleUserIds.Contains(u.IdUsuario))
            .OrderBy(u => u.Nombre)
            .ToListAsync(ct);
        return users.Select(ToResponse).ToList();
    }

    [HttpGet("{id:guid}")]
    [ProducesResponseType(typeof(UsuarioResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<UsuarioResponse>> Get(Guid id, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        var item = await db.Usuarios.AsNoTracking().FirstOrDefaultAsync(u => u.IdUsuario == id, ct);
        if (item is null) return this.NotFoundProblem("Usuario no encontrado.");
        if (!await access.CanViewUserAsync(me, id, ct))
            return this.ForbiddenProblem("No tienes permisos para consultar este usuario.");
        return Ok(ToResponse(item));
    }

    [HttpPost]
    [ProducesResponseType(typeof(UsuarioResponse), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(UsuarioResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<UsuarioResponse>> Create(UsuarioRequest input, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        if (!await access.IsAdminOfAnyAsync(me, ct))
            return this.ForbiddenProblem("Solo un administrador de rancho puede crear usuarios.");

        var id = input.IdUsuario is { } clientId && clientId != Guid.Empty
            ? clientId
            : Guid.NewGuid();

        var existing = await db.Usuarios.AsNoTracking().FirstOrDefaultAsync(u => u.IdUsuario == id, ct);
        if (existing is not null)
        {
            return await access.CanViewUserAsync(me, id, ct)
                ? Ok(ToResponse(existing))
                : this.ConflictProblem("El identificador de usuario ya está en uso.");
        }

        if (string.IsNullOrWhiteSpace(input.Contrasena) || input.Contrasena.Length < 8)
            return this.ValidationError("La contraseña debe tener al menos 8 caracteres.", "contrasena");

        var item = new Usuario
        {
            IdUsuario = id,
            Nombre = input.Nombre.Trim(),
            Correo = input.Correo.Trim().ToLowerInvariant(),
            Estado = input.Estado.Trim(),
            ConfiguracionJson = UserConfigDto.Default.ToJson(),
            CreadoEn = DateTime.UtcNow
        };
        item.Contrasena = Hasher.HashPassword(item, input.Contrasena);

        db.Usuarios.Add(item);
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            return this.ConflictProblem("Ya existe un usuario con ese correo.");
        }

        return CreatedAtAction(nameof(Get), new { id = item.IdUsuario }, ToResponse(item));
    }

    [HttpPut("{id:guid}")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<IActionResult> Update(Guid id, UsuarioRequest input, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        var item = await db.Usuarios.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("Usuario no encontrado.");

        var isSelf = me == id;
        var canManage = !isSelf && await access.CanManageUserAsync(me, id, ct);
        if (!isSelf && !canManage)
            return this.ForbiddenProblem("No tienes permisos para modificar este usuario.");

        if (isSelf && !IsActiveUser(item))
            return this.ForbiddenProblem("La cuenta no se encuentra activa.");

        if (isSelf && !string.Equals(item.Estado, input.Estado.Trim(), StringComparison.OrdinalIgnoreCase))
            return this.ForbiddenProblem("No puedes cambiar el estado de tu propia cuenta.");

        if (!string.IsNullOrWhiteSpace(input.Contrasena) && isSelf)
        {
            // Cambio de contraseña propio: exige la contraseña vigente.
            if (string.IsNullOrWhiteSpace(input.ContrasenaActual) ||
                Hasher.VerifyHashedPassword(item, item.Contrasena, input.ContrasenaActual) == PasswordVerificationResult.Failed)
                return this.ValidationError("La contraseña actual no es correcta.", "contrasenaActual");
        }

        var wasActive = IsActiveUser(item);
        var passwordChanged = !string.IsNullOrWhiteSpace(input.Contrasena);
        item.Nombre = input.Nombre.Trim();
        item.Correo = input.Correo.Trim().ToLowerInvariant();
        item.Estado = input.Estado.Trim();
        if (passwordChanged)
            item.Contrasena = Hasher.HashPassword(item, input.Contrasena!);
        item.VersionRegistro += 1;

        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            return this.ConflictProblem("Ya existe un usuario con ese correo.");
        }

        if (sessionService is not null)
        {
            var ip = HttpContext?.Connection.RemoteIpAddress?.ToString();
            if (wasActive && !IsActiveUser(item))
            {
                await sessionService.RevokeAllUserSessionsAsync(
                    item.IdUsuario,
                    exceptSessionId: null,
                    reason: "Cuenta de usuario desactivada; todas las sesiones fueron revocadas.",
                    eventType: "USER_DEACTIVATED_SESSIONS_REVOKED",
                    ipOrigen: ip,
                    ct: ct);
            }
            else if (passwordChanged)
            {
                var currentSessionId = isSelf ? DeviceSessionService.GetSessionId(User) : null;
                await sessionService.RevokeAllUserSessionsAsync(
                    item.IdUsuario,
                    exceptSessionId: currentSessionId,
                    reason: isSelf
                        ? "Contraseña actualizada; demás sesiones revocadas."
                        : "Contraseña restablecida por un administrador; todas las sesiones fueron revocadas.",
                    eventType: "PASSWORD_CHANGED_SESSIONS_REVOKED",
                    ipOrigen: ip,
                    ct: ct);
            }
        }

        return NoContent();
    }

    [HttpDelete("{id:guid}")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<IActionResult> Delete(Guid id, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } me) return this.UnauthorizedProblem();
        var item = await db.Usuarios.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("Usuario no encontrado.");
        if (me == id)
            return this.ForbiddenProblem("No puedes eliminar tu propia cuenta.");
        if (!await access.CanManageUserAsync(me, id, ct))
            return this.ForbiddenProblem("No tienes permisos para eliminar este usuario.");

        var oldPhoto = item.FotoPerfilRuta;
        db.Usuarios.Remove(item);
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            return this.ConflictProblem("No se puede eliminar un usuario con asignaciones o registros asociados.");
        }

        if (!string.IsNullOrWhiteSpace(oldPhoto))
            Storage.DeleteIfExists(oldPhoto);

        return NoContent();
    }
}
