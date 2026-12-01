using System.Globalization;
using System.Text.Json;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Controllers;

public sealed partial class SincronizacionController
{
    private static readonly IReadOnlyDictionary<string, string[]> PullServerEntitiesByClientEntity =
        new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase)
        {
            ["ranches"] = [nameof(Rancho)],
            ["cattle"] = [nameof(Animal)],
            ["lots"] = [nameof(Lote)],
            ["pastures"] = [nameof(Potrero)],
            ["genealogy"] = [nameof(GenealogiaAnimal)],
            ["weighings"] = [nameof(Pesaje)],
            ["healthRecords"] = [nameof(EventoSanitario)],
            ["treatments"] = [nameof(Tratamiento)],
            ["feedingRecords"] = [nameof(Alimentacion)],
            ["reproductionRecords"] = [nameof(EventoReproductivo)],
            ["movements"] = [nameof(MovimientoAnimal)],
            ["alerts"] = [nameof(Recordatorio)]
        };

    private static readonly string[] PullUpsertOperations = ["Crear", "Actualizar", "CREATE", "UPDATE", "UPSERT"];
    private static readonly string[] PullDeleteOperations = ["Eliminar", "DELETE"];

    /// <summary>
    /// Descarga incremental Pull paginada mediante cursor opaco (<c>cursorOpaco</c>)
    /// y aislada estrictamente por rancho autorizado (<c>idRancho</c>).
    /// </summary>
    [HttpGet("cambios")]
    [ProducesResponseType(typeof(CambiosPullResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(PullErrorResponse), StatusCodes.Status422UnprocessableEntity)]
    public async Task<ActionResult<CambiosPullResponse>> GetCambios(
        [FromQuery] string? entidad,
        [FromQuery] Guid? idRancho = null,
        [FromQuery] string? cursorOpaco = null,
        [FromQuery] int limite = 100,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(entidad) ||
            !PullServerEntitiesByClientEntity.TryGetValue(entidad, out var serverEntities))
        {
            return this.ValidationError(
                "La entidad no tiene sincronización Pull configurada.",
                nameof(entidad));
        }

        var (idUsuario, authError) = await ValidateAuthenticatedUserAsync(ct);
        if (authError is not null)
            return new ActionResult<CambiosPullResponse>(authError);

        var requestedRanchId = idRancho.GetValueOrDefault();
        if (idRancho.HasValue && requestedRanchId == Guid.Empty)
        {
            return this.ValidationError(
                "El identificador del rancho (idRancho) no puede ser un UUID vacío.",
                nameof(idRancho));
        }

        if (requestedRanchId == Guid.Empty)
        {
            var access = new RanchAccessService(db);
            var activeRanchIds = await access.ActiveRanchIds(idUsuario)
                .Distinct()
                .OrderBy(id => id)
                .Take(2)
                .ToListAsync(ct);

            if (activeRanchIds.Count == 0)
            {
                return Ok(new CambiosPullResponse(
                    entidad,
                    Array.Empty<CambioPullResponse>(),
                    null,
                    false,
                    DateTime.UtcNow));
            }

            if (activeRanchIds.Count > 1)
            {
                return this.ValidationError(
                    "Indica idRancho cuando el usuario tenga varios ranchos activos.",
                    nameof(idRancho));
            }

            requestedRanchId = activeRanchIds[0];
        }

        var ranchError = await ValidateRanchMembershipAsync(idUsuario, requestedRanchId, ct);
        if (ranchError is not null)
            return new ActionResult<CambiosPullResponse>(ranchError);

        if (limite is < 1 or > 500)
            limite = Math.Clamp(limite, 1, 500);

        DateTime? fechaCursor = null;
        Guid idCursor = Guid.Empty;
        if (!string.IsNullOrWhiteSpace(cursorOpaco))
        {
            if (!SyncCursorCodec.TryDecode(cursorOpaco, out var decodedFecha, out idCursor))
                return this.ValidationError("El cursor opaco (cursorOpaco) no es válido.", nameof(cursorOpaco));
            fechaCursor = decodedFecha;
        }

        var query = db.CambiosServidor.AsNoTracking()
            .Where(c => c.IdRancho == requestedRanchId && serverEntities.Contains(c.Entidad));
        if (fechaCursor.HasValue)
        {
            var fecha = fechaCursor.Value;
            query = query.Where(c => c.OcurrioEn > fecha ||
                                     (c.OcurrioEn == fecha && c.IdCambio.CompareTo(idCursor) > 0));
        }

        var page = await query.OrderBy(c => c.OcurrioEn).ThenBy(c => c.IdCambio)
            .Take(limite + 1).ToListAsync(ct);
        var hasMore = page.Count > limite;
        if (hasMore)
            page.RemoveAt(limite);

        // Se procesa en orden; ante el primer cambio que no puede construirse se corta la página
        // para que el cursor nunca avance más allá de un registro no entregado.
        var cambios = new List<CambioPullResponse>(page.Count);
        CambioServidor? lastProcessed = null;
        foreach (var change in page)
        {
            var (pullChange, error) = await ToPullChangeAsync(entidad, requestedRanchId, change, ct);
            if (error is not null)
            {
                if (cambios.Count == 0)
                {
                    return UnprocessableEntity(new PullErrorResponse(
                        error.Value.Codigo,
                        error.Value.Mensaje,
                        entidad,
                        change.IdCambio,
                        change.Entidad,
                        change.IdRegistro,
                        cursorOpaco));
                }

                hasMore = true;
                break;
            }

            if (pullChange is not null)
                cambios.Add(pullChange);
            lastProcessed = change;
        }

        var nextCursor = lastProcessed is not null
            ? SyncCursorCodec.Encode(lastProcessed.OcurrioEn, lastProcessed.IdCambio)
            : cursorOpaco;

        return Ok(new CambiosPullResponse(
            entidad,
            cambios,
            nextCursor,
            hasMore,
            DateTime.UtcNow));
    }

    private async Task<(CambioPullResponse? Change, (string Codigo, string Mensaje)? Error)> ToPullChangeAsync(
        string clientEntity,
        Guid ranchId,
        CambioServidor change,
        CancellationToken ct)
    {
        if (change.Operacion == "RetirarAmbito")
        {
            return (new CambioPullResponse(
                change.IdRegistro, null, "DELETE", change.Version, null, false,
                DateTime.SpecifyKind(change.OcurrioEn, DateTimeKind.Utc), RetiradoDelRancho: true), null);
        }

        var deleted = PullDeleteOperations.Contains(change.Operacion, StringComparer.OrdinalIgnoreCase);
        if (!deleted && !PullUpsertOperations.Contains(change.Operacion, StringComparer.OrdinalIgnoreCase))
            return (null, ("OPERACION_DESCONOCIDA", $"La operación '{change.Operacion}' no se puede sincronizar."));

        if (await ResolveSyncRecordRanchAsync(change.Entidad, change.IdRegistro, ct) is { } currentRanch &&
            currentRanch != ranchId)
        {
            // Consumir la entrada sin emitir datos ni versiones de un registro de otro ámbito.
            return (null, null);
        }

        JsonElement? data = null;
        if (deleted)
        {
            if (string.Equals(change.Entidad, nameof(MovimientoAnimal), StringComparison.OrdinalIgnoreCase))
            {
                var movement = await (from m in db.MovimientosAnimales.AsNoTracking()
                                      join a in db.Animales.AsNoTracking() on m.IdAnimal equals a.IdAnimal
                                      where m.IdMovimiento == change.IdRegistro && a.IdRancho == ranchId &&
                                            m.VersionRegistro == change.Version && m.EliminadoEn != null
                                      select new
                                      {
                                          m.IdAnimal, m.IdLoteOrigen, m.IdLoteDestino, m.Tipo, m.Fecha,
                                          m.CreadoEn, m.EsTransicionAplicada
                                      }).FirstOrDefaultAsync(ct);
                if (movement is not null)
                {
                    // El historial offline necesita el límite efectivo, incluso si nunca descargó el alta de la fila.
                    data = JsonSerializer.SerializeToElement(new
                    {
                        ranchId,
                        cattleId = movement.IdAnimal,
                        origenLotId = movement.IdLoteOrigen,
                        destinoLotId = movement.IdLoteDestino,
                        tipo = movement.Tipo,
                        fecha = ApiProblemResults.EnsureUtc(movement.Fecha),
                        createdAt = ApiProblemResults.EnsureUtc(movement.CreadoEn),
                        esTransicionAplicada = movement.EsTransicionAplicada
                    });
                }
            }
            else if (string.Equals(change.Entidad, nameof(Pesaje), StringComparison.OrdinalIgnoreCase))
            {
                var weighingAnimal = await (from pesaje in db.Pesajes.AsNoTracking()
                                            join animal in db.Animales.AsNoTracking()
                                                on pesaje.IdAnimal equals animal.IdAnimal into animalGroup
                                            from animal in animalGroup.DefaultIfEmpty()
                                            where pesaje.IdPesaje == change.IdRegistro
                                            select new
                                            {
                                                pesaje.IdAnimal,
                                                AnimalRanchId = animal != null ? (Guid?)animal.IdRancho : null
                                            }).FirstOrDefaultAsync(ct);

                if (weighingAnimal is not null && weighingAnimal.AnimalRanchId != ranchId)
                {
                    return (null, ("REFERENCIA_INEXISTENTE",
                        $"El animal {weighingAnimal.IdAnimal} del pesaje no pertenece al rancho solicitado."));
                }
            }
            else if (string.Equals(change.Entidad, nameof(GenealogiaAnimal), StringComparison.OrdinalIgnoreCase))
            {
                var genealogyAnimal = await (from gen in db.GenealogiasAnimales.AsNoTracking()
                                             join animal in db.Animales.AsNoTracking()
                                                 on gen.IdAnimal equals animal.IdAnimal into animalGroup
                                             from animal in animalGroup.DefaultIfEmpty()
                                             where gen.IdGenealogia == change.IdRegistro
                                             select new
                                             {
                                                 gen.IdAnimal,
                                                 AnimalRanchId = animal != null ? (Guid?)animal.IdRancho : null
                                             }).FirstOrDefaultAsync(ct);

                if (genealogyAnimal is not null && genealogyAnimal.AnimalRanchId != ranchId)
                {
                    return (null, ("REFERENCIA_INEXISTENTE",
                        $"El animal {genealogyAnimal.IdAnimal} de la genealogía no pertenece al rancho solicitado."));
                }
            }
            else if (string.Equals(change.Entidad, nameof(EventoReproductivo), StringComparison.OrdinalIgnoreCase))
            {
                var reproAnimal = await (from er in db.EventosReproductivos.AsNoTracking()
                                         join animal in db.Animales.AsNoTracking()
                                             on er.IdAnimal equals animal.IdAnimal into animalGroup
                                         from animal in animalGroup.DefaultIfEmpty()
                                         where er.IdEventoReproductivo == change.IdRegistro
                                         select new
                                         {
                                             er.IdAnimal,
                                             AnimalRanchId = animal != null ? (Guid?)animal.IdRancho : null
                                         }).FirstOrDefaultAsync(ct);

                if (reproAnimal is not null && reproAnimal.AnimalRanchId != ranchId)
                {
                    return (null, ("REFERENCIA_INEXISTENTE",
                        $"El animal {reproAnimal.IdAnimal} del evento reproductivo no pertenece al rancho solicitado."));
                }
            }
        }
        else
        {
            try
            {
                (JsonElement? mapped, (string Codigo, string Mensaje)? error) =
                    string.Equals(clientEntity, "treatments", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(change.Entidad, nameof(Tratamiento), StringComparison.OrdinalIgnoreCase)
                        ? await MapTreatmentDataAsync(change.Datos, ranchId, ct)
                        : string.Equals(clientEntity, "weighings", StringComparison.OrdinalIgnoreCase) ||
                          string.Equals(change.Entidad, nameof(Pesaje), StringComparison.OrdinalIgnoreCase)
                            ? await MapWeighingDataAsync(change.Datos, ranchId, ct)
                            : string.Equals(clientEntity, "genealogy", StringComparison.OrdinalIgnoreCase) ||
                              string.Equals(change.Entidad, nameof(GenealogiaAnimal), StringComparison.OrdinalIgnoreCase)
                                ? await MapGenealogyDataAsync(change.Datos, ranchId, ct)
                                : string.Equals(clientEntity, "reproductionRecords", StringComparison.OrdinalIgnoreCase) ||
                                  string.Equals(change.Entidad, nameof(EventoReproductivo), StringComparison.OrdinalIgnoreCase)
                                    ? await MapReproductionDataAsync(change.Datos, ranchId, ct)
                                    : MapPullData(clientEntity, change.Datos, ranchId);
                if (error is not null)
                    return (null, error);
                data = mapped;
            }
            catch (JsonException)
            {
                return (null, ("DATOS_INVALIDOS", "La instantánea del cambio no es JSON válido."));
            }
        }

        return (new CambioPullResponse(
            change.IdRegistro,
            null,
            deleted ? "DELETE" : "UPSERT",
            change.Version,
            data,
            deleted,
            DateTime.SpecifyKind(change.OcurrioEn, DateTimeKind.Utc),
            change.IdOperacion), null);
    }

    private async Task<(JsonElement? Data, (string Codigo, string Mensaje)? Error)> MapTreatmentDataAsync(
        string? rawJson, Guid ranchId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(rawJson))
            return (null, ("DATOS_INCOMPLETOS", "El tratamiento no tiene instantánea de datos."));

        using var document = JsonDocument.Parse(rawJson);
        var source = document.RootElement;
        if (source.ValueKind != JsonValueKind.Object ||
            !PullTryGetProperty(source, "IdEventoSanitario", out var eventIdValue) ||
            eventIdValue.ValueKind != JsonValueKind.String ||
            !Guid.TryParse(eventIdValue.GetString(), out var eventId) || eventId == Guid.Empty)
            return (null, ("DATOS_INCOMPLETOS", "El tratamiento no indica un idEventoSanitario válido."));

        var animalId = await (from healthEvent in db.EventosSanitarios.AsNoTracking()
                              join animal in db.Animales.AsNoTracking()
                                  on healthEvent.IdAnimal equals animal.IdAnimal
                              where healthEvent.IdEventoSanitario == eventId &&
                                    animal.IdRancho == ranchId
                              select (Guid?)animal.IdAnimal).FirstOrDefaultAsync(ct);
        if (animalId is null)
            return (null, ("REFERENCIA_INEXISTENTE",
                $"El evento sanitario {eventId} del tratamiento no existe en el rancho solicitado."));

        var producto = PullTryGetStringAny(source, "Producto", "producto") ?? "Tratamiento";
        var dosis = PullTryGetDecimalAny(source, out var dosisDecimal, "Dosis", "dosis") ? dosisDecimal : 0m;
        var unidad = PullTryGetStringAny(source, "UnidadDosis", "unidadDosis") ?? string.Empty;
        var fechaInicio = PullTryGetStringAny(source, "FechaInicio", "fechaInicio");
        if (string.IsNullOrWhiteSpace(fechaInicio))
            return (null, ("DATOS_INCOMPLETOS", "El tratamiento no tiene fechaInicio."));

        var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["idEventoSanitario"] = eventId,
            ["eventoSanitarioId"] = eventId,
            ["idAnimal"] = animalId.Value,
            ["cattleId"] = animalId.Value,
            ["ranchId"] = ranchId,
            ["producto"] = producto,
            ["dosis"] = dosis,
            ["unidadDosis"] = unidad,
            ["frecuencia"] = PullTryGetStringAny(source, "Frecuencia", "frecuencia") ?? "Según indicación",
            ["fechaInicio"] = fechaInicio,
            ["responsable"] = PullTryGetStringAny(source, "Responsable", "responsable") ?? "No especificado",
            ["estado"] = PullTryGetStringAny(source, "Estado", "estado") ?? "Pendiente"
        };

        if (PullTryGetPropertyAny(source, out var viaProp, "ViaAdministracion", "viaAdministracion"))
            payload["viaAdministracion"] = viaProp.ValueKind == JsonValueKind.Null ? null : viaProp.GetString();

        if (PullTryGetPropertyAny(source, out var finProp, "FechaFin", "fechaFin"))
            payload["fechaFin"] = finProp.ValueKind == JsonValueKind.Null ? null : finProp.GetString();

        if (PullTryGetPropertyAny(source, out var prescProp, "PrescripcionUri", "prescripcionUri"))
            payload["prescripcionUri"] = prescProp.ValueKind == JsonValueKind.Null ? null : prescProp.GetString();

        var createdAt = PullTryGetStringAny(source, "CreadoEn", "createdAt", "fechaCreacion");
        if (!string.IsNullOrWhiteSpace(createdAt))
            payload["createdAt"] = createdAt;

        return (JsonSerializer.SerializeToElement(payload), null);
    }

    private async Task<(JsonElement? Data, (string Codigo, string Mensaje)? Error)> MapWeighingDataAsync(
        string? rawJson, Guid ranchId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(rawJson))
            return (null, ("DATOS_INCOMPLETOS", "El pesaje no tiene instantánea de datos."));

        using var document = JsonDocument.Parse(rawJson);
        var source = document.RootElement;
        if (source.ValueKind != JsonValueKind.Object)
            return (null, ("DATOS_INVALIDOS", "La instantánea del pesaje debe ser un objeto JSON."));

        var rawAnimalId = PullTryGetStringAny(source, "IdAnimal", "idAnimal", "cattleId", "animalId");
        if (!Guid.TryParse(rawAnimalId, out var animalId) || animalId == Guid.Empty)
            return (null, ("DATOS_INCOMPLETOS", "El pesaje no indica un idAnimal válido."));

        var animalBelongsToRanch = await db.Animales.AsNoTracking()
            .AnyAsync(a => a.IdAnimal == animalId && a.IdRancho == ranchId, ct);
        if (!animalBelongsToRanch)
            return (null, ("REFERENCIA_INEXISTENTE",
                $"El animal {animalId} del pesaje no existe en el rancho solicitado."));

        var origenPesaje = PullTryGetStringAny(source, "OrigenPesaje", "origenPesaje") ?? Pesaje.OrigenManual;
        var hasReal = PullTryGetDecimalAny(source, out var pesoRealKg, "PesoRealKg", "pesoRealKg", "peso");
        var hasEstimate = PullTryGetDecimalAny(source, out var pesoEstimadoKg, "PesoEstimadoKg", "pesoEstimadoKg");
        var hasUnverified = PullTryGetDecimalAny(source, out var pesoNoConfirmadoKg, "PesoOrigenNoConfirmadoKg", "pesoOrigenNoConfirmadoKg");
        var fuenteBascula = PullTryGetStringAny(source, "FuenteBascula", "fuenteBascula");
        var observaciones = PullTryGetStringAny(source, "Observaciones", "observaciones");

        // Las instantáneas publicadas antes de la migración tenían un solo campo para los tres orígenes.
        if (hasReal && !hasEstimate && !hasUnverified)
        {
            if (origenPesaje == Pesaje.OrigenBoviScale)
            {
                pesoEstimadoKg = pesoRealKg;
                hasEstimate = true;
                hasReal = false;
            }
            else if (origenPesaje != Pesaje.OrigenManual ||
                Pesaje.TieneIndiciosHistoricosBoviScale(fuenteBascula, observaciones))
            {
                origenPesaje = Pesaje.OrigenHistorico;
                pesoNoConfirmadoKg = pesoRealKg;
                hasUnverified = true;
                hasReal = false;
            }
        }

        var validWeight = origenPesaje switch
        {
            Pesaje.OrigenManual => hasReal && pesoRealKg > 0 && !hasEstimate && !hasUnverified,
            Pesaje.OrigenBoviScale => hasEstimate && pesoEstimadoKg > 0 && !hasReal && !hasUnverified,
            Pesaje.OrigenHistorico => hasUnverified && pesoNoConfirmadoKg > 0 && !hasReal && !hasEstimate,
            _ => false
        };
        if (!validWeight)
            return (null, ("DATOS_INVALIDOS", "El peso debe ser positivo y corresponder a su origen."));

        var fecha = PullTryGetStringAny(source, "Fecha", "fecha", "date");
        if (string.IsNullOrWhiteSpace(fecha))
            return (null, ("DATOS_INCOMPLETOS", "El pesaje no tiene fecha."));

        var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ranchId"] = ranchId,
            ["idAnimal"] = animalId,
            ["cattleId"] = animalId,
            ["pesoRealKg"] = hasReal ? pesoRealKg : null,
            ["pesoEstimadoKg"] = hasEstimate ? pesoEstimadoKg : null,
            ["pesoOrigenNoConfirmadoKg"] = hasUnverified ? pesoNoConfirmadoKg : null,
            ["fecha"] = fecha,
            ["origenPesaje"] = origenPesaje
        };
        if (hasReal) payload["peso"] = pesoRealKg;

        if (!string.IsNullOrWhiteSpace(fuenteBascula))
            payload["fuenteBascula"] = fuenteBascula;

        var responsable = PullTryGetStringAny(source, "Responsable", "responsable");
        if (!string.IsNullOrWhiteSpace(responsable))
            payload["responsable"] = responsable;

        if (PullTryGetPropertyAny(source, out var obsProp, "Observaciones", "observaciones"))
        {
            payload["observaciones"] = obsProp.ValueKind == JsonValueKind.Null
                ? null
                : obsProp.ValueKind == JsonValueKind.String
                    ? obsProp.GetString()
                    : obsProp.ToString();
        }

        var idSolicitud = PullTryGetStringAny(source, "IdSolicitud", "idSolicitud", "sourceAnalysisJobId");
        if (!string.IsNullOrWhiteSpace(idSolicitud))
        {
            payload["idSolicitud"] = idSolicitud;
            payload["sourceAnalysisJobId"] = idSolicitud;
        }

        var idArchivo = PullTryGetStringAny(source, "IdArchivoMultimedia", "idArchivoMultimedia", "sourceMediaId");
        if (!string.IsNullOrWhiteSpace(idArchivo))
        {
            payload["idArchivoMultimedia"] = idArchivo;
            payload["sourceMediaId"] = idArchivo;
        }

        if (PullTryGetDecimalAny(source, out var confianzaModelo, "ConfianzaModelo", "confianzaModelo"))
            payload["confianzaModelo"] = confianzaModelo;

        var versionModelo = PullTryGetStringAny(source, "VersionModelo", "versionModelo");
        if (!string.IsNullOrWhiteSpace(versionModelo))
            payload["versionModelo"] = versionModelo;

        var createdAt = PullTryGetStringAny(source, "CreadoEn", "createdAt", "fechaCreacion");
        if (!string.IsNullOrWhiteSpace(createdAt))
            payload["createdAt"] = createdAt;

        return (JsonSerializer.SerializeToElement(payload), null);
    }

    private async Task<(JsonElement? Data, (string Codigo, string Mensaje)? Error)> MapGenealogyDataAsync(
        string? rawJson, Guid ranchId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(rawJson))
            return (null, ("DATOS_INCOMPLETOS", "La genealogía no tiene instantánea de datos."));

        using var document = JsonDocument.Parse(rawJson);
        var source = document.RootElement;
        if (source.ValueKind != JsonValueKind.Object)
            return (null, ("DATOS_INVALIDOS", "La instantánea de genealogía debe ser un objeto JSON."));

        var rawAnimalId = PullTryGetStringAny(source, "IdAnimal", "idAnimal", "cattleId", "animalId");
        if (!Guid.TryParse(rawAnimalId, out var animalId) || animalId == Guid.Empty)
            return (null, ("DATOS_INCOMPLETOS", "La genealogía no indica un idAnimal válido."));

        var animalBelongsToRanch = await db.Animales.AsNoTracking()
            .AnyAsync(a => a.IdAnimal == animalId && a.IdRancho == ranchId, ct);
        if (!animalBelongsToRanch)
            return (null, ("REFERENCIA_INEXISTENTE",
                $"El animal {animalId} de la genealogía no existe en el rancho solicitado."));

        Guid? padreId = null;
        var rawPadreId = PullTryGetStringAny(source, "IdPadre", "idPadre", "padreId", "fatherId");
        if (!string.IsNullOrWhiteSpace(rawPadreId))
        {
            if (!Guid.TryParse(rawPadreId, out var parsedPadre) || parsedPadre == Guid.Empty)
                return (null, ("DATOS_INVALIDOS", "El identificador idPadre de la genealogía no es válido."));
            padreId = parsedPadre;
        }

        Guid? madreId = null;
        var rawMadreId = PullTryGetStringAny(source, "IdMadre", "idMadre", "madreId", "motherId");
        if (!string.IsNullOrWhiteSpace(rawMadreId))
        {
            if (!Guid.TryParse(rawMadreId, out var parsedMadre) || parsedMadre == Guid.Empty)
                return (null, ("DATOS_INVALIDOS", "El identificador idMadre de la genealogía no es válido."));
            madreId = parsedMadre;
        }

        if (!padreId.HasValue && !madreId.HasValue)
            return (null, ("DATOS_INCOMPLETOS", "La genealogía debe indicar al menos idPadre o idMadre."));

        if (padreId == animalId || madreId == animalId)
            return (null, ("DATOS_INVALIDOS", "Un animal no puede ser su propio padre o madre."));

        if (padreId.HasValue && padreId == madreId)
            return (null, ("DATOS_INVALIDOS", "El padre y la madre no pueden ser el mismo animal."));

        if (padreId is { } pId)
        {
            var padreBelongsToRanch = await db.Animales.AsNoTracking()
                .AnyAsync(a => a.IdAnimal == pId && a.IdRancho == ranchId, ct);
            if (!padreBelongsToRanch)
                return (null, ("REFERENCIA_INEXISTENTE",
                    $"El padre {pId} de la genealogía no existe en el rancho solicitado."));
        }

        if (madreId is { } mId)
        {
            var madreBelongsToRanch = await db.Animales.AsNoTracking()
                .AnyAsync(a => a.IdAnimal == mId && a.IdRancho == ranchId, ct);
            if (!madreBelongsToRanch)
                return (null, ("REFERENCIA_INEXISTENTE",
                    $"La madre {mId} de la genealogía no existe en el rancho solicitado."));
        }

        var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ranchId"] = ranchId,
            ["idAnimal"] = animalId,
            ["cattleId"] = animalId,
            ["idPadre"] = padreId,
            ["padreId"] = padreId,
            ["idMadre"] = madreId,
            ["madreId"] = madreId,
            ["fuentePadre"] = padreId is null ? null : PullTryGetStringAny(source, "FuentePadre", "fuentePadre"),
            ["observacionesPadre"] = padreId is null ? null : PullTryGetStringAny(source, "ObservacionesPadre", "observacionesPadre"),
            ["fuenteMadre"] = madreId is null ? null : PullTryGetStringAny(source, "FuenteMadre", "fuenteMadre"),
            ["observacionesMadre"] = madreId is null ? null : PullTryGetStringAny(source, "ObservacionesMadre", "observacionesMadre"),
            ["idAutor"] = PullTryGetStringAny(source, "IdAutor", "idAutor")
        };

        if (PullTryGetPropertyAny(source, out var obsProp, "Observaciones", "observaciones"))
        {
            payload["observaciones"] = obsProp.ValueKind == JsonValueKind.Null
                ? null
                : obsProp.ValueKind == JsonValueKind.String
                    ? obsProp.GetString()
                    : obsProp.ToString();
        }
        else
        {
            payload["observaciones"] = null;
        }

        var createdAt = PullTryGetStringAny(source, "CreadoEn", "createdAt", "fechaCreacion");
        if (!string.IsNullOrWhiteSpace(createdAt))
            payload["createdAt"] = createdAt;

        return (JsonSerializer.SerializeToElement(payload), null);
    }

    private async Task<(JsonElement? Data, (string Codigo, string Mensaje)? Error)> MapReproductionDataAsync(
        string? rawJson, Guid ranchId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(rawJson))
            return (null, ("DATOS_INCOMPLETOS", "El evento reproductivo no tiene instantánea de datos."));

        using var document = JsonDocument.Parse(rawJson);
        var source = document.RootElement;
        if (source.ValueKind != JsonValueKind.Object)
            return (null, ("DATOS_INVALIDOS", "La instantánea del evento reproductivo debe ser un objeto JSON."));

        var rawAnimalId = PullTryGetStringAny(source, "IdAnimal", "idAnimal", "cattleId", "animalId");
        if (!Guid.TryParse(rawAnimalId, out var animalId) || animalId == Guid.Empty)
            return (null, ("DATOS_INCOMPLETOS", "El evento reproductivo no indica un idAnimal válido."));

        var animalBelongsToRanch = await db.Animales.AsNoTracking()
            .AnyAsync(a => a.IdAnimal == animalId && a.IdRancho == ranchId, ct);
        if (!animalBelongsToRanch)
            return (null, ("REFERENCIA_INEXISTENTE",
                $"El animal {animalId} del evento reproductivo no existe en el rancho solicitado."));

        Guid? sementalId = null;
        var rawSementalId = PullTryGetStringAny(source, "IdSemental", "idSemental", "sireId");
        if (!string.IsNullOrWhiteSpace(rawSementalId))
        {
            if (!Guid.TryParse(rawSementalId, out var parsedSemental) || parsedSemental == Guid.Empty)
                return (null, ("DATOS_INVALIDOS", "El identificador idSemental no es válido."));
            var sementalBelongs = await db.Animales.AsNoTracking()
                .AnyAsync(a => a.IdAnimal == parsedSemental && a.IdRancho == ranchId, ct);
            if (!sementalBelongs)
                return (null, ("REFERENCIA_INEXISTENTE",
                    $"El semental {parsedSemental} del evento reproductivo no existe en el rancho solicitado."));
            sementalId = parsedSemental;
        }

        var tipo = PullTryGetStringAny(source, "Tipo", "tipo", "evento", "event");
        if (string.IsNullOrWhiteSpace(tipo))
            return (null, ("DATOS_INCOMPLETOS", "El evento reproductivo no indica tipo."));

        var fecha = PullTryGetStringAny(source, "Fecha", "fecha", "date");
        if (string.IsNullOrWhiteSpace(fecha))
            return (null, ("DATOS_INCOMPLETOS", "El evento reproductivo no indica fecha."));

        var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ranchId"] = ranchId,
            ["idAnimal"] = animalId,
            ["cattleId"] = animalId,
            ["idSemental"] = sementalId,
            ["tipo"] = tipo,
            ["evento"] = tipo,
            ["fecha"] = fecha
        };

        payload["resultado"] = PullTryGetPropertyAny(source, out var resProp, "Resultado", "resultado") &&
                               resProp.ValueKind != JsonValueKind.Null
            ? (resProp.ValueKind == JsonValueKind.String ? resProp.GetString() : resProp.ToString())
            : null;

        payload["observaciones"] = PullTryGetPropertyAny(source, out var obsProp, "Observaciones", "observaciones") &&
                                   obsProp.ValueKind != JsonValueKind.Null
            ? (obsProp.ValueKind == JsonValueKind.String ? obsProp.GetString() : obsProp.ToString())
            : null;

        var createdAt = PullTryGetStringAny(source, "CreadoEn", "createdAt", "fechaCreacion");
        if (!string.IsNullOrWhiteSpace(createdAt))
            payload["createdAt"] = createdAt;

        return (JsonSerializer.SerializeToElement(payload), null);
    }

    private static (JsonElement? Data, (string Codigo, string Mensaje)? Error) MapPullData(
        string clientEntity, string? rawJson, Guid ranchId)
    {
        if (string.IsNullOrWhiteSpace(rawJson))
            return (null, ("DATOS_INCOMPLETOS", "El cambio UPSERT no tiene instantánea de datos."));

        using var document = JsonDocument.Parse(rawJson);
        var source = document.RootElement;
        if (source.ValueKind != JsonValueKind.Object)
            return (null, ("DATOS_INVALIDOS", "La instantánea del cambio debe ser un objeto JSON."));

        var data = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        void Copy(string target, params string[] sources)
        {
            foreach (var sourceName in sources)
            {
                if (PullTryGetProperty(source, sourceName, out var value))
                {
                    data[target] = value.Clone();
                    return;
                }
            }
        }

        void CopyFirstNonEmpty(string target, params string[] candidates)
        {
            foreach (var candidate in candidates)
            {
                if (PullTryGetProperty(source, candidate, out var value) &&
                    value.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(value.GetString()))
                {
                    data[target] = value.Clone();
                    return;
                }
            }
        }

        Copy("ranchId", "IdRancho", "ranchId", "ranchoId");
        if (!data.ContainsKey("ranchId") || data["ranchId"].ValueKind == JsonValueKind.Null)
        {
            data["ranchId"] = JsonSerializer.SerializeToElement(ranchId);
        }
        Copy("createdAt", "CreadoEn", "createdAt", "fechaCreacion");

        switch (clientEntity.ToLowerInvariant())
        {
            case "ranches":
                Copy("nombre", "Nombre", "nombre", "name");
                Copy("ubicacionGeneral", "UbicacionGeneral", "ubicacionGeneral");
                Copy("estado", "Estado", "estado");
                break;
            case "cattle":
                Copy("areteSiniiga", "Arete", "areteSiniiga", "tagNumber");
                Copy("nombre", "Nombre", "nombre", "name");
                Copy("raza", "Raza", "raza", "breed");
                Copy("gender", "Sexo", "gender", "sex", "sexo");
                Copy("fechaNacimiento", "FechaNacimiento", "fechaNacimiento", "birthDate");
                Copy("fechaIngreso", "FechaIngreso", "fechaIngreso");
                Copy("procedencia", "Procedencia", "procedencia");
                Copy("estado", "Estado", "estado");
                Copy("fechaSalida", "FechaSalida", "fechaSalida");
                Copy("observaciones", "Observaciones", "observaciones");
                Copy("loteId", "IdLote", "loteId", "lotId");
                Copy("potreroId", "IdPotrero", "potreroId", "pastureId");
                Copy("procedenciaDetalle", "ProcedenciaDetalle", "procedenciaDetalle");
                if (!data.ContainsKey("procedenciaDetalle") || data["procedenciaDetalle"].ValueKind == JsonValueKind.Null)
                {
                    if (PullTryGetProperty(source, "ProcedenciaDetalleJson", out var rawDetalleJson) &&
                        rawDetalleJson.ValueKind == JsonValueKind.String &&
                        !string.IsNullOrWhiteSpace(rawDetalleJson.GetString()))
                    {
                        var parsedDetalle = ProcedenciaAnimalCatalog.DeserializeDetail(rawDetalleJson.GetString());
                        data["procedenciaDetalle"] = parsedDetalle is not null
                            ? JsonSerializer.SerializeToElement(parsedDetalle, ProcedenciaAnimalCatalog.JsonOptions)
                            : JsonSerializer.SerializeToElement<object?>(null);
                    }
                    else
                    {
                        data["procedenciaDetalle"] = JsonSerializer.SerializeToElement<object?>(null);
                    }
                }
                break;
            case "lots":
                Copy("nombre", "Nombre", "nombre", "name");
                Copy("capacidad", "Capacidad", "capacidad", "capacity");
                Copy("ubicacion", "Ubicacion", "ubicacion", "location");
                Copy("estado", "Estado", "estado");
                break;
            case "pastures":
                Copy("nombre", "Nombre", "nombre");
                Copy("ubicacion", "Ubicacion", "ubicacion");
                Copy("estado", "Estado", "estado");
                break;
            case "healthrecords":
                Copy("idAnimal", "IdAnimal", "cattleId", "animalId");
                Copy("cattleId", "IdAnimal", "cattleId", "animalId");
                Copy("tipo", "Tipo", "tipo", "type");
                Copy("sintomas", "Sintomas", "sintomas");
                Copy("diagnostico", "Diagnostico", "diagnostico");
                Copy("profesionalDiagnostico", "ProfesionalDiagnostico", "profesionalDiagnostico");
                Copy("evidenciaDiagnosticoUri", "EvidenciaDiagnosticoUri", "evidenciaDiagnosticoUri");
                Copy("responsable", "Responsable", "responsable");
                Copy("observaciones", "Observaciones", "observaciones");
                CopyFirstNonEmpty("descripcion", "Diagnostico", "Sintomas", "Observaciones", "Descripcion");
                if (!data.ContainsKey("descripcion"))
                    Copy("descripcion", "Tipo", "tipo");
                Copy("fecha", "Fecha", "fecha", "date");
                break;
            case "feedingrecords":
                Copy("tipoAlimento", "Alimento", "tipoAlimento", "feedType");
                Copy("alimento", "Alimento", "tipoAlimento", "feedType");
                Copy("racion", "Racion", "racion");
                Copy("cantidadKg", "Cantidad", "cantidad", "cantidadKg", "quantityKg");
                Copy("cantidad", "Cantidad", "cantidad", "cantidadKg", "quantityKg");
                Copy("unidad", "Unidad", "unidad");
                Copy("frecuencia", "Frecuencia", "frecuencia");
                Copy("fecha", "Inicio", "inicio", "fecha", "date");
                Copy("inicio", "Inicio", "inicio", "fecha", "date");
                Copy("fin", "Fin", "fin");
                Copy("cambioDieta", "CambioDieta", "cambioDieta");
                Copy("lotId", "IdLote", "lotId", "loteId");
                Copy("cattleId", "IdAnimal", "cattleId", "animalId");
                break;
            case "movements":
                Copy("cattleId", "IdAnimal", "cattleId", "animalId");
                Copy("tipo", "Tipo", "tipo");
                Copy("fecha", "Fecha", "fecha", "date");
                Copy("motivo", "Motivo", "motivo", "reason");
                Copy("esTransicionAplicada", "EsTransicionAplicada");
                Copy("origenLotId", "IdLoteOrigen", "origenLotId", "originLotId");
                Copy("destinoLotId", "IdLoteDestino", "destinoLotId", "destinationLotId");
                Copy("origenPotreroId", "IdPotreroOrigen", "origenPotreroId");
                Copy("destinoPotreroId", "IdPotreroDestino", "destinoPotreroId");
                Copy("origenExterno", "OrigenExterno", "origenExterno");
                Copy("destinoExterno", "DestinoExterno", "destinoExterno");
                break;
            case "alerts":
                Copy("tipo", "Tipo", "tipo", "type");
                Copy("mensaje", "Descripcion", "descripcion", "mensaje", "message");
                Copy("descripcion", "Descripcion", "descripcion", "mensaje", "message");
                Copy("fecha", "FechaProgramada", "fechaProgramada", "fecha", "date");
                Copy("fechaProgramada", "FechaProgramada", "fechaProgramada", "fecha", "date");
                Copy("ranchId", "IdRancho", "ranchId", "ranchoId");
                Copy("idAnimal", "IdAnimal", "cattleId", "animalId");
                Copy("cattleId", "IdAnimal", "cattleId", "animalId");
                Copy("idLote", "IdLote", "lotId", "loteId");
                Copy("lotId", "IdLote", "lotId", "loteId");
                Copy("idTratamiento", "IdTratamiento", "treatmentId");
                Copy("treatmentId", "IdTratamiento", "treatmentId");
                Copy("idResponsable", "IdResponsable", "responsableId");
                Copy("responsableId", "IdResponsable", "responsableId");
                Copy("estado", "Estado", "estado");
                Copy("fechaCompletado", "FechaCompletado", "fechaCompletado");
                data["prioridad"] = JsonSerializer.SerializeToElement("Media");
                data["leida"] = JsonSerializer.SerializeToElement(
                    PullTryGetString(source, "Estado")?.Equals("Completado", StringComparison.OrdinalIgnoreCase) == true);
                break;
        }

        return (JsonSerializer.SerializeToElement(data), null);
    }

    private static bool PullTryGetProperty(JsonElement source, string name, out JsonElement value)
    {
        foreach (var property in source.EnumerateObject())
        {
            if (string.Equals(property.Name, name, StringComparison.OrdinalIgnoreCase))
            {
                value = property.Value;
                return true;
            }
        }
        value = default;
        return false;
    }

    private static string? PullTryGetString(JsonElement source, string name) =>
        PullTryGetProperty(source, name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    private static bool PullTryGetPropertyAny(JsonElement source, out JsonElement value, params string[] names)
    {
        foreach (var name in names)
        {
            if (PullTryGetProperty(source, name, out value))
                return true;
        }
        value = default;
        return false;
    }

    private static string? PullTryGetStringAny(JsonElement source, params string[] names)
    {
        foreach (var name in names)
        {
            var value = PullTryGetString(source, name);
            if (!string.IsNullOrWhiteSpace(value))
                return value;
        }
        return null;
    }

    private static bool PullTryGetDecimalAny(JsonElement source, out decimal result, params string[] names)
    {
        foreach (var name in names)
        {
            if (!PullTryGetProperty(source, name, out var prop))
                continue;
            if (prop.ValueKind == JsonValueKind.Number && prop.TryGetDecimal(out result))
                return true;
            if (prop.ValueKind == JsonValueKind.String &&
                decimal.TryParse(prop.GetString(), NumberStyles.Number, CultureInfo.InvariantCulture, out result))
                return true;
        }
        result = 0m;
        return false;
    }
}
