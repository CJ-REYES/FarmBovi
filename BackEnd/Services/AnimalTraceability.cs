using FarmBovi.Api.Controllers;
using FarmBovi.Api.Data;
using FarmBovi.Api.Models;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Services;

internal static class AnimalTraceability
{
    internal const string ProtectedMovement = "Las transiciones del expediente y los movimientos históricos de origen incierto no admiten cambios ni eliminación.";
    internal const string DocumentaryFields = "Solo se pueden corregir la fecha, el motivo y los detalles externos de un movimiento documental.";

    internal static bool IsDocumentary(MovimientoAnimal movement) =>
        movement.EsTransicionAplicada == false;

    internal static bool HasSameDocumentaryIdentity(MovimientoAnimal before, MovimientoAnimal after) =>
        before.IdAnimal == after.IdAnimal && before.IdLoteOrigen == after.IdLoteOrigen &&
        before.IdLoteDestino == after.IdLoteDestino && before.IdPotreroOrigen == after.IdPotreroOrigen &&
        before.IdPotreroDestino == after.IdPotreroDestino &&
        string.Equals(before.Tipo, after.Tipo, StringComparison.OrdinalIgnoreCase);

    internal readonly record struct Position(Guid? LotId, Guid? PastureId, string Status, DateTime? ExitDate, DateTime EntryDate)
    {
        public static Position From(Animal animal) => new(animal.IdLote, animal.IdPotrero, animal.Estado, animal.FechaSalida, animal.FechaIngreso);
    }

    internal static async Task LockLotsAsync(FarmDbContext db, CancellationToken ct, params Guid?[] lotIds)
    {
        if (!db.Database.IsRelational()) return;

        foreach (var lotId in lotIds.OfType<Guid>().Distinct().Order())
        {
            await db.Database.SqlQuery<Guid>(
                $"SELECT `IdLote` AS `Value` FROM `Lote` WHERE `IdLote` = {lotId.ToString("D")} FOR UPDATE")
                .ToListAsync(ct);
        }
    }

    internal static async Task LockPasturesAsync(FarmDbContext db, CancellationToken ct, params Guid?[] pastureIds)
    {
        if (!db.Database.IsRelational()) return;

        foreach (var pastureId in pastureIds.OfType<Guid>().Distinct().Order())
        {
            await db.Database.SqlQuery<Guid>(
                $"SELECT `IdPotrero` AS `Value` FROM `Potrero` WHERE `IdPotrero` = {pastureId.ToString("D")} FOR UPDATE")
                .ToListAsync(ct);
        }
    }

    internal static string? ValidateDocumentaryFields(MovimientoAnimal movement)
    {
        if (movement.Tipo.Equals("Traslado", StringComparison.OrdinalIgnoreCase) &&
            movement.IdLoteDestino is null && string.IsNullOrWhiteSpace(movement.DestinoExterno))
            return "Indica el destino externo para documentar el traslado.";

        return null;
    }

    internal static async Task LockFeedingTargetsAsync(
        FarmDbContext db, CancellationToken ct, (Guid? Lot, Guid? Animal) previous, (Guid? Lot, Guid? Animal) current)
    {
        await LockLotsAsync(db, ct, previous.Lot, current.Lot);
        foreach (var animalId in new[] { previous.Animal, current.Animal }.OfType<Guid>().Distinct().Order())
            await LockAnimalAsync(db, animalId, ct);
    }

    internal static async Task LockAnimalAsync(FarmDbContext db, Guid animalId, CancellationToken ct)
    {
        if (!db.Database.IsRelational()) return;

        await db.Database.SqlQuery<Guid>(
            $"SELECT `IdAnimal` AS `Value` FROM `Animal` WHERE `IdAnimal` = {animalId.ToString("D")} FOR UPDATE")
            .ToListAsync(ct);
    }

    internal static string? ValidateAnimalLifecycle(Animal animal, DateTime now)
    {
        var state = CanonicalState(animal.Estado);
        if (state is null) return "El estado del animal debe ser Activo, Vendido o Baja.";
        animal.Estado = state;

        if (animal.FechaIngreso == default || animal.FechaIngreso.Date > now.Date ||
            animal.FechaNacimiento?.Date > animal.FechaIngreso.Date)
            return "La fecha de ingreso debe corresponder al período entre el nacimiento y el día de hoy.";

        if (animal.FechaSalida is { } exitDate &&
            (exitDate.Date < animal.FechaIngreso.Date ||
             exitDate.Date > now.Date || !HasExited(animal)))
            return "La fecha de salida debe corresponder a una salida administrativa posterior al ingreso.";

        return null;
    }

    internal static void StageEntry(FarmDbContext db, Animal animal, Guid actor, DateTime now)
    {
        db.MovimientosAnimales.Add(new MovimientoAnimal
        {
            IdAnimal = animal.IdAnimal,
            IdLoteDestino = animal.IdLote,
            IdPotreroDestino = animal.IdPotrero,
            Tipo = "Alta",
            EsTransicionAplicada = true,
            Fecha = animal.FechaIngreso,
            OrigenExterno = ProcedenciaAnimalCatalog.BuildMovementOriginSummary(animal.Procedencia, animal.ProcedenciaDetalle),
            Motivo = "Registro inicial del animal",
            IdAutor = actor,
            CreadoEn = now
        });

        if (ExitType(animal.Estado) is { } exit)
        {
            animal.FechaSalida ??= ApiProblemResults.EnsureUtcDate(now);
            StageExit(db, animal, Position.From(animal), exit, actor, animal.FechaSalida.Value, now);
            animal.IdLote = null;
            animal.IdPotrero = null;
        }
    }

    internal static async Task<string?> StageUpdateAsync(
        FarmDbContext db, Animal animal, Position previous, Guid actor, DateTime now, CancellationToken ct,
        DateTimeOffset? recordedAt = null)
    {
        if (previous.EntryDate.Date != animal.FechaIngreso.Date &&
            await db.MovimientosAnimales.AnyAsync(m => m.IdAnimal == animal.IdAnimal &&
                m.EliminadoEn == null && m.EsTransicionAplicada != false &&
                m.Tipo == "Alta" && m.Fecha.Date == previous.EntryDate.Date, ct))
            return "La fecha de ingreso consta en un alta del expediente y se conserva con su historial.";

        var occurredAt = recordedAt?.UtcDateTime ?? now;
        if (occurredAt < animal.FechaIngreso || occurredAt > now)
        {
            occurredAt = now;
            recordedAt = null;
        }

        var exit = ExitType(animal.Estado);
        var previousExit = ExitType(previous.Status);
        if (exit is not null)
        {
            if (previousExit is not null)
            {
                if (exit != previousExit || animal.FechaSalida != previous.ExitDate ||
                    animal.IdLote != previous.LotId || animal.IdPotrero != previous.PastureId)
                    return "La salida aplicada se conserva en el expediente. Registra un reingreso para volver a asignar el animal.";

                return null;
            }

            animal.FechaSalida ??= ApiProblemResults.EnsureUtcDate(occurredAt);
            var documentedDate = animal.FechaSalida.Value;
            var recordedDay = recordedAt?.Date ?? occurredAt.Date;
            var effectiveDate = documentedDate.Date == recordedDay ? occurredAt : documentedDate;
            var exitError = await ValidateTransitionDateAsync(db, animal, effectiveDate, now, ct);
            if (exitError is not null) return exitError;
            animal.IdLote = null;
            animal.IdPotrero = null;
            StageExit(db, animal, previous, exit, actor, effectiveDate, now);
            return null;
        }

        if (animal.FechaSalida is not null)
            return "Solo una salida administrativa puede conservar fecha de salida.";

        if (previousExit is not null || previous.LotId != animal.IdLote || previous.PastureId != animal.IdPotrero)
        {
            var movementError = await ValidateTransitionDateAsync(db, animal, occurredAt, now, ct);
            if (movementError is not null) return movementError;
        }

        if (previousExit is not null)
        {
            db.MovimientosAnimales.Add(new MovimientoAnimal
            {
                IdAnimal = animal.IdAnimal,
                IdLoteDestino = animal.IdLote,
                IdPotreroDestino = animal.IdPotrero,
                Tipo = "Alta",
                EsTransicionAplicada = true,
                Fecha = occurredAt,
                Motivo = "Reingreso registrado en expediente",
                IdAutor = actor,
                CreadoEn = now
            });
            return null;
        }

        if (previous.LotId != animal.IdLote)
        {
            db.MovimientosAnimales.Add(new MovimientoAnimal
            {
                IdAnimal = animal.IdAnimal,
                IdLoteOrigen = previous.LotId,
                IdLoteDestino = animal.IdLote,
                Tipo = "CambioInterno",
                EsTransicionAplicada = true,
                Fecha = occurredAt,
                Motivo = "Actualización de lote en expediente",
                IdAutor = actor,
                CreadoEn = now
            });
        }

        if (previous.PastureId != animal.IdPotrero)
        {
            db.MovimientosAnimales.Add(FarmDomainValidationService.PastureMovement(
                animal, previous.PastureId, actor, occurredAt));
        }

        return null;
    }

    internal static void StageDeactivation(FarmDbContext db, Animal animal, Guid actor, DateTime now)
    {
        if (ExitType(animal.Estado) is null)
        {
            StageExit(db, animal, Position.From(animal), "Baja", actor, now, now);
            animal.Estado = "Baja";
            animal.FechaSalida = ApiProblemResults.EnsureUtcDate(now);
        }
        animal.IdLote = null;
        animal.IdPotrero = null;
        animal.IdAutor = actor;
    }

    internal static string? ValidateDate(Animal animal, DateTime occurredAt, DateTime now)
    {
        if (occurredAt == default || occurredAt < animal.FechaIngreso || occurredAt > now)
            return "La fecha del movimiento debe estar entre el ingreso del animal y el momento actual.";

        return null;
    }

    internal static IQueryable<MovimientoAnimal> LocationChronology(FarmDbContext db) =>
        db.MovimientosAnimales.Where(m => m.EliminadoEn == null &&
            (m.EsTransicionAplicada == true || m.EsTransicionAplicada == null &&
                (m.Tipo == "Alta" && m.IdLoteDestino != null ||
                 (m.Tipo == "CambioInterno" || m.Tipo == "Cambio interno") &&
                     m.IdLoteDestino != null && m.IdLoteOrigen != m.IdLoteDestino ||
                 m.Tipo == "CambioPotrero" && m.IdPotreroOrigen != m.IdPotreroDestino ||
                 m.Tipo == "Traslado" && db.CambiosServidor.Any(c => c.Entidad == nameof(MovimientoAnimal) &&
                     c.IdRegistro == m.IdMovimiento && c.Operacion == "RetirarAmbito" && c.Version == 1 && c.Antes != null) ||
                 (m.Tipo == "Venta" || m.Tipo == "Baja") && m.IdLoteDestino == null)));

    internal static async Task<string?> ValidateTransitionDateAsync(
        FarmDbContext db, Animal animal, DateTime occurredAt, DateTime now, CancellationToken ct)
    {
        var dateError = ValidateDate(animal, occurredAt, now);
        if (dateError is not null) return dateError;

        if (await LocationChronology(db).AnyAsync(m => m.IdAnimal == animal.IdAnimal && m.Fecha > occurredAt, ct))
            return "El movimiento no puede preceder a una transición ya aplicada.";

        return null;
    }

    internal static async Task<string?> ApplyDeclaredMovementAsync(
        FarmDbContext db, Animal animal, MovimientoAnimal movement, DateTime now, CancellationToken ct)
    {
        var before = Position.From(animal);
        var type = movement.Tipo.ToUpperInvariant();
        var exited = ExitType(animal.Estado) is not null;
        var dateError = ValidateDate(animal, movement.Fecha, now);
        if (dateError is not null) return dateError;
        if (CanonicalState(animal.Estado) is null)
            return "Revisa el estado del expediente antes de registrar un movimiento.";

        if (movement.IdLoteOrigen is { } declaredOrigin && declaredOrigin != before.LotId)
            return "El lote de origen no coincide con la asignación actual del animal.";

        if (exited && type != "ALTA")
            return "El animal ya salió del inventario. Registra su reingreso antes de moverlo.";

        if (type is "CAMBIOINTERNO" or "CAMBIO INTERNO" ||
            type == "TRASLADO" && movement.IdLoteDestino.HasValue)
        {
            if (movement.IdLoteDestino is null || movement.IdLoteDestino == before.LotId)
                return "Selecciona un lote de destino distinto al lote actual.";
        }
        var documentaryError = ValidateDocumentaryFields(movement);
        if (documentaryError is not null) return documentaryError;

        if (type is "VENTA" or "BAJA" && movement.IdLoteDestino.HasValue)
            return "Una salida administrativa no admite un lote de destino.";

        if (type == "BAJA" && string.IsNullOrWhiteSpace(movement.Motivo) ||
            type == "VENTA" && string.IsNullOrWhiteSpace(movement.Motivo) && string.IsNullOrWhiteSpace(movement.DestinoExterno))
            return "Documenta el motivo de la baja o el motivo o destinatario de la venta.";

        if (type == "ALTA" && !exited && before.LotId.HasValue &&
            movement.IdLoteDestino is { } entryLot && entryLot != before.LotId)
            return "Registra el cambio de lote del animal que ya se encuentra en el inventario.";

        var applied = type switch
        {
            "ALTA" => exited || movement.IdLoteDestino is not null && before.LotId is null,
            "TRASLADO" => movement.IdLoteDestino is not null,
            _ => true
        };

        movement.EsTransicionAplicada = applied;
        if (!applied) return null;

        dateError = await ValidateTransitionDateAsync(db, animal, movement.Fecha, now, ct);
        if (dateError is not null) return dateError;

        movement.IdLoteOrigen = animal.IdLote;
        if (type is "VENTA" or "BAJA")
        {
            movement.IdPotreroOrigen = animal.IdPotrero;
            animal.IdLote = null;
            animal.IdPotrero = null;
            animal.Estado = type == "VENTA" ? "Vendido" : "Baja";
            animal.FechaSalida = ApiProblemResults.EnsureUtcDate(movement.Fecha);
        }
        else
        {
            animal.IdLote = movement.IdLoteDestino ?? (exited ? null : animal.IdLote);
            if (type == "ALTA")
            {
                animal.Estado = "Activo";
                animal.FechaSalida = null;
            }
        }

        animal.IdAutor = movement.IdAutor;
        animal.VersionRegistro++;
        return null;
    }

    private static void StageExit(
        FarmDbContext db, Animal animal, Position previous, string type, Guid actor, DateTime date, DateTime now)
    {
        db.MovimientosAnimales.Add(new MovimientoAnimal
        {
            IdAnimal = animal.IdAnimal,
            IdLoteOrigen = previous.LotId,
            IdPotreroOrigen = previous.PastureId,
            Tipo = type,
            EsTransicionAplicada = true,
            Fecha = date,
            Motivo = "Salida registrada en expediente",
            IdAutor = actor,
            CreadoEn = now
        });
    }

    internal static bool HasExited(Animal animal) => ExitType(animal.Estado) is not null;
    internal static bool IsActive(Animal animal) => CanonicalState(animal.Estado) == "Activo";

    internal static string? CanonicalState(string? state) => state?.Trim().ToUpperInvariant() switch
    {
        "ACTIVO" => "Activo",
        "VENDIDO" or "VENTA" => "Vendido",
        "BAJA" => "Baja",
        _ => null
    };

    private static string? ExitType(string? state) => CanonicalState(state) switch
    {
        "Vendido" => "Venta",
        "Baja" => "Baja",
        _ => null
    };
}
