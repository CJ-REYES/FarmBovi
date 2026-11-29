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
        var id = dto.IdRancho ?? Guid.NewGuid();

        var existing = await db.Ranchos.AsNoTracking().FirstOrDefaultAsync(r => r.IdRancho == id, ct);
        if (existing is not null)
        {
            return existing.EliminadoEn is null && MatchesRancho(existing, dto)
                ? Ok(ToResponseDto(existing))
                : this.ConflictProblem("Ya existe un rancho con el identificador proporcionado y contenido diferente o eliminado.");
        }

        var (authorId, authorError) = await validator.ResolveAuthorAsync(User, dto.IdAutor ?? Guid.Empty, ct);
        if (authorError is not null) return this.ValidationError(authorError, nameof(dto.IdAutor));

        var item = new Rancho
        {
            IdRancho = id,
            Nombre = dto.Nombre.Trim(),
            UbicacionGeneral = dto.UbicacionGeneral.Trim(),
            Estado = dto.Estado.Trim(),
            IdAutor = authorId,
            CreadoEn = DateTime.UtcNow,
            VersionRegistro = 1
        };

        db.Ranchos.Add(item);
        if (RanchAccessService.GetUserId(User) is { } creatorId)
        {
            db.UsuarioRanchos.Add(new UsuarioRancho
            {
                IdUsuarioRancho = Guid.NewGuid(),
                IdUsuario = creatorId,
                IdRancho = item.IdRancho,
                Rol = "Admin",
                Estado = "Activo",
                FechaAlta = DateTime.UtcNow
            });
        }

        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            var collision = await db.Ranchos.AsNoTracking().FirstOrDefaultAsync(r => r.IdRancho == id, ct);
            if (collision is not null)
            {
                var userId = RanchAccessService.GetUserId(User);
                if (userId is { } uid && await access.CanAccessAsync(uid, collision.IdRancho, ct))
                {
                    return collision.EliminadoEn is null && MatchesRancho(collision, dto)
                        ? Ok(ToResponseDto(collision))
                        : this.ConflictProblem("Ya existe un rancho con el identificador proporcionado y contenido diferente o eliminado.");
                }

                return this.ConflictProblem("Conflicto con un recurso existente.");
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
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<IActionResult> Delete(Guid id, CancellationToken ct)
    {
        var item = await db.Ranchos.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("El rancho solicitado no existe.");

        var currentUserId = RanchAccessService.GetUserId(User);
        var hasDependencies =
            await db.Lotes.AsNoTracking().AnyAsync(l => l.IdRancho == id && l.EliminadoEn == null, ct) ||
            await db.Animales.AsNoTracking().AnyAsync(a => a.IdRancho == id && a.EliminadoEn == null, ct) ||
            await db.UsuarioRanchos.AsNoTracking().AnyAsync(
                ur => ur.IdRancho == id && ur.FechaBaja == null && (!currentUserId.HasValue || ur.IdUsuario != currentUserId.Value),
                ct);

        if (hasDependencies)
            return this.ConflictProblem("No se puede eliminar un rancho que tiene lotes, animales u otros usuarios activos asociados.");

        if (item.EliminadoEn is null)
        {
            var now = DateTime.UtcNow;
            item.EliminadoEn = now;
            item.Estado = "Inactivo";
            item.VersionRegistro++;

            if (currentUserId.HasValue)
            {
                var ownMemberships = await db.UsuarioRanchos
                    .Where(ur => ur.IdRancho == id && ur.IdUsuario == currentUserId.Value && ur.FechaBaja == null)
                    .ToListAsync(ct);
                foreach (var membership in ownMemberships)
                {
                    membership.FechaBaja = now;
                    membership.Estado = "Inactivo";
                    membership.VersionRegistro++;
                }
            }

            await db.SaveChangesAsync(ct);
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
