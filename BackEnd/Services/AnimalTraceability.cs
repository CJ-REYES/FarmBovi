using FarmBovi.Api.Controllers;
using FarmBovi.Api.Data;
using FarmBovi.Api.Models;

namespace FarmBovi.Api.Services;

internal static class AnimalTraceability
{
    internal readonly record struct Position(Guid? LotId, Guid? PastureId, string Status)
    {
        public static Position From(Animal animal) => new(animal.IdLote, animal.IdPotrero, animal.Estado);
    }

    internal static void StageEntry(FarmDbContext db, Animal animal, Guid actor, DateTime now)
    {
        db.MovimientosAnimales.Add(new MovimientoAnimal
        {
            IdAnimal = animal.IdAnimal,
            IdLoteDestino = animal.IdLote,
            IdPotreroDestino = animal.IdPotrero,
            Tipo = "Alta",
            Fecha = animal.FechaIngreso,
            OrigenExterno = ProcedenciaAnimalCatalog.BuildMovementOriginSummary(animal.Procedencia, animal.ProcedenciaDetalle),
            Motivo = "Registro inicial del animal",
            IdAutor = actor,
            CreadoEn = now
        });
    }

    internal static void StageUpdate(
        FarmDbContext db, Animal animal, Position previous, Guid actor, DateTime now, DateTimeOffset? recordedAt = null)
    {
        var occurredAt = recordedAt?.UtcDateTime ?? now;
        if (occurredAt < animal.FechaIngreso || occurredAt > now)
        {
            occurredAt = now;
            recordedAt = null;
        }

        var exit = ExitType(animal.Estado);
        if (exit is not null && exit != ExitType(previous.Status))
        {
            animal.FechaSalida ??= ApiProblemResults.EnsureUtcDate(occurredAt);
            var documentedDate = animal.FechaSalida.Value;
            var recordedDay = recordedAt?.Date ?? occurredAt.Date;
            StageExit(db, animal, previous, exit, actor, documentedDate.Date == recordedDay ? occurredAt : documentedDate, now);
            return;
        }

        if (exit is not null) return;

        if (previous.LotId != animal.IdLote)
        {
            db.MovimientosAnimales.Add(new MovimientoAnimal
            {
                IdAnimal = animal.IdAnimal,
                IdLoteOrigen = previous.LotId,
                IdLoteDestino = animal.IdLote,
                Tipo = "CambioInterno",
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
    }

    internal static void StageDeactivation(FarmDbContext db, Animal animal, Guid actor, DateTime now)
    {
        if (ExitType(animal.Estado) is null)
            StageExit(db, animal, Position.From(animal), "Baja", actor, now, now);
    }

    internal static void ApplyDeclaredMovement(Animal animal, MovimientoAnimal movement)
    {
        var before = Position.From(animal);
        var previousExitDate = animal.FechaSalida;
        switch (movement.Tipo.Trim().ToUpperInvariant())
        {
            case "ALTA":
                animal.Estado = "Activo";
                animal.FechaSalida = null;
                if (movement.IdLoteDestino.HasValue)
                    animal.IdLote = movement.IdLoteDestino;
                break;
            case "CAMBIOINTERNO":
            case "CAMBIO INTERNO":
                if (movement.IdLoteDestino.HasValue)
                    animal.IdLote = movement.IdLoteDestino;
                break;
            case "VENTA":
            case "BAJA":
                movement.IdLoteOrigen ??= animal.IdLote;
                movement.IdPotreroOrigen = animal.IdPotrero;
                animal.IdLote = null;
                animal.IdPotrero = null;
                animal.Estado = movement.Tipo.Equals("Venta", StringComparison.OrdinalIgnoreCase) ? "Vendido" : "Baja";
                animal.FechaSalida = ApiProblemResults.EnsureUtcDate(movement.Fecha);
                break;
        }

        if (before != Position.From(animal) || previousExitDate != animal.FechaSalida)
            animal.VersionRegistro++;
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
            Fecha = date,
            Motivo = "Salida registrada en expediente",
            IdAutor = actor,
            CreadoEn = now
        });
    }

    private static string? ExitType(string? state) => state?.Trim().ToUpperInvariant() switch
    {
        "VENDIDO" or "VENTA" => "Venta",
        "BAJA" => "Baja",
        _ => null
    };
}
