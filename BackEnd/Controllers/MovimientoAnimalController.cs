using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Controllers;

[Authorize]
[ApiController]
[Route("api/movimientos-animales")]
[RanchScope(RanchResource.MovimientoAnimal)]
public sealed class MovimientoAnimalController(
    FarmDbContext db,
    FarmDomainValidationService validator,
    RanchAccessService access) : ControllerBase
{
    private ActionResult ToActionResult(IActionResult result) => result switch
    {
        ObjectResult objectResult => StatusCode(objectResult.StatusCode ?? StatusCodes.Status400BadRequest, objectResult.Value),
        StatusCodeResult statusCodeResult => StatusCode(statusCodeResult.StatusCode),
        _ => BadRequest(result)
    };

    private async Task<(Guid? RanchId, IActionResult? Error)> ResolveAnimalRanchAsync(
        int userId,
        Guid idAnimal,
        CancellationToken ct)
    {
        if (idAnimal == Guid.Empty)
            return (null, this.ValidationError("El campo idAnimal es obligatorio.", nameof(idAnimal)));

        var idRancho = await db.Animales.AsNoTracking()
            .Where(a => a.IdAnimal == idAnimal)
            .Select(a => (Guid?)a.IdRancho)
            .FirstOrDefaultAsync(ct);

        if (!idRancho.HasValue || idRancho.Value == Guid.Empty)
            return (null, this.ValidationError("El animal indicado no existe.", nameof(idAnimal)));

        if (!await access.CanAccessAsync(userId, idRancho.Value, ct))
            return (null, Forbid());

        return (idRancho.Value, null);
    }

    [HttpGet]
    [ProducesResponseType(typeof(List<MovimientoAnimalResponseDto>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    public async Task<ActionResult<List<MovimientoAnimalResponseDto>>> GetAll(
        [FromQuery] Guid? idRancho = null,
        [FromQuery] bool incluirEliminados = false,
        CancellationToken ct = default)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return Unauthorized();

        var ranchosAutorizadosIds = await access.ActiveRanchIds(userId.Value).Distinct().ToListAsync(ct);

        var query = db.MovimientosAnimales.AsNoTracking()
            .Where(m => db.Animales.Any(a => a.IdAnimal == m.IdAnimal && ranchosAutorizadosIds.Contains(a.IdRancho)));

        if (!incluirEliminados)
            query = query.Where(m => m.EliminadoEn == null);

        if (idRancho.HasValue && idRancho.Value != Guid.Empty)
        {
            if (!ranchosAutorizadosIds.Contains(idRancho.Value))
                return Forbid();

            query = query.Where(m => db.Animales.Any(a => a.IdAnimal == m.IdAnimal && a.IdRancho == idRancho.Value));
        }

        var items = await query.OrderBy(m => m.Fecha).ToListAsync(ct);
        return Ok(items.Select(ToResponseDto).ToList());
    }

    [HttpGet("{id:guid}")]
    [ProducesResponseType(typeof(MovimientoAnimalResponseDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<MovimientoAnimalResponseDto>> Get(Guid id, CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return Unauthorized();

        var item = await db.MovimientosAnimales.AsNoTracking().FirstOrDefaultAsync(m => m.IdMovimiento == id, ct);
        if (item is null) return this.NotFoundProblem("El movimiento de animal solicitado no existe.");

        var (_, error) = await ResolveAnimalRanchAsync(userId.Value, item.IdAnimal, ct);
        if (error is not null) return ToActionResult(error);

        return Ok(ToResponseDto(item));
    }

    [HttpPost]
    [ProducesResponseType(typeof(MovimientoAnimalResponseDto), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(MovimientoAnimalResponseDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<MovimientoAnimalResponseDto>> Create(
        MovimientoAnimalCreateDto dto,
        CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return Unauthorized();

        var (_, ranchError) = await ResolveAnimalRanchAsync(userId.Value, dto.IdAnimal, ct);
        if (ranchError is not null) return ToActionResult(ranchError);

        var id = dto.IdMovimiento is { } clientId && clientId != Guid.Empty
            ? clientId
            : Guid.NewGuid();

        var (authorId, authorError) = await validator.ResolveAuthorAsync(User, dto.IdAutor > 0 ? dto.IdAutor : userId.Value, ct);
        if (authorError is not null) return this.ValidationError(authorError, nameof(dto.IdAutor));

        var item = new MovimientoAnimal
        {
            IdMovimiento = id,
            IdAnimal = dto.IdAnimal,
            IdLoteOrigen = dto.IdLoteOrigen,
            IdLoteDestino = dto.IdLoteDestino,
            Tipo = dto.Tipo.Trim(),
            Fecha = ApiProblemResults.EnsureUtcDate(dto.Fecha),
            OrigenExterno = dto.OrigenExterno?.Trim(),
            DestinoExterno = dto.DestinoExterno?.Trim(),
            Motivo = dto.Motivo?.Trim(),
            IdAutor = authorId,
            CreadoEn = DateTime.UtcNow,
            VersionRegistro = 1
        };

        var (_, validationError) = await validator.ValidateAndPrepareMovimientoAsync(item, ct);
        if (validationError is not null)
            return this.ValidationError(validationError);

        await using var tx = db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(ct)
            : null;

        db.MovimientosAnimales.Add(item);

        try
        {
            await db.SaveChangesAsync(ct);
            if (tx is not null) await tx.CommitAsync(ct);
        }
        catch (DbUpdateException)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return this.ConflictProblem("No se pudo guardar el movimiento por conflicto de identificador o referencias.");
        }

        return CreatedAtAction(nameof(Get), new { id = item.IdMovimiento }, ToResponseDto(item));
    }

    [HttpPost("traslado-rancho/animal")]
    [ProducesResponseType(typeof(TrasladoRanchoResultDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<TrasladoRanchoResultDto>> TrasladarAnimalEntreRanchos(
        TrasladoAnimalRanchoDto dto,
        CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return Unauthorized();

        var animal = await db.Animales.FirstOrDefaultAsync(
            a => a.IdAnimal == dto.IdAnimal && a.EliminadoEn == null,
            ct);
        if (animal is null) return this.NotFoundProblem("El animal solicitado no existe o está eliminado.");

        var origen = await db.Ranchos.AsNoTracking()
            .FirstOrDefaultAsync(r => r.IdRancho == animal.IdRancho && r.EliminadoEn == null, ct);
        if (origen is null) return this.NotFoundProblem("El rancho de origen no existe o está eliminado.");

        if (!await access.IsAdminAsync(userId.Value, origen.IdRancho, ct) ||
            !await access.IsAdminAsync(userId.Value, dto.IdRanchoDestino, ct))
            return Forbid();

        var destino = await db.Ranchos.AsNoTracking()
            .FirstOrDefaultAsync(r => r.IdRancho == dto.IdRanchoDestino && r.EliminadoEn == null, ct);
        if (destino is null) return this.NotFoundProblem("El rancho de destino no existe o está eliminado.");

        Lote? loteDestino = null;
        if (dto.IdLoteDestino is { } loteId)
        {
            loteDestino = await db.Lotes.AsNoTracking()
                .FirstOrDefaultAsync(l => l.IdLote == loteId && l.EliminadoEn == null, ct);
            if (loteDestino is null)
                return this.ValidationError("El lote de destino no existe o está eliminado.", nameof(dto.IdLoteDestino));
            if (loteDestino.IdRancho != destino.IdRancho)
                return this.ValidationError("El lote de destino debe pertenecer al rancho de destino.", nameof(dto.IdLoteDestino));
        }

        var duplicateArete = await db.Animales.AsNoTracking().AnyAsync(
            a => a.IdRancho == destino.IdRancho && a.EliminadoEn == null &&
                 a.IdAnimal != animal.IdAnimal && a.Arete.ToLower() == animal.Arete.ToLower(),
            ct);
        if (duplicateArete)
            return this.ConflictProblem($"Ya existe el arete '{animal.Arete}' en el rancho de destino.");

        var oldRanchId = animal.IdRancho;
        var oldLotId = animal.IdLote;
        var ahora = dto.Fecha.HasValue ? ApiProblemResults.EnsureUtc(dto.Fecha.Value) : DateTime.UtcNow;
        var movement = new MovimientoAnimal
        {
            IdMovimiento = Guid.NewGuid(),
            IdAnimal = animal.IdAnimal,
            IdLoteOrigen = oldLotId,
            IdLoteDestino = dto.IdLoteDestino,
            Tipo = "Traslado",
            Fecha = ahora,
            OrigenExterno = $"Rancho: {origen.Nombre}",
            DestinoExterno = $"Rancho: {destino.Nombre}",
            Motivo = dto.Motivo?.Trim(),
            IdAutor = userId.Value,
            CreadoEn = DateTime.UtcNow,
            VersionRegistro = 1
        };

        await using var tx = db.Database.IsRelational() ? await db.Database.BeginTransactionAsync(ct) : null;
        animal.IdRancho = destino.IdRancho;
        animal.IdLote = dto.IdLoteDestino;
        animal.VersionRegistro++;
        db.MovimientosAnimales.Add(movement);
        try
        {
            await db.SaveChangesAsync(ct);
            if (tx is not null) await tx.CommitAsync(ct);
        }
        catch (DbUpdateException)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return this.ConflictProblem("No se pudo trasladar el animal por un conflicto de datos.");
        }

        return Ok(new TrasladoRanchoResultDto(
            "Animal",
            oldRanchId,
            origen.Nombre,
            destino.IdRancho,
            destino.Nombre,
            1,
            null,
            [ToAnimalResponseDto(animal)],
            [ToResponseDto(movement)],
            $"El animal {animal.Arete} fue trasladado al rancho {destino.Nombre}."));
    }

    [HttpPost("traslado-rancho/lote")]
    [ProducesResponseType(typeof(TrasladoRanchoResultDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<TrasladoRanchoResultDto>> TrasladarLoteEntreRanchos(
        TrasladoLoteRanchoDto dto,
        CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return Unauthorized();

        var lote = await db.Lotes.FirstOrDefaultAsync(l => l.IdLote == dto.IdLote && l.EliminadoEn == null, ct);
        if (lote is null) return this.NotFoundProblem("El lote solicitado no existe o está eliminado.");

        var origen = await db.Ranchos.AsNoTracking()
            .FirstOrDefaultAsync(r => r.IdRancho == lote.IdRancho && r.EliminadoEn == null, ct);
        if (origen is null) return this.NotFoundProblem("El rancho de origen no existe o está eliminado.");

        if (!await access.IsAdminAsync(userId.Value, origen.IdRancho, ct) ||
            !await access.IsAdminAsync(userId.Value, dto.IdRanchoDestino, ct))
            return Forbid();

        var destino = await db.Ranchos.AsNoTracking()
            .FirstOrDefaultAsync(r => r.IdRancho == dto.IdRanchoDestino && r.EliminadoEn == null, ct);
        if (destino is null) return this.NotFoundProblem("El rancho de destino no existe o está eliminado.");

        var moveWholeLot = string.Equals(dto.ModoLote.Trim(), "MoverLoteCompleto", StringComparison.OrdinalIgnoreCase);
        var targetLotId = moveWholeLot ? lote.IdLote : dto.IdLoteDestino;
        Lote? targetLot = null;
        if (!moveWholeLot && targetLotId is { } targetId)
        {
            targetLot = await db.Lotes.AsNoTracking()
                .FirstOrDefaultAsync(l => l.IdLote == targetId && l.EliminadoEn == null, ct);
            if (targetLot is null)
                return this.ValidationError("El lote de destino no existe o está eliminado.", nameof(dto.IdLoteDestino));
            if (targetLot.IdRancho != destino.IdRancho)
                return this.ValidationError("El lote de destino debe pertenecer al rancho de destino.", nameof(dto.IdLoteDestino));
        }

        if (moveWholeLot && await db.Lotes.AsNoTracking().AnyAsync(
                l => l.IdRancho == destino.IdRancho && l.EliminadoEn == null && l.IdLote != lote.IdLote &&
                     l.Nombre.ToLower() == lote.Nombre.ToLower(), ct))
            return this.ConflictProblem($"Ya existe un lote llamado '{lote.Nombre}' en el rancho de destino.");

        var animals = await db.Animales
            .Where(a => a.IdRancho == origen.IdRancho && a.IdLote == lote.IdLote && a.EliminadoEn == null)
            .ToListAsync(ct);
        var animalIds = animals.Select(a => a.IdAnimal).ToHashSet();
        var animalTags = animals.Select(a => a.Arete.ToLower()).ToHashSet();
        var duplicateTag = await db.Animales.AsNoTracking().AnyAsync(
            a => a.IdRancho == destino.IdRancho && a.EliminadoEn == null &&
                 !animalIds.Contains(a.IdAnimal) && animalTags.Contains(a.Arete.ToLower()),
            ct);
        if (duplicateTag)
            return this.ConflictProblem("Uno o más aretes ya existen en el rancho de destino.");

        var ahora = dto.Fecha.HasValue ? ApiProblemResults.EnsureUtc(dto.Fecha.Value) : DateTime.UtcNow;
        var movements = animals.Select(animal => new MovimientoAnimal
        {
            IdMovimiento = Guid.NewGuid(),
            IdAnimal = animal.IdAnimal,
            IdLoteOrigen = animal.IdLote,
            IdLoteDestino = targetLotId,
            Tipo = "Traslado",
            Fecha = ahora,
            OrigenExterno = $"Rancho: {origen.Nombre}",
            DestinoExterno = $"Rancho: {destino.Nombre}",
            Motivo = dto.Motivo?.Trim(),
            IdAutor = userId.Value,
            CreadoEn = DateTime.UtcNow,
            VersionRegistro = 1
        }).ToList();

        await using var tx = db.Database.IsRelational() ? await db.Database.BeginTransactionAsync(ct) : null;
        if (moveWholeLot)
        {
            lote.IdRancho = destino.IdRancho;
            lote.VersionRegistro++;
        }
        foreach (var animal in animals)
        {
            animal.IdRancho = destino.IdRancho;
            animal.IdLote = targetLotId;
            animal.VersionRegistro++;
        }
        db.MovimientosAnimales.AddRange(movements);
        try
        {
            await db.SaveChangesAsync(ct);
            if (tx is not null) await tx.CommitAsync(ct);
        }
        catch (DbUpdateException)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return this.ConflictProblem("No se pudo trasladar el lote por un conflicto de datos.");
        }

        return Ok(new TrasladoRanchoResultDto(
            moveWholeLot ? "LoteCompleto" : "AnimalesDelLote",
            origen.IdRancho,
            origen.Nombre,
            destino.IdRancho,
            destino.Nombre,
            animals.Count,
            moveWholeLot ? ToLoteResponseDto(lote) : null,
            animals.Select(ToAnimalResponseDto).ToList(),
            movements.Select(ToResponseDto).ToList(),
            moveWholeLot
                ? $"El lote {lote.Nombre} y sus animales fueron trasladados al rancho {destino.Nombre}."
                : $"Los animales del lote {lote.Nombre} fueron trasladados al rancho {destino.Nombre}."));
    }

    [HttpPut("{id:guid}")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<IActionResult> Update(Guid id, MovimientoAnimalUpdateDto dto, CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return Unauthorized();

        var item = await db.MovimientosAnimales.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("El movimiento de animal solicitado no existe.");

        if (item.EliminadoEn is not null)
            return this.ConflictProblem("No se puede actualizar un movimiento eliminado.");

        var (currentRanchId, currentError) = await ResolveAnimalRanchAsync(userId.Value, item.IdAnimal, ct);
        if (currentError is not null) return currentError;

        var (newRanchId, newError) = await ResolveAnimalRanchAsync(userId.Value, dto.IdAnimal, ct);
        if (newError is not null) return newError;

        if (currentRanchId != newRanchId)
            return this.ValidationError("No se puede reasignar el movimiento a un animal de otro rancho.", nameof(dto.IdAnimal));

        var (authorId, authorError) = await validator.ResolveAuthorAsync(User, dto.IdAutor > 0 ? dto.IdAutor : userId.Value, ct);
        if (authorError is not null) return this.ValidationError(authorError, nameof(dto.IdAutor));

        item.IdAnimal = dto.IdAnimal;
        item.IdLoteOrigen = dto.IdLoteOrigen;
        item.IdLoteDestino = dto.IdLoteDestino;
        item.Tipo = dto.Tipo.Trim();
        item.Fecha = ApiProblemResults.EnsureUtcDate(dto.Fecha);
        item.OrigenExterno = dto.OrigenExterno?.Trim();
        item.DestinoExterno = dto.DestinoExterno?.Trim();
        item.Motivo = dto.Motivo?.Trim();
        item.IdAutor = authorId;
        item.VersionRegistro++;

        var (_, validationError) = await validator.ValidateAndPrepareMovimientoAsync(item, ct);
        if (validationError is not null)
            return this.ValidationError(validationError);

        await using var tx = db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(ct)
            : null;

        try
        {
            await db.SaveChangesAsync(ct);
            if (tx is not null) await tx.CommitAsync(ct);
        }
        catch (DbUpdateException)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return this.ConflictProblem("No se pudo actualizar el movimiento por conflicto de referencias.");
        }

        return NoContent();
    }

    [HttpDelete("{id:guid}")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> Delete(Guid id, CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return Unauthorized();

        var item = await db.MovimientosAnimales.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("El movimiento de animal solicitado no existe.");

        var (_, error) = await ResolveAnimalRanchAsync(userId.Value, item.IdAnimal, ct);
        if (error is not null) return error;

        if (item.EliminadoEn is null)
        {
            item.EliminadoEn = DateTime.UtcNow;
            item.VersionRegistro++;
            await db.SaveChangesAsync(ct);
        }

        return NoContent();
    }

    internal static MovimientoAnimalResponseDto ToResponseDto(MovimientoAnimal m) => new()
    {
        IdMovimiento = m.IdMovimiento,
        IdAnimal = m.IdAnimal,
        IdLoteOrigen = m.IdLoteOrigen,
        IdLoteDestino = m.IdLoteDestino,
        Tipo = m.Tipo,
        Fecha = m.Fecha,
        OrigenExterno = m.OrigenExterno,
        DestinoExterno = m.DestinoExterno,
        Motivo = m.Motivo,
        IdAutor = m.IdAutor,
        CreadoEn = m.CreadoEn,
        VersionRegistro = m.VersionRegistro,
        EliminadoEn = m.EliminadoEn
    };

    private static AnimalResponseDto ToAnimalResponseDto(Animal a) => new()
    {
        IdAnimal = a.IdAnimal,
        IdRancho = a.IdRancho,
        IdLote = a.IdLote,
        Arete = a.Arete,
        Raza = a.Raza,
        Sexo = a.Sexo,
        FechaNacimiento = a.FechaNacimiento,
        FechaIngreso = a.FechaIngreso,
        Procedencia = a.Procedencia,
        Estado = a.Estado,
        FechaSalida = a.FechaSalida,
        Observaciones = a.Observaciones,
        IdAutor = a.IdAutor,
        CreadoEn = a.CreadoEn,
        VersionRegistro = a.VersionRegistro,
        EliminadoEn = a.EliminadoEn
    };

    private static LoteResponseDto ToLoteResponseDto(Lote l) => new()
    {
        IdLote = l.IdLote,
        IdRancho = l.IdRancho,
        Nombre = l.Nombre,
        Ubicacion = l.Ubicacion,
        Estado = l.Estado,
        IdAutor = l.IdAutor,
        CreadoEn = l.CreadoEn,
        VersionRegistro = l.VersionRegistro,
        EliminadoEn = l.EliminadoEn
    };
}
