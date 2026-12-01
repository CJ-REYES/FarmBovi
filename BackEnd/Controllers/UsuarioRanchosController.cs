using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Http.Headers;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Net.Http.Headers;

namespace FarmBovi.Api.Controllers;

[ApiController]
[Route("api/usuario-ranchos")]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
[RanchScope(RanchResource.UsuarioRancho, AdminForCreate = true, AdminForUpdateDelete = true)]
[RanchAdministrationContention]
public sealed class UsuarioRanchosController(
    FarmDbContext db,
    IDeviceSessionService sessionService) : ControllerBase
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
        var item = await FindMembershipAsync(id, ct);
        if (item is null)
            return this.NotFoundProblem("La asignación usuario-rancho solicitada no existe.");

        var userId = RanchAccessService.GetUserId(User);
        if (userId is null)
            return this.UnauthorizedProblem();

        if (item.IdUsuario != userId.Value && !await access.IsAdminAsync(userId.Value, item.IdRancho, ct))
            return this.ResourceUnavailable();

        if (Response is not null) Response.GetTypedHeaders().ETag = MembershipTag(item);
        return Ok(ToResponseDto(item));
    }

    [HttpPost]
    [ProducesResponseType(typeof(UsuarioRanchoResponseDto), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(UsuarioRanchoResponseDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status503ServiceUnavailable)]
    public async Task<ActionResult<UsuarioRanchoResponseDto>> Create(
        [FromServices] RanchAccessService access,
        UsuarioRanchoCreateDto dto,
        CancellationToken ct)
    {
        var actorId = RanchAccessService.GetUserId(User);
        if (actorId is null)
            return this.UnauthorizedProblem();

        // Comprobar el alcance antes de tomar candados y volver a comprobarlo dentro de la transacción.
        if (!await access.IsAdminAsync(actorId.Value, dto.IdRancho, ct))
            return this.ForbiddenProblem("No tienes permisos de administrador sobre el rancho indicado.");

        await using var transaction = await access.BeginRanchAdministrationAsync(dto.IdRancho, actorId.Value, dto.IdUsuario, ct);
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

        var existingById = dto.IdUsuarioRancho is { } requestedId
            ? await db.UsuarioRanchos.FindAsync([requestedId], ct)
            : null;
        if (existingById is not null)
        {
            if (existingById.IdUsuario != actorId.Value && !await access.IsAdminAsync(actorId.Value, existingById.IdRancho, ct))
                return this.IdentifierUnavailable();

            if (existingById.IdUsuario != dto.IdUsuario || existingById.IdRancho != dto.IdRancho)
                return this.ConflictProblem("Ya existe una asignación con el identificador proporcionado y contenido diferente.");
        }

        var existingPair = existingById ?? await db.UsuarioRanchos
            .FirstOrDefaultAsync(ur => ur.IdUsuario == dto.IdUsuario && ur.IdRancho == dto.IdRancho, ct);
        if (existingPair is not null)
        {
            if (MatchesUsuarioRancho(existingPair, dto))
                return Ok(ToResponseDto(existingPair));

            return this.ConflictProblem("La membresía ya existe. Administra sus permisos o genera una invitación para restablecer el acceso.");
        }

        // Protección anti-BOLA cross-tenant: impedir vinculación unilateral de usuarios externos o inexistentes
        // con un error uniforme 403 que no revele si el UUID objetivo existe en el sistema.
        if (!await access.CanAssignUserToRanchAsync(actorId.Value, dto.IdUsuario, dto.IdRancho, ct))
        {
            return this.ForbiddenProblem(
                "No tienes autorización para vincular al usuario especificado en este rancho.");
        }

        var id = dto.IdUsuarioRancho ?? Guid.NewGuid();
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
            if (transaction is not null) await transaction.CommitAsync(ct);
        }
        catch (DbUpdateException ex) when (!RanchAdministrationContentionAttribute.IsLockContention(ex))
        {
            if (transaction is not null) await transaction.RollbackAsync(ct);
            var collision = await db.UsuarioRanchos.AsNoTracking().FirstOrDefaultAsync(ur => ur.IdUsuarioRancho == id, ct);
            if (collision is not null)
            {
                if (collision.IdUsuario == actorId.Value || await access.IsAdminAsync(actorId.Value, collision.IdRancho, ct))
                {
                    return MatchesUsuarioRancho(collision, dto)
                        ? Ok(ToResponseDto(collision))
                        : this.ConflictProblem("Ya existe una asignación con el identificador proporcionado y contenido diferente.");
                }

                return this.IdentifierUnavailable();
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
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status412PreconditionFailed)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status428PreconditionRequired)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status503ServiceUnavailable)]
    public async Task<IActionResult> Update(
        [FromServices] RanchAccessService access,
        Guid id,
        UsuarioRanchoUpdateDto dto,
        CancellationToken ct)
    {
        var actorId = RanchAccessService.GetUserId(User);
        if (actorId is null)
            return this.UnauthorizedProblem();

        var membership = await FindMembershipAsync(id, ct);
        if (membership is null) return this.NotFoundProblem("La asignación usuario-rancho solicitada no existe.");

        await using var transaction = await access.BeginRanchAdministrationAsync(membership.IdRancho, actorId.Value, membership.IdUsuario, ct);
        var item = await db.UsuarioRanchos.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("La asignación usuario-rancho solicitada no existe.");
        if (!await access.IsAdminAsync(actorId.Value, item.IdRancho, ct))
            return this.ForbiddenProblem("Solo un administrador del rancho puede modificar membresías.");

        if (CheckMembershipVersion(item) is { } versionError) return versionError;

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

        var wasActive = IsActiveMembership(item);
        var willBeActive = IsActiveMembership(canonicalStatus, dto.FechaBaja);
        if (!wasActive && willBeActive)
        {
            return this.ConflictProblem("Genera una invitación para que la persona acepte el restablecimiento del acceso.",
                "RANCH_INVITATION_REQUIRED");
        }

        var willRemainActiveAdmin = willBeActive && RanchAccessService.IsAdminRole(canonicalRole);

        // Protección del último administrador activo del rancho
        if (!willRemainActiveAdmin && await RemovesLastAdminAsync(access, item, ct))
        {
            return this.ConflictProblem(
                "No se puede degradar ni desactivar al último administrador activo del rancho.", "LAST_ACTIVE_RANCH_ADMIN");
        }

        var nextFechaAlta = ApiProblemResults.EnsureUtc(dto.FechaAlta ?? item.FechaAlta);
        var nextFechaBaja = ApiProblemResults.EnsureUtc(dto.FechaBaja ?? item.FechaBaja);
        if (wasActive && !willBeActive && nextFechaBaja is null)
        {
            var now = DateTime.UtcNow;
            nextFechaBaja = nextFechaAlta > now ? nextFechaAlta : now;
        }
        if (nextFechaBaja < nextFechaAlta)
            return this.ValidationError("La fecha de baja no puede ser anterior a la fecha de alta.", nameof(dto.FechaBaja));

        try
        {
            await ApplyMembershipChangeAsync(item, canonicalRole, canonicalStatus, nextFechaAlta, nextFechaBaja, ct);
            if (transaction is not null) await transaction.CommitAsync(ct);
        }
        catch (DbUpdateException ex) when (!RanchAdministrationContentionAttribute.IsLockContention(ex))
        {
            return this.ConflictProblem("No se pudo actualizar la membresía por un conflicto con un registro existente.");
        }

        return NoContent();
    }

    [HttpDelete("{id:guid}")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status412PreconditionFailed)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status428PreconditionRequired)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status503ServiceUnavailable)]
    public async Task<IActionResult> Delete(
        [FromServices] RanchAccessService access,
        Guid id,
        CancellationToken ct)
    {
        var actorId = RanchAccessService.GetUserId(User);
        if (actorId is null)
            return this.UnauthorizedProblem();

        var membership = await FindMembershipAsync(id, ct);
        if (membership is null) return this.NotFoundProblem("La asignación usuario-rancho solicitada no existe.");

        await using var transaction = await access.BeginRanchAdministrationAsync(membership.IdRancho, actorId.Value, membership.IdUsuario, ct);
        var item = await db.UsuarioRanchos.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("La asignación usuario-rancho solicitada no existe.");
        if (!await access.IsAdminAsync(actorId.Value, item.IdRancho, ct))
            return this.ForbiddenProblem("Solo un administrador del rancho puede revocar membresías.");

        if (CheckMembershipVersion(item) is { } versionError) return versionError;

        if (await RemovesLastAdminAsync(access, item, ct))
        {
            return this.ConflictProblem(
                "No se puede revocar ni eliminar al último administrador activo del rancho.", "LAST_ACTIVE_RANCH_ADMIN");
        }

        if (item.Estado == "Inactivo" && item.FechaBaja is not null)
            return NoContent();

        // Baja lógica con FechaBaja para preservar trazabilidad histórica del rancho y evitar re-vinculación anónima.
        var now = DateTime.UtcNow;
        item.Estado = "Inactivo";
        item.FechaBaja = item.FechaAlta > now ? item.FechaAlta : now;
        item.VersionRegistro += 1;
        try
        {
            await LogMembershipChangeAsync(item, "RANCH_PERMISSION_REVOKED", "Membresía revocada", ct);
            if (transaction is not null) await transaction.CommitAsync(ct);
        }
        catch (DbUpdateException ex) when (!RanchAdministrationContentionAttribute.IsLockContention(ex))
        {
            return this.ConflictProblem("No se pudo revocar la asignación usuario-rancho por una restricción de integridad.");
        }

        return NoContent();
    }

    private Task<UsuarioRancho?> FindMembershipAsync(Guid id, CancellationToken ct) =>
        db.UsuarioRanchos.AsNoTracking().FirstOrDefaultAsync(ur => ur.IdUsuarioRancho == id, ct);

    private static EntityTagHeaderValue MembershipTag(UsuarioRancho membership) =>
        new(FormattableString.Invariant($"\"{membership.VersionRegistro}\""));

    private ActionResult? CheckMembershipVersion(UsuarioRancho membership)
    {
        var header = Request?.Headers.IfMatch ?? default;
        if (header.Count == 0)
            return Problem(statusCode: StatusCodes.Status428PreconditionRequired, title: "Se requiere la versión de la membresía.",
                detail: "Consulta la membresía y envía su ETag en la cabecera If-Match.");
        if (!EntityTagHeaderValue.TryParseStrictList(header, out var tags) || tags.Count != 1 ||
            tags[0].IsWeak || tags[0].Equals(EntityTagHeaderValue.Any))
            return this.ValidationError("La cabecera If-Match debe contener una única etiqueta fuerte de la membresía.", "If-Match");

        if (tags[0].Compare(MembershipTag(membership), useStrongComparison: true))
            return null;

        return Problem(statusCode: StatusCodes.Status412PreconditionFailed, title: "La membresía cambió.",
            detail: "Vuelve a consultar la membresía antes de guardar cambios.");
    }

    private async Task ApplyMembershipChangeAsync(
        UsuarioRancho item, string role, string status, DateTime nextFechaAlta, DateTime? nextFechaBaja, CancellationToken ct)
    {
        if (item.Rol == role && item.Estado == status &&
            ApiProblemResults.SameUtcInstant(item.FechaAlta, nextFechaAlta) &&
            ApiProblemResults.SameUtcInstant(item.FechaBaja, nextFechaBaja))
        {
            return;
        }

        var wasActive = IsActiveMembership(item);
        var willBeActive = IsActiveMembership(status, nextFechaBaja);
        var roleChanged = !string.Equals(item.Rol, role, StringComparison.OrdinalIgnoreCase);
        item.Rol = role;
        item.Estado = status;
        item.FechaAlta = nextFechaAlta;
        item.FechaBaja = nextFechaBaja;
        item.VersionRegistro += 1;

        if (wasActive && !willBeActive)
            await LogMembershipChangeAsync(item, "RANCH_PERMISSION_REVOKED", "Membresía revocada", ct);
        else if (roleChanged)
            await LogMembershipChangeAsync(item, "RANCH_PERMISSION_CHANGED", "Permisos actualizados", ct);
        else
            await db.SaveChangesAsync(ct);
    }

    private static async Task<bool> RemovesLastAdminAsync(RanchAccessService access, UsuarioRancho item, CancellationToken ct) =>
        IsActiveMembership(item) && await access.IsAdminAsync(item.IdUsuario, item.IdRancho, ct) &&
        !await access.HasAnotherActiveAdminAsync(item.IdRancho, item.IdUsuarioRancho, ct);

    // El servicio guarda la bitácora y la membresía juntos. La autorización se recalcula por rancho en cada solicitud.
    private Task LogMembershipChangeAsync(UsuarioRancho item, string eventType, string detail, CancellationToken ct) =>
        sessionService.LogSecurityEventAsync(
            userId: item.IdUsuario,
            sessionId: null,
            deviceId: null,
            eventType: eventType,
            detail: $"{detail} en el rancho {item.IdRancho}.",
            ipOrigen: HttpContext.Connection.RemoteIpAddress?.ToString(),
            ct: ct);

    private static bool IsActiveMembership(UsuarioRancho ur) =>
        IsActiveMembership(ur.Estado, ur.FechaBaja);

    private static bool IsActiveMembership(string status, DateTime? fechaBaja) =>
        string.Equals(status, "Activo", StringComparison.OrdinalIgnoreCase) && fechaBaja is null;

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
        FechaBaja = ur.FechaBaja,
        VersionRegistro = ur.VersionRegistro
    };
}
