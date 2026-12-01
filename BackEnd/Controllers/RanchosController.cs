using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Controllers;

[ApiController]
[Route("api/ranchos")]
[RanchScope(RanchResource.Rancho, AdminForUpdateDelete = true)]
public sealed class RanchosController(FarmDbContext db, FarmDomainValidationService validator) : ControllerBase
{
    [HttpGet]
    [ProducesResponseType(typeof(List<RanchoResponseDto>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    public async Task<ActionResult<List<RanchoResponseDto>>> GetAll(
        [FromServices] RanchAccessService access,
        [FromQuery] bool incluirEliminados = false,
        CancellationToken ct = default)
    {
        var query = db.Ranchos.AsNoTracking();
        if (!incluirEliminados)
            query = query.Where(r => r.EliminadoEn == null);

        var ranchIds = access.ActiveRanchIds(RanchAccessService.GetUserId(User) ?? Guid.Empty);
        var items = await query.Where(x => ranchIds.Contains(x.IdRancho)).ToListAsync(ct);
        return Ok(items.Select(ToResponseDto).ToList());
    }

    [HttpGet("{id:guid}")]
    [ProducesResponseType(typeof(RanchoResponseDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<RanchoResponseDto>> Get(Guid id, CancellationToken ct) =>
        await db.Ranchos.AsNoTracking().FirstOrDefaultAsync(r => r.IdRancho == id, ct) is { } item
            ? Ok(ToResponseDto(item))
            : this.NotFoundProblem("El rancho solicitado no existe.");

    [HttpPost]
    [ProducesResponseType(typeof(RanchoResponseDto), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(RanchoResponseDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<RanchoResponseDto>> Create(
        [FromServices] RanchAccessService access,
        RanchoCreateDto dto,
        CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } creatorId)
            return this.UnauthorizedProblem();
        if (!await access.IsActiveAccountAsync(creatorId, ct))
            return this.ForbiddenProblem("Solo una cuenta activa puede crear y administrar un rancho.");

        var id = dto.IdRancho ?? Guid.NewGuid();

        var existing = await db.Ranchos.AsNoTracking().FirstOrDefaultAsync(r => r.IdRancho == id, ct);
        if (existing is not null)
        {
            if (!await access.CanWriteResourceAsync(RanchAccessService.GetUserId(User), RanchResource.Rancho, id, ct))
                return this.IdentifierUnavailable();

            return existing.EliminadoEn is null && MatchesRancho(existing, dto)
                ? Ok(ToResponseDto(existing))
                : this.ConflictProblem("Ya existe un rancho con el identificador proporcionado y contenido diferente o eliminado.");
        }

        var item = new Rancho
        {
            IdRancho = id,
            Nombre = dto.Nombre.Trim(),
            UbicacionGeneral = dto.UbicacionGeneral.Trim(),
            Estado = dto.Estado.Trim(),
            IdAutor = creatorId,
            CreadoEn = DateTime.UtcNow,
            VersionRegistro = 1
        };

        db.Ranchos.Add(item);
        db.UsuarioRanchos.Add(new UsuarioRancho
        {
            IdUsuarioRancho = Guid.NewGuid(),
            IdUsuario = creatorId,
            IdRancho = item.IdRancho,
            Rol = "Admin",
            Estado = "Activo",
            FechaAlta = DateTime.UtcNow
        });

        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            var collision = await db.Ranchos.AsNoTracking().FirstOrDefaultAsync(r => r.IdRancho == id, ct);
            if (collision is not null)
            {
                if (await access.CanWriteAsync(creatorId, collision.IdRancho, ct))
                {
                    return collision.EliminadoEn is null && MatchesRancho(collision, dto)
                        ? Ok(ToResponseDto(collision))
                        : this.ConflictProblem("Ya existe un rancho con el identificador proporcionado y contenido diferente o eliminado.");
                }

                return this.IdentifierUnavailable();
            }

            return this.ConflictProblem("No se pudo crear el rancho.");
        }

        return CreatedAtAction(nameof(Get), new { id = item.IdRancho }, ToResponseDto(item));
    }

    [HttpPut("{id:guid}")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<IActionResult> Update(Guid id, RanchoUpdateDto dto, CancellationToken ct)
    {
        var item = await db.Ranchos.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("El rancho solicitado no existe.");

        if (item.EliminadoEn is not null)
            return this.ConflictProblem("No se puede actualizar un rancho eliminado.");

        if (dto.EliminadoEn.HasValue)
            return this.ValidationError("Para eliminar un rancho utiliza el endpoint DELETE.", nameof(dto.EliminadoEn));

        var (authorId, authorError) = await validator.ResolveAuthorAsync(User, dto.IdAutor ?? Guid.Empty, ct);
        if (authorError is not null) return this.ValidationError(authorError, nameof(dto.IdAutor));

        item.Nombre = dto.Nombre.Trim();
        item.UbicacionGeneral = dto.UbicacionGeneral.Trim();
        item.Estado = dto.Estado.Trim();
        item.IdAutor = authorId;
        item.VersionRegistro++;

        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            return this.ConflictProblem("No se pudo actualizar el rancho.");
        }

        return NoContent();
    }

    [HttpDelete("{id:guid}")]
    [RanchAdministrationContention]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status503ServiceUnavailable)]
    public async Task<IActionResult> Delete([FromServices] RanchAccessService access, Guid id, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } currentUserId)
            return this.UnauthorizedProblem();

        await using var transaction = await access.BeginRanchAdministrationAsync(id, currentUserId, currentUserId, ct);
        var item = await db.Ranchos.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("El rancho solicitado no existe.");
        if (!await access.IsAdminAsync(currentUserId, id, ct))
            return this.ForbiddenProblem("Solo un administrador activo puede cerrar el rancho.");

        var hasDependencies =
            await db.Lotes.AsNoTracking().AnyAsync(l => l.IdRancho == id && l.EliminadoEn == null, ct) ||
            await db.Potreros.AsNoTracking().AnyAsync(p => p.IdRancho == id && p.EliminadoEn == null, ct) ||
            await db.Animales.AsNoTracking().AnyAsync(a => a.IdRancho == id && a.EliminadoEn == null, ct) ||
            await db.UsuarioRanchos.AsNoTracking().AnyAsync(
                ur => ur.IdRancho == id && ur.FechaBaja == null && ur.IdUsuario != currentUserId,
                ct);

        if (hasDependencies)
            return this.ConflictProblem("No se puede eliminar un rancho que tiene lotes, animales u otros usuarios activos asociados.");

        var now = DateTime.UtcNow;
        item.EliminadoEn = now;
        item.Estado = "Inactivo";
        item.VersionRegistro++;
        await access.StageClosingMemberAsync(id, currentUserId, now, ct);

        try
        {
            await db.SaveChangesAsync(ct);
            if (transaction is not null) await transaction.CommitAsync(ct);
        }
        catch (DbUpdateConcurrencyException)
        {
            return this.ConflictProblem("Otro cambio modificó el rancho durante el cierre.");
        }

        return NoContent();
    }

    private static bool MatchesRancho(Rancho existing, RanchoCreateDto dto) =>
        ApiProblemResults.SameText(existing.Nombre, dto.Nombre) &&
        ApiProblemResults.SameText(existing.UbicacionGeneral, dto.UbicacionGeneral) &&
        ApiProblemResults.SameText(existing.Estado, dto.Estado);

    internal static RanchoResponseDto ToResponseDto(Rancho r) => new()
    {
        IdRancho = r.IdRancho,
        Nombre = r.Nombre,
        UbicacionGeneral = r.UbicacionGeneral,
        Estado = r.Estado,
        IdAutor = r.IdAutor,
        CreadoEn = r.CreadoEn,
        VersionRegistro = r.VersionRegistro,
        EliminadoEn = r.EliminadoEn
    };
}
