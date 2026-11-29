using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Controllers;

[ApiController]
[Route("api/usuario-ranchos")]
[RanchScope(RanchResource.UsuarioRancho, AdminForCreate = true, AdminForUpdateDelete = true)]
public sealed class UsuarioRanchosController(
    FarmDbContext db,
    IDeviceSessionService? sessionService = null) : ControllerBase
{
    [HttpGet]
    [ProducesResponseType(typeof(List<UsuarioRanchoResponseDto>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    public async Task<ActionResult<List<UsuarioRanchoResponseDto>>> GetAll(
        [FromServices] RanchAccessService access,
        CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User) ?? Guid.Empty;
        var adminRanchIds = access.AdminRanchIds(userId);
        var items = await db.UsuarioRanchos.AsNoTracking()
            .Where(ur => ur.IdUsuario == userId || adminRanchIds.Contains(ur.IdRancho))
            .ToListAsync(ct);

        return Ok(items.Select(ToResponseDto).ToList());
    }

    [HttpGet("{id:guid}")]
    [ProducesResponseType(typeof(UsuarioRanchoResponseDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<UsuarioRanchoResponseDto>> Get(
        [FromServices] RanchAccessService access,
        Guid id,
        CancellationToken ct)
    {
        var item = await db.UsuarioRanchos.AsNoTracking().FirstOrDefaultAsync(ur => ur.IdUsuarioRancho == id, ct);
        if (item is null)
            return this.NotFoundProblem("La asignación usuario-rancho solicitada no existe.");

        var userId = RanchAccessService.GetUserId(User);
        if (userId is null)
            return this.UnauthorizedProblem();

        if (item.IdUsuario != userId.Value && !await access.IsAdminAsync(userId.Value, item.IdRancho, ct))
            return this.ForbiddenProblem("Solo un administrador del rancho puede consultar membresías de otros usuarios.");

        return Ok(ToResponseDto(item));
    }

    [HttpPost]
    [ProducesResponseType(typeof(UsuarioRanchoResponseDto), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(UsuarioRanchoResponseDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<UsuarioRanchoResponseDto>> Create(
        [FromServices] RanchAccessService access,
        UsuarioRanchoCreateDto dto,
        CancellationToken ct)
    {
        var actorId = RanchAccessService.GetUserId(User);
        if (actorId is null)
            return this.UnauthorizedProblem();

        // Verificar privilegios de administrador en el rancho destino ANTES de validar existencia de entidades
        // para impedir enumeración de ranchos o usuarios ajenos mediante diferencias 400 vs 403.
        if (!await access.IsAdminAsync(actorId.Value, dto.IdRancho, ct))
            return this.ForbiddenProblem("No tienes permisos de administrador sobre el rancho indicado.");

        if (!RanchAccessService.IsValidRole(dto.Rol))
        {
            return this.ValidationError(
                "El rol especificado no pertenece al catálogo permitido (Admin, Administrador, Propietario, Operador, Veterinario, Vaquero, Encargado, Consulta, Lectura, Visualizador o Auditor).",
                nameof(dto.Rol));
        }

        if (!IsValidMembershipStatus(dto.Estado))
        {
            return this.ValidationError(
                "El estado de la membresía debe ser 'Activo' o 'Inactivo'.",
                nameof(dto.Estado));
        }

        var canonicalRole = RanchAccessService.NormalizeRole(dto.Rol);
        var canonicalStatus = NormalizeMembershipStatus(dto.Estado);

        var id = dto.IdUsuarioRancho ?? Guid.NewGuid();

        var existingById = await db.UsuarioRanchos.AsNoTracking().FirstOrDefaultAsync(ur => ur.IdUsuarioRancho == id, ct);
        if (existingById is not null)
        {
            if (existingById.IdUsuario != actorId.Value && !await access.IsAdminAsync(actorId.Value, existingById.IdRancho, ct))
                return this.ForbiddenProblem("No tienes permisos sobre el recurso solicitado.");

            return MatchesUsuarioRancho(existingById, dto)
                ? Ok(ToResponseDto(existingById))
                : this.ConflictProblem("Ya existe una asignación con el identificador proporcionado y contenido diferente.");
        }

        // Protección anti-BOLA cross-tenant: impedir vinculación unilateral de usuarios externos o inexistentes
        // con un error uniforme 403 que no revele si el UUID objetivo existe en el sistema.
        if (!await access.CanAssignUserToRanchAsync(actorId.Value, dto.IdUsuario, dto.IdRancho, ct))
        {
            return this.ForbiddenProblem(
                "No tienes autorización para vincular el usuario especificado al rancho. La incorporación de usuarios externos requiere aceptación explícita por invitación.");
        }

        // Comprobar si ya existe una membresía para (IdUsuario, IdRancho) para impedir duplicados o manipulación de rol.
        var existingPair = await db.UsuarioRanchos
            .FirstOrDefaultAsync(ur => ur.IdUsuario == dto.IdUsuario && ur.IdRancho == dto.IdRancho, ct);
        if (existingPair is not null)
        {
            var isExistingActive = IsActiveMembership(existingPair);
            if (isExistingActive)
            {
                return this.ConflictProblem("El usuario ya cuenta con una membresía activa en este rancho.");
            }

            // Reincorporación explícita de un ex-miembro inactivo del propio rancho (conservando historial único por par).
            var now = DateTime.UtcNow;
            existingPair.Rol = canonicalRole;
            existingPair.Estado = canonicalStatus;
            existingPair.FechaAlta = ApiProblemResults.EnsureUtc(dto.FechaAlta ?? now);
            existingPair.FechaBaja = string.Equals(canonicalStatus, "Activo", StringComparison.OrdinalIgnoreCase)
                ? ApiProblemResults.EnsureUtc(dto.FechaBaja)
                : ApiProblemResults.EnsureUtc(dto.FechaBaja ?? now);
            existingPair.VersionRegistro += 1;

            await db.SaveChangesAsync(ct);
            return CreatedAtAction(nameof(Get), new { id = existingPair.IdUsuarioRancho }, ToResponseDto(existingPair));
        }

        var item = new UsuarioRancho
        {
            IdUsuarioRancho = id,
            IdUsuario = dto.IdUsuario,
            IdRancho = dto.IdRancho,
            Rol = canonicalRole,
            Estado = canonicalStatus,
            FechaAlta = ApiProblemResults.EnsureUtc(dto.FechaAlta ?? DateTime.UtcNow),
            FechaBaja = ApiProblemResults.EnsureUtc(dto.FechaBaja)
        };

        db.UsuarioRanchos.Add(item);
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            var collision = await db.UsuarioRanchos.AsNoTracking().FirstOrDefaultAsync(ur => ur.IdUsuarioRancho == id, ct);
            if (collision is not null)
            {
                if (collision.IdUsuario == actorId.Value || await access.IsAdminAsync(actorId.Value, collision.IdRancho, ct))
                {
                    return MatchesUsuarioRancho(collision, dto)
                        ? Ok(ToResponseDto(collision))
                        : this.ConflictProblem("Ya existe una asignación con el identificador proporcionado y contenido diferente.");
                }

                return this.ForbiddenProblem("No tienes permisos sobre el recurso solicitado.");
            }

            return this.ConflictProblem("No se pudo registrar la membresía por un conflicto con un registro existente.");
        }

        return CreatedAtAction(nameof(Get), new { id = item.IdUsuarioRancho }, ToResponseDto(item));
    }

    [HttpPut("{id:guid}")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<IActionResult> Update(
        [FromServices] RanchAccessService access,
        Guid id,
        UsuarioRanchoUpdateDto dto,
        CancellationToken ct)
    {
        var actorId = RanchAccessService.GetUserId(User);
        if (actorId is null)
            return this.UnauthorizedProblem();

        var item = await db.UsuarioRanchos.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("La asignación usuario-rancho solicitada no existe.");

        if (!await access.IsAdminAsync(actorId.Value, item.IdRancho, ct))
            return this.ForbiddenProblem("Solo un administrador del rancho puede modificar membresías.");

        if (dto.IdUsuario != item.IdUsuario)
            return this.ValidationError("No se permite cambiar el usuario de una asignación usuario-rancho.", nameof(dto.IdUsuario));

        if (dto.IdRancho != item.IdRancho)
            return this.ValidationError("No se permite cambiar el rancho de una asignación usuario-rancho.", nameof(dto.IdRancho));

        if (!RanchAccessService.IsValidRole(dto.Rol))
        {
            return this.ValidationError(
                "El rol especificado no pertenece al catálogo permitido (Admin, Administrador, Propietario, Operador, Veterinario, Vaquero, Encargado, Consulta, Lectura, Visualizador o Auditor).",
                nameof(dto.Rol));
        }

        if (!IsValidMembershipStatus(dto.Estado))
        {
            return this.ValidationError(
                "El estado de la membresía debe ser 'Activo' o 'Inactivo'.",
                nameof(dto.Estado));
        }

        var canonicalRole = RanchAccessService.NormalizeRole(dto.Rol);
        var canonicalStatus = NormalizeMembershipStatus(dto.Estado);

        var previousRole = item.Rol;
        var wasActive = IsActiveMembership(item);
        var wasActiveAdmin = wasActive && RanchAccessService.IsAdminRole(previousRole);
        var willBeActive = string.Equals(canonicalStatus, "Activo", StringComparison.OrdinalIgnoreCase) &&
                           dto.FechaBaja is null;
        var willRemainActiveAdmin = willBeActive && RanchAccessService.IsAdminRole(canonicalRole);

        // Protección del último administrador activo del rancho
        if (wasActiveAdmin && !willRemainActiveAdmin &&
            !await access.HasAnotherActiveAdminAsync(item.IdRancho, item.IdUsuarioRancho, ct))
        {
            return this.ConflictProblem(
                "No se puede degradar ni desactivar al último administrador activo del rancho.");
        }

        item.Rol = canonicalRole;
        item.Estado = canonicalStatus;
        if (dto.FechaAlta.HasValue) item.FechaAlta = ApiProblemResults.EnsureUtc(dto.FechaAlta.Value);
        item.FechaBaja = ApiProblemResults.EnsureUtc(dto.FechaBaja);
        item.VersionRegistro += 1;

        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            return this.ConflictProblem("No se pudo actualizar la membresía por un conflicto con un registro existente.");
        }

        var isNowActive = IsActiveMembership(item);
        var roleChanged = !string.Equals(previousRole, item.Rol, StringComparison.OrdinalIgnoreCase);

        if (sessionService is not null && ((wasActive && !isNowActive) || roleChanged))
        {
            var exceptSession = actorId.Value == item.IdUsuario
                ? DeviceSessionService.GetSessionId(User)
                : null;
            await sessionService.RevokeAllUserSessionsAsync(
                item.IdUsuario,
                exceptSessionId: exceptSession,
                reason: !isNowActive
                    ? $"Permisos revocados sobre el rancho {item.IdRancho}; se exige reautenticación."
                    : $"Rol actualizado en el rancho {item.IdRancho}; se exige revalidación de sesión.",
                eventType: "RANCH_PERMISSION_REVOKED",
                ipOrigen: HttpContext?.Connection.RemoteIpAddress?.ToString(),
                ct: ct);
        }

        return NoContent();
    }

    [HttpDelete("{id:guid}")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<IActionResult> Delete(
        [FromServices] RanchAccessService access,
        Guid id,
        CancellationToken ct)
    {
        var actorId = RanchAccessService.GetUserId(User);
        if (actorId is null)
            return this.UnauthorizedProblem();

        var item = await db.UsuarioRanchos.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("La asignación usuario-rancho solicitada no existe.");

        if (!await access.IsAdminAsync(actorId.Value, item.IdRancho, ct))
            return this.ForbiddenProblem("Solo un administrador del rancho puede revocar membresías.");

        var isActiveAdmin = IsActiveMembership(item) && RanchAccessService.IsAdminRole(item.Rol);
        if (isActiveAdmin && !await access.HasAnotherActiveAdminAsync(item.IdRancho, item.IdUsuarioRancho, ct))
        {
            return this.ConflictProblem(
                "No se puede revocar ni eliminar al último administrador activo del rancho.");
        }

        var affectedUserId = item.IdUsuario;
        var affectedRanchId = item.IdRancho;

        // Baja lógica con FechaBaja para preservar trazabilidad histórica del rancho y evitar re-vinculación anónima.
        var now = DateTime.UtcNow;
        item.Estado = "Inactivo";
        item.FechaBaja = item.FechaAlta > now ? item.FechaAlta : now;
        item.VersionRegistro += 1;
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            return this.ConflictProblem("No se pudo revocar la asignación usuario-rancho por una restricción de integridad.");
        }

        if (sessionService is not null)
        {
            var exceptSession = actorId.Value == affectedUserId
                ? DeviceSessionService.GetSessionId(User)
                : null;
            await sessionService.RevokeAllUserSessionsAsync(
                affectedUserId,
                exceptSessionId: exceptSession,
                reason: $"Membresía revocada del rancho {affectedRanchId}; sesiones invalidadas.",
                eventType: "RANCH_PERMISSION_REVOKED",
                ipOrigen: HttpContext?.Connection.RemoteIpAddress?.ToString(),
                ct: ct);
        }

        return NoContent();
    }

    private static bool IsActiveMembership(UsuarioRancho ur) =>
        string.Equals(ur.Estado, "Activo", StringComparison.OrdinalIgnoreCase) && ur.FechaBaja is null;

    private static bool IsValidMembershipStatus(string? status) =>
        !string.IsNullOrWhiteSpace(status) &&
        (string.Equals(status.Trim(), "Activo", StringComparison.OrdinalIgnoreCase) ||
         string.Equals(status.Trim(), "Inactivo", StringComparison.OrdinalIgnoreCase));

    private static string NormalizeMembershipStatus(string status) =>
        string.Equals(status.Trim(), "Activo", StringComparison.OrdinalIgnoreCase) ? "Activo" : "Inactivo";

    private static bool MatchesUsuarioRancho(UsuarioRancho existing, UsuarioRanchoCreateDto dto) =>
        existing.IdUsuario == dto.IdUsuario &&
        existing.IdRancho == dto.IdRancho &&
        ApiProblemResults.SameText(existing.Rol, dto.Rol) &&
        ApiProblemResults.SameText(existing.Estado, dto.Estado) &&
        ApiProblemResults.SameUtcInstant(existing.FechaAlta, dto.FechaAlta ?? existing.FechaAlta) &&
        ApiProblemResults.SameUtcInstant(existing.FechaBaja, dto.FechaBaja);

    internal static UsuarioRanchoResponseDto ToResponseDto(UsuarioRancho ur) => new()
    {
        IdUsuarioRancho = ur.IdUsuarioRancho,
        IdUsuario = ur.IdUsuario,
        IdRancho = ur.IdRancho,
        Rol = ur.Rol,
        Estado = ur.Estado,
        FechaAlta = ur.FechaAlta,
        FechaBaja = ur.FechaBaja
    };
}
