using System.Text.Json;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Controllers;

[ApiController]
[Route("api/movimientos-animales")]
[RanchScope(RanchResource.MovimientoAnimal)]
public sealed class MovimientoAnimalController(FarmDbContext db, FarmDomainValidationService validator) : ControllerBase
{
    private static readonly JsonSerializerOptions HistoryJson = new(JsonSerializerDefaults.Web);
    private static readonly string[] ArchivedEntities =
    [
        nameof(MovimientoAnimal), nameof(Pesaje), nameof(Alimentacion), nameof(EventoSanitario),
        nameof(Tratamiento), nameof(EventoReproductivo)
    ];

    [HttpGet]
    [ProducesResponseType(typeof(List<MovimientoAnimalResponseDto>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    public async Task<ActionResult<List<MovimientoAnimalResponseDto>>> GetAll(
        [FromServices] RanchAccessService access,
        [FromQuery] Guid? idRancho = null,
        [FromQuery] bool incluirEliminados = false,
        CancellationToken ct = default)
    {
        var query = db.MovimientosAnimales.AsNoTracking();
        if (!incluirEliminados)
            query = query.Where(m => m.EliminadoEn == null);

        var ranchIds = access.ActiveRanchIds(RanchAccessService.GetUserId(User) ?? Guid.Empty);
        query = idRancho is { } targetRanch && targetRanch != Guid.Empty
            ? query.Where(x => db.Animales.Any(a => a.IdAnimal == x.IdAnimal && a.IdRancho == targetRanch))
            : query.Where(x => db.Animales.Any(a => a.IdAnimal == x.IdAnimal && ranchIds.Contains(a.IdRancho)));

        var items = await query.OrderBy(m => m.Fecha).ToListAsync(ct);
        return Ok(items.Select(ToResponseDto).ToList());
    }

    [HttpGet("historial-traslados")]
    [ProducesResponseType(typeof(List<HechoHistoricoTrasladoDto>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    public async Task<ActionResult<List<HechoHistoricoTrasladoDto>>> GetTransferHistory(
        [FromServices] RanchAccessService access,
        [FromQuery] Guid? idRancho = null,
        CancellationToken ct = default)
    {
        var changes = db.CambiosServidor.AsNoTracking();
        var activeRanches = access.ActiveRanchIds(RanchAccessService.GetUserId(User) ?? Guid.Empty);
        var retired = changes.Where(x => x.Operacion == "RetirarAmbito" && ArchivedEntities.Contains(x.Entidad) &&
            activeRanches.Contains(x.IdRancho));
        if (idRancho is { } ranchId && ranchId != Guid.Empty)
            retired = retired.Where(x => x.IdRancho == ranchId);
        var items = await retired.OrderByDescending(x => x.OcurrioEn).ThenBy(x => x.IdCambio)
            .Select(x => new
            {
                x.IdRancho, x.Entidad, x.IdRegistro, x.Version, x.OcurrioEn,
                Snapshot = x.Antes ?? changes.Where(prior => prior.IdRancho == x.IdRancho &&
                        prior.Entidad == x.Entidad && prior.IdRegistro == x.IdRegistro && prior.Version < x.Version &&
                        prior.Operacion != "RetirarAmbito")
                    .OrderByDescending(prior => prior.Version)
                    .Select(prior => prior.Datos ?? prior.Despues).FirstOrDefault()
            }).ToListAsync(ct);

        return Ok(items.Select(x => new HechoHistoricoTrasladoDto(
            x.IdRancho, x.Entidad, x.IdRegistro, x.Version,
            DateTime.SpecifyKind(x.OcurrioEn, DateTimeKind.Utc), ReadArchivedSnapshot(x.Snapshot))).ToList());
    }

    private static JsonElement? ReadArchivedSnapshot(string? snapshot)
    {
        if (snapshot is null) return null;

        try
        {
            using var document = JsonDocument.Parse(snapshot);
            return document.RootElement.ValueKind == JsonValueKind.Object
                ? document.RootElement.Clone()
                : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    [HttpGet("{id:guid}")]
    [ProducesResponseType(typeof(MovimientoAnimalResponseDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<MovimientoAnimalResponseDto>> Get(Guid id, CancellationToken ct) =>
        await db.MovimientosAnimales.AsNoTracking().FirstOrDefaultAsync(m => m.IdMovimiento == id, ct) is { } item
            ? Ok(ToResponseDto(item))
            : this.NotFoundProblem("El movimiento de animal solicitado no existe.");

    [HttpPost]
    [ProducesResponseType(typeof(MovimientoAnimalResponseDto), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(MovimientoAnimalResponseDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<MovimientoAnimalResponseDto>> Create(
        [FromServices] RanchAccessService access,
        MovimientoAnimalCreateDto dto,
        CancellationToken ct)
    {
        var id = dto.IdMovimiento ?? Guid.NewGuid();

        async Task<ActionResult<MovimientoAnimalResponseDto>> ReplayAsync(MovimientoAnimal existing)
        {
            var userId = RanchAccessService.GetUserId(User);
            if (!await access.CanWriteResourceAsync(userId, RanchResource.MovimientoAnimal, id, ct))
                return this.IdentifierUnavailable();

            return existing.EliminadoEn is null && existing.IdAutor == userId && MatchesMovimiento(existing, dto)
                ? Ok(ToResponseDto(existing))
                : this.ConflictProblem("Ya existe un movimiento con el identificador proporcionado y contenido diferente o eliminado.");
        }

        var existing = await db.MovimientosAnimales.AsNoTracking().FirstOrDefaultAsync(m => m.IdMovimiento == id, ct);
        if (existing is not null) return await ReplayAsync(existing);

        var (authorId, authorError) = await validator.ResolveAuthorAsync(User, dto.IdAutor ?? Guid.Empty, ct);
        if (authorError is not null) return this.ValidationError(authorError, nameof(dto.IdAutor));

        var movimiento = new MovimientoAnimal
        {
            IdMovimiento = id,
            IdAnimal = dto.IdAnimal,
            IdLoteOrigen = dto.IdLoteOrigen,
            IdLoteDestino = dto.IdLoteDestino,
            Tipo = dto.Tipo.Trim(),
            Fecha = ApiProblemResults.EnsureUtc(dto.Fecha),
            OrigenExterno = dto.OrigenExterno?.Trim(),
            DestinoExterno = dto.DestinoExterno?.Trim(),
            Motivo = dto.Motivo?.Trim(),
            IdAutor = authorId,
            CreadoEn = DateTime.UtcNow,
            VersionRegistro = 1
        };

        await using var tx = db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(System.Data.IsolationLevel.ReadCommitted, ct)
            : null;
        await AnimalTraceability.LockLotsAsync(db, ct, movimiento.IdLoteOrigen, movimiento.IdLoteDestino);
        await AnimalTraceability.LockAnimalAsync(db, movimiento.IdAnimal, ct);
        var concurrent = await db.MovimientosAnimales.AsNoTracking().FirstOrDefaultAsync(m => m.IdMovimiento == id, ct);
        if (concurrent is not null) return await ReplayAsync(concurrent);

        var (animal, validationError) = await validator.ValidateAndPrepareMovimientoAsync(movimiento, ct);
        if (validationError is not null || animal is null)
            return this.ValidationError(validationError ?? "No se pudo validar el movimiento.");
        if (RanchAccessService.GetUserId(User) is not { } actor ||
            !await access.CanWriteAsync(actor, animal.IdRancho, ct))
            return this.ForbiddenProblem("No tiene autorización para mover animales en este rancho.");

        var transitionError = await AnimalTraceability.ApplyDeclaredMovementAsync(db, animal, movimiento, DateTime.UtcNow, ct);
        if (transitionError is not null) return this.ValidationError(transitionError);

        db.MovimientosAnimales.Add(movimiento);

        try
        {
            await db.SaveChangesAsync(ct);
            if (tx is not null) await tx.CommitAsync(ct);
        }
        catch (DbUpdateException)
        {
            if (tx is not null) await tx.RollbackAsync(ct);

            var collision = await db.MovimientosAnimales.AsNoTracking().FirstOrDefaultAsync(m => m.IdMovimiento == id, ct);
            if (collision is not null) return await ReplayAsync(collision);

            return this.ConflictProblem("No se pudo registrar el movimiento; verifica las referencias.");
        }

        return CreatedAtAction(nameof(Get), new { id = movimiento.IdMovimiento }, ToResponseDto(movimiento));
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
        var item = await db.MovimientosAnimales.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("El movimiento de animal solicitado no existe.");

        if (item.EliminadoEn is not null)
            return this.ConflictProblem("No se puede actualizar un movimiento eliminado.");
        if (!AnimalTraceability.IsDocumentary(item))
            return this.ForbiddenProblem(AnimalTraceability.ProtectedMovement, "MOVEMENT_HISTORY_PROTECTED");

        if (dto.EliminadoEn.HasValue)
            return this.ValidationError("Para eliminar un movimiento utiliza el endpoint DELETE.", nameof(dto.EliminadoEn));

        if (dto.IdAnimal != item.IdAnimal)
            return this.ValidationError("No se permite cambiar el animal asociado a un movimiento.", nameof(dto.IdAnimal));

        var (authorId, authorError) = await validator.ResolveAuthorAsync(User, dto.IdAutor ?? Guid.Empty, ct);
        if (authorError is not null) return this.ValidationError(authorError, nameof(dto.IdAutor));

        var candidate = new MovimientoAnimal
        {
            IdMovimiento = item.IdMovimiento,
            IdAnimal = item.IdAnimal,
            IdLoteOrigen = dto.IdLoteOrigen,
            IdLoteDestino = dto.IdLoteDestino,
            Tipo = dto.Tipo.Trim(),
            Fecha = ApiProblemResults.EnsureUtc(dto.Fecha),
            OrigenExterno = dto.OrigenExterno?.Trim(),
            DestinoExterno = dto.DestinoExterno?.Trim(),
            Motivo = dto.Motivo?.Trim(),
            IdAutor = authorId
        };
        if (!AnimalTraceability.HasSameDocumentaryIdentity(item, candidate))
            return this.ValidationError(AnimalTraceability.DocumentaryFields);
        var animal = await db.Animales.AsNoTracking().SingleOrDefaultAsync(a => a.IdAnimal == item.IdAnimal, ct);
        if (animal is null) return this.NotFoundProblem("El animal especificado no existe.");
        var validationError = AnimalTraceability.ValidateDate(animal, candidate.Fecha, DateTime.UtcNow)
            ?? AnimalTraceability.ValidateDocumentaryFields(candidate);
        if (validationError is not null) return this.ValidationError(validationError);

        item.IdLoteOrigen = candidate.IdLoteOrigen;
        item.IdLoteDestino = candidate.IdLoteDestino;
        item.Tipo = candidate.Tipo;
        item.Fecha = candidate.Fecha;
        item.OrigenExterno = candidate.OrigenExterno;
        item.DestinoExterno = candidate.DestinoExterno;
        item.Motivo = candidate.Motivo;
        item.IdAutor = authorId;
        item.VersionRegistro++;

        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            return this.ConflictProblem("No se pudo actualizar el movimiento; verifica las referencias.");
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
        var item = await db.MovimientosAnimales.FindAsync([id], ct);
        if (item is null) return this.NotFoundProblem("El movimiento de animal solicitado no existe.");
        if (!AnimalTraceability.IsDocumentary(item))
            return this.ForbiddenProblem(AnimalTraceability.ProtectedMovement, "MOVEMENT_HISTORY_PROTECTED");

        if (item.EliminadoEn is null)
        {
            item.EliminadoEn = DateTime.UtcNow;
            item.VersionRegistro++;
            await db.SaveChangesAsync(ct);
        }

        return NoContent();
    }

    /// <summary>
    /// Traslada un animal individual de su rancho actual hacia otro rancho autorizado,
    /// actualizando su expediente y registrando la trazabilidad de forma atómica.
    /// </summary>
    [HttpPost("traslado-rancho/animal")]
    [ProducesResponseType(typeof(TrasladoRanchoResultDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<TrasladoRanchoResultDto>> TrasladarAnimalEntreRanchos(
        [FromServices] RanchAccessService access,
        TrasladoAnimalRanchoDto dto,
        CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return this.UnauthorizedProblem();

        var (authorId, authorError) = await validator.ResolveAuthorAsync(User, Guid.Empty, ct);
        if (authorError is not null) return this.ValidationError(authorError);

        await using var tx = db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(System.Data.IsolationLevel.ReadCommitted, ct)
            : null;
        await AnimalTraceability.LockLotsAsync(db, ct, dto.IdLoteDestino);
        await AnimalTraceability.LockPasturesAsync(db, ct, dto.IdPotreroDestino);
        await AnimalTraceability.LockAnimalAsync(db, dto.IdAnimal, ct);

        var animal = await db.Animales.FirstOrDefaultAsync(
            a => a.IdAnimal == dto.IdAnimal && a.EliminadoEn == null, ct);
        if (animal is null)
            return this.NotFoundProblem("El animal seleccionado no existe o está desactivado.");

        // Validar privilegios de administrador en ambos ranchos ANTES de exponer estados internos o conflictos.
        if (!await access.CanTransferBetweenRanchesAsync(userId.Value, animal.IdRancho, dto.IdRanchoDestino, ct))
        {
            if (animal.IdRancho == dto.IdRanchoDestino && await access.IsAdminAsync(userId.Value, animal.IdRancho, ct))
                return this.ValidationError("El rancho de destino debe ser distinto al rancho actual del animal.", nameof(dto.IdRanchoDestino));

            return this.ForbiddenProblem(
                "Se requieren privilegios de administrador activo tanto en el rancho de origen como en el rancho de destino para trasladar ganado entre ranchos.");
        }

        if (!AnimalTraceability.IsActive(animal))
        {
            return this.ValidationError($"No se puede trasladar un animal con estado '{animal.Estado}'.", nameof(dto.IdAnimal));
        }

        var ranchoOrigen = await db.Ranchos.AsNoTracking()
            .FirstOrDefaultAsync(r => r.IdRancho == animal.IdRancho && r.EliminadoEn == null, ct);
        var ranchoDestino = await db.Ranchos.AsNoTracking()
            .FirstOrDefaultAsync(r => r.IdRancho == dto.IdRanchoDestino && r.EliminadoEn == null, ct);
        if (ranchoOrigen is null || ranchoDestino is null)
            return this.NotFoundProblem("El rancho de origen o destino no existe o fue eliminado.");

        if (dto.IdLoteDestino.HasValue)
        {
            var loteDestino = await db.Lotes.AsNoTracking()
                .FirstOrDefaultAsync(l => l.IdLote == dto.IdLoteDestino.Value && l.EliminadoEn == null, ct);
            if (loteDestino is null || loteDestino.IdRancho != ranchoDestino.IdRancho)
            {
                return this.ValidationError(
                    "El potrero/lote de destino no existe o no pertenece al rancho de destino.",
                    nameof(dto.IdLoteDestino));
            }
        }

        var ahora = DateTime.UtcNow;
        var fecha = dto.Fecha.HasValue ? ApiProblemResults.EnsureUtc(dto.Fecha.Value) : ahora;
        var dateError = await AnimalTraceability.ValidateTransitionDateAsync(db, animal, fecha, ahora, ct);
        if (dateError is not null) return this.ValidationError(dateError, nameof(dto.Fecha));
        var pastureError = await ValidateDestinationPastureAsync(dto.IdPotreroDestino, dto.IdRanchoDestino, ct);
        if (pastureError is not null) return pastureError;
        var loteOrigenId = animal.IdLote;
        var potreroOrigenId = animal.IdPotrero;

        animal.IdRancho = ranchoDestino.IdRancho;
        animal.IdLote = dto.IdLoteDestino;
        animal.IdPotrero = dto.IdPotreroDestino;
        animal.IdAutor = authorId;
        animal.VersionRegistro++;
        RegistrarRetiroDeRancho(nameof(Animal), animal.IdAnimal, animal.VersionRegistro,
            ranchoOrigen.IdRancho, authorId, ahora);
        await RepublicarHistorialTrasladadoAsync([animal.IdAnimal], ranchoOrigen.IdRancho, authorId, ahora, ct);

        var recordatoriosAnimal = await db.Recordatorios
            .Where(r => r.IdAnimal == animal.IdAnimal && r.EliminadoEn == null && r.IdRancho == ranchoOrigen.IdRancho)
            .ToListAsync(ct);
        PublishTransferredHistory(recordatoriosAnimal, ranchoOrigen.IdRancho, authorId, ahora);
        foreach (var rec in recordatoriosAnimal)
            rec.IdRancho = ranchoDestino.IdRancho;

        var archivosAnimal = await db.ArchivosMultimedia
            .Where(m => m.IdAnimal == animal.IdAnimal && m.EliminadoEn == null && m.IdRancho == ranchoOrigen.IdRancho)
            .ToListAsync(ct);
        foreach (var arch in archivosAnimal)
        {
            arch.IdRancho = ranchoDestino.IdRancho;
            arch.VersionRegistro++;
        }

        var motivo = string.IsNullOrWhiteSpace(dto.Motivo)
            ? $"Traslado de rancho: {ranchoOrigen.Nombre} → {ranchoDestino.Nombre}"
            : dto.Motivo.Trim();

        var movimiento = new MovimientoAnimal
        {
            IdMovimiento = Guid.NewGuid(),
            IdAnimal = animal.IdAnimal,
            IdLoteOrigen = loteOrigenId,
            IdLoteDestino = dto.IdLoteDestino,
            IdPotreroOrigen = potreroOrigenId,
            IdPotreroDestino = dto.IdPotreroDestino,
            Tipo = "Traslado",
            EsTransicionAplicada = true,
            Fecha = fecha,
            OrigenExterno = $"Rancho: {ranchoOrigen.Nombre}",
            DestinoExterno = $"Rancho: {ranchoDestino.Nombre}",
            Motivo = motivo,
            IdAutor = authorId,
            CreadoEn = ahora,
            VersionRegistro = 1
        };

        db.MovimientosAnimales.Add(movimiento);
        RegistrarRetiroDeRancho(nameof(MovimientoAnimal), movimiento.IdMovimiento, movimiento.VersionRegistro,
            ranchoOrigen.IdRancho, authorId, ahora, JsonSerializer.Serialize(movimiento, HistoryJson));

        try
        {
            await db.SaveChangesAsync(ct);
            if (tx is not null) await tx.CommitAsync(ct);
        }
        catch (DbUpdateException)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return this.ConflictProblem(
                "No se pudo completar el traslado del animal por una restricción de integridad (verifica arete o lote en destino).");
        }

        return Ok(new TrasladoRanchoResultDto(
            Modo: "Animal",
            RanchoOrigenId: ranchoOrigen.IdRancho,
            RanchoOrigenNombre: ranchoOrigen.Nombre,
            RanchoDestinoId: ranchoDestino.IdRancho,
            RanchoDestinoNombre: ranchoDestino.Nombre,
            AnimalesTrasladados: 1,
            LoteTrasladado: null,
            Animales: [AnimalsController.ToResponseDto(animal)],
            Movimientos: [ToResponseDto(movimiento)],
            Mensaje: $"Bovino '{animal.Arete}' trasladado de '{ranchoOrigen.Nombre}' a '{ranchoDestino.Nombre}'."));
    }

    /// <summary>
    /// Traslada un lote completo (junto con sus animales activos) o reubica todos los animales
    /// de un lote hacia otro rancho autorizado, generando los registros de trazabilidad atómicamente.
    /// </summary>
    [HttpPost("traslado-rancho/lote")]
    [ProducesResponseType(typeof(TrasladoRanchoResultDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<ActionResult<TrasladoRanchoResultDto>> TrasladarLoteEntreRanchos(
        [FromServices] RanchAccessService access,
        TrasladoLoteRanchoDto dto,
        CancellationToken ct)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return this.UnauthorizedProblem();

        var (authorId, authorError) = await validator.ResolveAuthorAsync(User, Guid.Empty, ct);
        if (authorError is not null) return this.ValidationError(authorError);

        var modoNormalizado = string.Equals(dto.ModoLote?.Trim(), "ReubicarAnimalesEnLoteDestino", StringComparison.OrdinalIgnoreCase)
            ? "ReubicarAnimalesEnLoteDestino"
            : "MoverLoteCompleto";

        await using var tx = db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(System.Data.IsolationLevel.ReadCommitted, ct)
            : null;
        await AnimalTraceability.LockLotsAsync(db, ct, dto.IdLote, dto.IdLoteDestino);
        await AnimalTraceability.LockPasturesAsync(db, ct, dto.IdPotreroDestino);

        var lote = await db.Lotes.FirstOrDefaultAsync(
            l => l.IdLote == dto.IdLote && l.EliminadoEn == null, ct);
        if (lote is null)
            return this.NotFoundProblem("El lote seleccionado no existe o está desactivado.");

        // Validar privilegios de administrador en ambos ranchos ANTES de exponer estados internos o conflictos.
        if (!await access.CanTransferBetweenRanchesAsync(userId.Value, lote.IdRancho, dto.IdRanchoDestino, ct))
        {
            if (lote.IdRancho == dto.IdRanchoDestino && await access.IsAdminAsync(userId.Value, lote.IdRancho, ct))
                return this.ValidationError("El rancho de destino debe ser distinto al rancho actual del lote.", nameof(dto.IdRanchoDestino));

            return this.ForbiddenProblem(
                "Se requieren privilegios de administrador activo tanto en el rancho de origen como en el rancho de destino para trasladar lotes entre ranchos.");
        }

        var ranchoOrigen = await db.Ranchos.AsNoTracking()
            .FirstOrDefaultAsync(r => r.IdRancho == lote.IdRancho && r.EliminadoEn == null, ct);
        var ranchoDestino = await db.Ranchos.AsNoTracking()
            .FirstOrDefaultAsync(r => r.IdRancho == dto.IdRanchoDestino && r.EliminadoEn == null, ct);
        if (ranchoOrigen is null || ranchoDestino is null)
            return this.NotFoundProblem("El rancho de origen o destino no existe o fue eliminado.");

        if (db.Database.IsRelational())
        {
            await db.Database.SqlQuery<Guid>(
                $"SELECT `IdAnimal` AS `Value` FROM `Animal` WHERE `IdLote` = {lote.IdLote.ToString("D")} AND `IdRancho` = {lote.IdRancho.ToString("D")} AND `EliminadoEn` IS NULL ORDER BY `IdAnimal` FOR UPDATE")
                .ToListAsync(ct);
        }

        var animalesEnLote = await db.Animales
            .Where(a => a.IdLote == lote.IdLote && a.IdRancho == lote.IdRancho && a.EliminadoEn == null)
            .ToListAsync(ct);
        if (animalesEnLote.Any(animal => !AnimalTraceability.IsActive(animal)))
            return this.ValidationError("El lote contiene animales con una salida administrativa que deben revisarse antes del traslado.");

        if (modoNormalizado == "MoverLoteCompleto")
        {
            var normalizedLotName = lote.Nombre.Trim();
            var dupLotName = await db.Lotes.AsNoTracking().AnyAsync(
                l => l.IdRancho == ranchoDestino.IdRancho &&
                     l.IdLote != lote.IdLote &&
                     l.Nombre.ToLower() == normalizedLotName.ToLower(),
                ct);
            if (dupLotName)
            {
                return this.ConflictProblem(
                    $"Ya existe un lote llamado '{normalizedLotName}' en el rancho destino '{ranchoDestino.Nombre}'.");
            }
        }
        else
        {
            if (animalesEnLote.Count == 0)
            {
                return this.ValidationError(
                    "El lote seleccionado no tiene animales activos para reubicar en el rancho destino.",
                    nameof(dto.IdLote));
            }

            if (dto.IdLoteDestino.HasValue)
            {
                var loteDestino = await db.Lotes.AsNoTracking()
                    .FirstOrDefaultAsync(l => l.IdLote == dto.IdLoteDestino.Value && l.EliminadoEn == null, ct);
                if (loteDestino is null || loteDestino.IdRancho != ranchoDestino.IdRancho)
                {
                    return this.ValidationError(
                        "El lote de destino no existe o no pertenece al rancho de destino.",
                        nameof(dto.IdLoteDestino));
                }
            }
        }

        var ahora = DateTime.UtcNow;
        var fecha = dto.Fecha.HasValue ? ApiProblemResults.EnsureUtc(dto.Fecha.Value) : ahora;
        var targetLotId = modoNormalizado == "MoverLoteCompleto" ? lote.IdLote : dto.IdLoteDestino;
        var affectedIds = animalesEnLote.Select(animal => animal.IdAnimal).ToArray();
        if (fecha > ahora || animalesEnLote.Any(animal => AnimalTraceability.ValidateDate(animal, fecha, ahora) is not null) ||
            await AnimalTraceability.LocationChronology(db).AnyAsync(m =>
                affectedIds.Contains(m.IdAnimal) && m.Fecha > fecha, ct))
            return this.ValidationError("La fecha del traslado debe ser compatible con el historial de los animales.", nameof(dto.Fecha));

        Lote? movedLot = null;
        if (modoNormalizado == "MoverLoteCompleto")
        {
            lote.IdRancho = ranchoDestino.IdRancho;
            lote.IdAutor = authorId;
            lote.VersionRegistro++;
            RegistrarRetiroDeRancho(nameof(Lote), lote.IdLote, lote.VersionRegistro,
                ranchoOrigen.IdRancho, authorId, ahora);
            movedLot = lote;

            var recordatoriosLote = await db.Recordatorios
                .Where(r => r.IdLote == lote.IdLote && r.EliminadoEn == null && r.IdRancho == ranchoOrigen.IdRancho)
                .ToListAsync(ct);
            PublishTransferredHistory(recordatoriosLote, ranchoOrigen.IdRancho, authorId, ahora);
            foreach (var rec in recordatoriosLote)
                rec.IdRancho = ranchoDestino.IdRancho;

            var dietasDelLote = await db.Alimentaciones
                .Where(f => f.IdLote == lote.IdLote && f.EliminadoEn == null)
                .ToListAsync(ct);
            PublishTransferredHistory(dietasDelLote, ranchoOrigen.IdRancho, authorId, ahora);
        }

        var animalIdList = animalesEnLote.Select(a => a.IdAnimal).ToList();
        if (animalIdList.Count > 0)
        {
            var recordatoriosAnimales = await db.Recordatorios
                .Where(r => r.IdAnimal != null && animalIdList.Contains(r.IdAnimal.Value) &&
                            r.EliminadoEn == null && r.IdRancho == ranchoOrigen.IdRancho)
                .ToListAsync(ct);
            PublishTransferredHistory(recordatoriosAnimales, ranchoOrigen.IdRancho, authorId, ahora);
            foreach (var rec in recordatoriosAnimales)
                rec.IdRancho = ranchoDestino.IdRancho;

            var archivosAnimales = await db.ArchivosMultimedia
                .Where(m => m.IdAnimal != null && animalIdList.Contains(m.IdAnimal.Value) &&
                            m.EliminadoEn == null && m.IdRancho == ranchoOrigen.IdRancho)
                .ToListAsync(ct);
            foreach (var arch in archivosAnimales)
            {
                arch.IdRancho = ranchoDestino.IdRancho;
                arch.VersionRegistro++;
            }
        }

        var motivoBase = string.IsNullOrWhiteSpace(dto.Motivo)
            ? (modoNormalizado == "MoverLoteCompleto"
                ? $"Traslado de lote '{lote.Nombre}': {ranchoOrigen.Nombre} → {ranchoDestino.Nombre}"
                : $"Traslado de animales del lote '{lote.Nombre}': {ranchoOrigen.Nombre} → {ranchoDestino.Nombre}")
            : dto.Motivo.Trim();

        var destinationPastureError = await ValidateDestinationPastureAsync(dto.IdPotreroDestino, dto.IdRanchoDestino, ct);
        if (destinationPastureError is not null) return destinationPastureError;

        await RepublicarHistorialTrasladadoAsync(animalesEnLote.Select(animal => animal.IdAnimal).ToArray(),
            ranchoOrigen.IdRancho, authorId, ahora, ct);
        var movimientosCreados = new List<MovimientoAnimal>(animalesEnLote.Count);
        foreach (var animal in animalesEnLote)
        {
            var potreroOrigen = animal.IdPotrero;
            animal.IdRancho = ranchoDestino.IdRancho;
            animal.IdLote = targetLotId;
            animal.IdPotrero = dto.IdPotreroDestino;
            animal.IdAutor = authorId;
            animal.VersionRegistro++;
            RegistrarRetiroDeRancho(nameof(Animal), animal.IdAnimal, animal.VersionRegistro,
                ranchoOrigen.IdRancho, authorId, ahora);

            var mov = new MovimientoAnimal
            {
                IdMovimiento = Guid.NewGuid(),
                IdAnimal = animal.IdAnimal,
                IdLoteOrigen = lote.IdLote,
                IdLoteDestino = targetLotId,
                IdPotreroOrigen = potreroOrigen,
                IdPotreroDestino = dto.IdPotreroDestino,
                Tipo = "Traslado",
                EsTransicionAplicada = true,
                Fecha = fecha,
                OrigenExterno = $"Rancho: {ranchoOrigen.Nombre}",
                DestinoExterno = $"Rancho: {ranchoDestino.Nombre}",
                Motivo = motivoBase,
                IdAutor = authorId,
                CreadoEn = ahora,
                VersionRegistro = 1
            };
            db.MovimientosAnimales.Add(mov);
            RegistrarRetiroDeRancho(nameof(MovimientoAnimal), mov.IdMovimiento, mov.VersionRegistro,
                ranchoOrigen.IdRancho, authorId, ahora, JsonSerializer.Serialize(mov, HistoryJson));
            movimientosCreados.Add(mov);
        }

        try
        {
            await db.SaveChangesAsync(ct);
            if (tx is not null) await tx.CommitAsync(ct);
        }
        catch (DbUpdateException)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return this.ConflictProblem(
                "No se pudo completar el traslado del lote por una restricción de unicidad o referencia en el rancho destino.");
        }

        var resumen = modoNormalizado == "MoverLoteCompleto"
            ? $"Lote '{lote.Nombre}' ({animalesEnLote.Count} bovino(s)) trasladado de '{ranchoOrigen.Nombre}' a '{ranchoDestino.Nombre}'."
            : $"{animalesEnLote.Count} bovino(s) del lote '{lote.Nombre}' trasladados de '{ranchoOrigen.Nombre}' a '{ranchoDestino.Nombre}'.";

        return Ok(new TrasladoRanchoResultDto(
            Modo: modoNormalizado,
            RanchoOrigenId: ranchoOrigen.IdRancho,
            RanchoOrigenNombre: ranchoOrigen.Nombre,
            RanchoDestinoId: ranchoDestino.IdRancho,
            RanchoDestinoNombre: ranchoDestino.Nombre,
            AnimalesTrasladados: animalesEnLote.Count,
            LoteTrasladado: movedLot is null ? null : LotesController.ToResponseDto(movedLot),
            Animales: animalesEnLote.Select(AnimalsController.ToResponseDto).ToList(),
            Movimientos: movimientosCreados.Select(ToResponseDto).ToList(),
            Mensaje: resumen));
    }

    private void RegistrarRetiroDeRancho(
        string entity, Guid recordId, long version, Guid previousRanch, Guid authorId, DateTime now,
        string? historicalSnapshot = null)
    {
        db.CambiosServidor.Add(new CambioServidor
        {
            IdCambio = Guid.NewGuid(),
            IdRancho = previousRanch,
            Entidad = entity,
            IdRegistro = recordId,
            Operacion = "RetirarAmbito",
            Version = version,
            OcurrioEn = now,
            IdUsuario = authorId,
            Origen = "API",
            Antes = historicalSnapshot
        });
    }

    private async Task RepublicarHistorialTrasladadoAsync(
        Guid[] animalIds, Guid previousRanch, Guid authorId, DateTime now, CancellationToken ct)
    {
        if (animalIds.Length == 0) return;

        void RecordTransfer<T>(IEnumerable<T> records) where T : class =>
            PublishTransferredHistory(records, previousRanch, authorId, now);

        RecordTransfer(await db.MovimientosAnimales
            .Where(m => animalIds.Contains(m.IdAnimal) && m.EliminadoEn == null).ToListAsync(ct));
        RecordTransfer(await db.Pesajes
            .Where(p => animalIds.Contains(p.IdAnimal) && p.EliminadoEn == null).ToListAsync(ct));
        RecordTransfer(await db.Alimentaciones
            .Where(f => f.IdAnimal.HasValue && animalIds.Contains(f.IdAnimal.Value) && f.EliminadoEn == null).ToListAsync(ct));
        RecordTransfer(await db.Tratamientos
            .Where(t => t.EliminadoEn == null && db.EventosSanitarios.Any(h =>
                h.IdEventoSanitario == t.IdEventoSanitario && animalIds.Contains(h.IdAnimal))).ToListAsync(ct));
        RecordTransfer(await db.EventosSanitarios
            .Where(h => animalIds.Contains(h.IdAnimal) && h.EliminadoEn == null).ToListAsync(ct));
        RecordTransfer(await db.EventosReproductivos
            .Where(h => animalIds.Contains(h.IdAnimal) && h.EliminadoEn == null).ToListAsync(ct));
    }

    private void PublishTransferredHistory<T>(IEnumerable<T> records, Guid previousRanch, Guid authorId, DateTime now)
        where T : class
    {
        foreach (var record in records)
        {
            var entry = db.Entry(record);
            var primaryKey = entry.Metadata.FindPrimaryKey()!.Properties[0].Name;
            var recordId = entry.Property<Guid>(primaryKey).CurrentValue;
            var version = entry.Property<long>("VersionRegistro");
            var sourceSnapshot = JsonSerializer.Serialize(record, HistoryJson);
            version.CurrentValue++;
            RegistrarRetiroDeRancho(entry.Metadata.ClrType.Name, recordId, version.CurrentValue,
                previousRanch, authorId, now, sourceSnapshot);
        }
    }

    private async Task<ActionResult?> ValidateDestinationPastureAsync(Guid? pastureId, Guid ranchId, CancellationToken ct)
    {
        var error = await validator.ValidateAnimalPastureAsync(new Animal { IdRancho = ranchId, IdPotrero = pastureId }, ct);
        return error is null ? null : this.ValidationError(error, "idPotreroDestino");
    }

    private static bool MatchesMovimiento(MovimientoAnimal existing, MovimientoAnimalCreateDto dto) =>
        existing.IdAnimal == dto.IdAnimal &&
        (dto.IdLoteOrigen is null || existing.IdLoteOrigen == dto.IdLoteOrigen) &&
        existing.IdLoteDestino == dto.IdLoteDestino &&
        ApiProblemResults.SameText(existing.Tipo, dto.Tipo) &&
        ApiProblemResults.SameUtcInstant(existing.Fecha, dto.Fecha) &&
        ApiProblemResults.SameText(existing.OrigenExterno, dto.OrigenExterno) &&
        ApiProblemResults.SameText(existing.DestinoExterno, dto.DestinoExterno) &&
        ApiProblemResults.SameText(existing.Motivo, dto.Motivo);

    internal static MovimientoAnimalResponseDto ToResponseDto(MovimientoAnimal m) => new()
    {
        IdMovimiento = m.IdMovimiento,
        IdAnimal = m.IdAnimal,
        IdLoteOrigen = m.IdLoteOrigen,
        IdLoteDestino = m.IdLoteDestino,
        IdPotreroOrigen = m.IdPotreroOrigen,
        IdPotreroDestino = m.IdPotreroDestino,
        Tipo = m.Tipo,
        Fecha = ApiProblemResults.EnsureUtc(m.Fecha),
        OrigenExterno = m.OrigenExterno,
        DestinoExterno = m.DestinoExterno,
        Motivo = m.Motivo,
        IdAutor = m.IdAutor,
        CreadoEn = m.CreadoEn,
        VersionRegistro = m.VersionRegistro,
        EsTransicionAplicada = m.EsTransicionAplicada,
        EliminadoEn = m.EliminadoEn
    };
}
