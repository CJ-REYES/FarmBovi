using System.Globalization;
using System.IdentityModel.Tokens.Jwt;
using System.Reflection;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/sync")]
[EnableRateLimiting(ApiRateLimits.Sync)]
public sealed partial class SincronizacionController(
    FarmDbContext db,
    ILogger<SincronizacionController>? logger = null) : ControllerBase
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        MaxDepth = 32
    };

    [GeneratedRegex(@"^[A-Za-z0-9._:@\-]{3,120}$")]
    private static partial Regex DeviceIdFormatRegex();

    /// <summary>
    /// Lista blanca explícita de propiedades editables por entidad en ApplyPartialUpdate (Punto 5).
    /// Bloquea claves primarias, IdRancho, IdAutor, CreadoEn, VersionRegistro y EliminadoEn.
    /// </summary>
    private static readonly IReadOnlyDictionary<string, HashSet<string>> AllowedUpdateProperties =
        new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase)
        {
            [nameof(Animal)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Animal.IdLote),
                nameof(Animal.IdPotrero),
                nameof(Animal.Arete),
                nameof(Animal.Raza),
                nameof(Animal.Sexo),
                nameof(Animal.FechaNacimiento),
                nameof(Animal.FechaIngreso),
                nameof(Animal.Procedencia),
                nameof(Animal.ProcedenciaDetalle),
                nameof(Animal.Estado),
                nameof(Animal.FechaSalida),
                nameof(Animal.Observaciones)
            },
            [nameof(Lote)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Lote.Nombre),
                nameof(Lote.Ubicacion),
                nameof(Lote.Estado)
            },
            [nameof(Potrero)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Potrero.Nombre),
                nameof(Potrero.Ubicacion),
                nameof(Potrero.Estado)
            },
            [nameof(Rancho)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Rancho.Nombre),
                nameof(Rancho.UbicacionGeneral),
                nameof(Rancho.Estado)
            },
            [nameof(EventoSanitario)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(EventoSanitario.Tipo),
                nameof(EventoSanitario.Fecha),
                nameof(EventoSanitario.Sintomas),
                nameof(EventoSanitario.Diagnostico),
                nameof(EventoSanitario.ProfesionalDiagnostico),
                nameof(EventoSanitario.EvidenciaDiagnosticoUri),
                nameof(EventoSanitario.Responsable),
                nameof(EventoSanitario.Observaciones)
            },
            [nameof(Tratamiento)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Tratamiento.Producto),
                nameof(Tratamiento.Dosis),
                nameof(Tratamiento.UnidadDosis),
                nameof(Tratamiento.ViaAdministracion),
                nameof(Tratamiento.Frecuencia),
                nameof(Tratamiento.FechaInicio),
                nameof(Tratamiento.FechaFin),
                nameof(Tratamiento.Responsable),
                nameof(Tratamiento.PrescripcionUri),
                nameof(Tratamiento.Estado)
            },
            [nameof(Recordatorio)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Recordatorio.IdAnimal),
                nameof(Recordatorio.IdLote),
                nameof(Recordatorio.IdTratamiento),
                nameof(Recordatorio.IdResponsable),
                nameof(Recordatorio.Tipo),
                nameof(Recordatorio.Descripcion),
                nameof(Recordatorio.FechaProgramada),
                nameof(Recordatorio.Estado),
                nameof(Recordatorio.FechaCompletado)
            },
            [nameof(Alimentacion)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Alimentacion.IdAnimal),
                nameof(Alimentacion.IdLote),
                nameof(Alimentacion.Alimento),
                nameof(Alimentacion.Racion),
                nameof(Alimentacion.Cantidad),
                nameof(Alimentacion.Unidad),
                nameof(Alimentacion.Frecuencia),
                nameof(Alimentacion.Inicio),
                nameof(Alimentacion.Fin),
                nameof(Alimentacion.CambioDieta)
            },
            [nameof(MovimientoAnimal)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(MovimientoAnimal.IdLoteOrigen),
                nameof(MovimientoAnimal.IdLoteDestino),
                nameof(MovimientoAnimal.Tipo),
                nameof(MovimientoAnimal.Fecha),
                nameof(MovimientoAnimal.OrigenExterno),
                nameof(MovimientoAnimal.DestinoExterno),
                nameof(MovimientoAnimal.Motivo)
            },
            [nameof(Pesaje)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Pesaje.PesoRealKg),
                nameof(Pesaje.Fecha),
                nameof(Pesaje.FuenteBascula),
                nameof(Pesaje.Responsable),
                nameof(Pesaje.Observaciones)
            },
            [nameof(GenealogiaAnimal)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(GenealogiaAnimal.IdPadre),
                nameof(GenealogiaAnimal.IdMadre),
                nameof(GenealogiaAnimal.Observaciones),
                nameof(GenealogiaAnimal.FuentePadre),
                nameof(GenealogiaAnimal.ObservacionesPadre),
                nameof(GenealogiaAnimal.FuenteMadre),
                nameof(GenealogiaAnimal.ObservacionesMadre)
            },
            [nameof(EventoReproductivo)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(EventoReproductivo.IdSemental),
                nameof(EventoReproductivo.Tipo),
                nameof(EventoReproductivo.Fecha),
                nameof(EventoReproductivo.Resultado),
                nameof(EventoReproductivo.Observaciones)
            }
        };

    // Las relaciones de identidad se fijan al crear. Ninguna operación admite auditoría,
    // versiones, claves primarias ni resultados calculados en el payload.
    private static readonly IReadOnlyDictionary<string, string> CreateOnlyProperties =
        new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            [nameof(EventoSanitario)] = nameof(EventoSanitario.IdAnimal),
            [nameof(Tratamiento)] = nameof(Tratamiento.IdEventoSanitario),
            [nameof(MovimientoAnimal)] = nameof(MovimientoAnimal.IdAnimal),
            [nameof(Pesaje)] = nameof(Pesaje.IdAnimal),
            [nameof(GenealogiaAnimal)] = nameof(GenealogiaAnimal.IdAnimal),
            [nameof(EventoReproductivo)] = nameof(EventoReproductivo.IdAnimal)
        };

    /// <summary>
    /// Recibe y aplica una operación de sincronización Push de forma transaccional e idempotente.
    /// </summary>
    [HttpPost("operaciones")]
    [RequestSizeLimit(128 * 1024)]
    [RanchAdministrationContention]
    [ProducesResponseType(typeof(OperacionSyncResponse), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(OperacionSyncResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ConflictoSyncResponse), StatusCodes.Status409Conflict)]
    [ProducesResponseType(StatusCodes.Status413PayloadTooLarge)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status503ServiceUnavailable)]
    public async Task<IActionResult> RecibirOperacion([FromBody] OperacionSyncRequest request, CancellationToken ct)
    {
        var (idUsuarioJwt, authError) = await ValidateAuthenticatedUserAsync(ct);
        if (authError is not null) return authError;

        if (request.IdOperacion == Guid.Empty)
            return this.ValidationError("El identificador de operación (idOperacion) es obligatorio.", nameof(request.IdOperacion));

        var (idDispositivo, deviceError) = ValidateDeviceIdentity(request.IdDispositivo);
        if (deviceError is not null) return deviceError;

        var entidadNormalizada = NormalizeEntityName(request.Entidad);
        if (entidadNormalizada is null)
            return this.ValidationError($"La entidad '{request.Entidad}' no está soportada para sincronización.", nameof(request.Entidad));

        var operacionEstandar = NormalizeOperation(request.Operacion);
        if (operacionEstandar is null)
            return this.ValidationError($"La operación '{request.Operacion}' no es válida. Usa Crear, Actualizar o Eliminar.", nameof(request.Operacion));

        var isCreatingNewRanch = entidadNormalizada == nameof(Rancho) && operacionEstandar == "Crear";
        if (isCreatingNewRanch)
        {
            if (request.IdRancho == Guid.Empty)
                return this.ValidationError("El identificador del rancho (idRancho) es obligatorio.", nameof(request.IdRancho));

        }
        else
        {
            var ranchError = await ValidateRanchWriteAccessAsync(idUsuarioJwt, request.IdRancho, ct);
            if (ranchError is not null) return ranchError;
        }

        if (entidadNormalizada == nameof(Rancho) && operacionEstandar is "Actualizar" or "Eliminar")
        {
            var access = new RanchAccessService(db);
            if (!await access.IsAdminAsync(idUsuarioJwt, request.IdRancho, ct))
            {
                return this.ForbiddenProblem(
                    "Solo un administrador del rancho puede modificar o eliminar el rancho.");
            }
        }

        var payload = request.Payload;
        var hashSolicitud = ComputeRequestHash(
            idUsuarioJwt,
            request.IdRancho,
            idDispositivo,
            entidadNormalizada,
            request.IdRegistro,
            operacionEstandar,
            request.VersionBase,
            payload);

        // Idempotencia multi-instancia respaldada por PK única en RegistroSyncServidor y transacción BD
        var existente = await db.RegistrosSyncServidor.AsNoTracking()
            .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);

        if (existente is not null)
        {
            return await BuildIdempotentResultAsync(existente, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
        }

        if (entidadNormalizada == nameof(Pesaje) && operacionEstandar != "Eliminar" &&
            ValidateManualWeighingPayload(payload) is { } weighingError)
            return weighingError;

        if (operacionEstandar == "Crear")
        {
            return await ProcesarCreacionAsync(
                request,
                idUsuarioJwt,
                idDispositivo,
                entidadNormalizada,
                operacionEstandar,
                hashSolicitud,
                payload,
                ct);
        }

        return await ProcesarModificacionOEliminacionAsync(
            request,
            idUsuarioJwt,
            idDispositivo,
            entidadNormalizada,
            operacionEstandar,
            hashSolicitud,
            payload,
            ct);
    }

    private ActionResult? ValidateManualWeighingPayload(JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object) return null;

        foreach (var field in payload.EnumerateObject())
        {
            if (field.Name.Equals(nameof(Pesaje.OrigenPesaje), StringComparison.OrdinalIgnoreCase) &&
                (field.Value.ValueKind != JsonValueKind.String ||
                 !string.Equals(field.Value.GetString()?.Trim(), Pesaje.OrigenManual, StringComparison.OrdinalIgnoreCase)))
                return this.ValidationError("Sync solo admite registros de peso medido con báscula. Revisa la procedencia del dato antes de reenviarlo.", "origenPesaje");

            if (field.Value.ValueKind != JsonValueKind.Null &&
                (field.Name.Equals(nameof(Pesaje.PesoEstimadoKg), StringComparison.OrdinalIgnoreCase) ||
                 field.Name.Equals(nameof(Pesaje.PesoOrigenNoConfirmadoKg), StringComparison.OrdinalIgnoreCase) ||
                 field.Name.Equals("peso", StringComparison.OrdinalIgnoreCase)))
                return this.ValidationError("El valor indicado no acredita un peso de báscula. Conserva el dato original y verifica su procedencia.", field.Name);
        }

        return null;
    }

    /// <summary>
    /// Consulta el resultado idempotente definitivo de una operación individual para reconciliación.
    /// </summary>
    [HttpGet("operaciones/{idOperacion:guid}")]
    [ProducesResponseType(typeof(EstadoOperacionSyncResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(EstadoOperacionSyncResponse), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> ObtenerOperacion(Guid idOperacion, CancellationToken ct)
    {
        var (idUsuarioJwt, authError) = await ValidateAuthenticatedUserAsync(ct);
        if (authError is not null) return authError;

        if (idOperacion == Guid.Empty)
            return this.ValidationError("El identificador de operación (idOperacion) es obligatorio.", nameof(idOperacion));

        var device = GetBoundDevice();
        var item = await db.RegistrosSyncServidor.AsNoTracking()
            .SingleOrDefaultAsync(r => r.IdOperacion == idOperacion && r.IdUsuario == idUsuarioJwt, ct);

        var consultadoEn = DateTime.UtcNow;

        if (item is null || (device is not null && !string.Equals(device, item.IdDispositivo, StringComparison.Ordinal)))
        {
            return NotFound(new EstadoOperacionSyncResponse(
                IdOperacion: idOperacion,
                Estado: "not_found",
                Aplicada: false,
                Entidad: null,
                IdRegistro: null,
                Operacion: null,
                Version: null,
                IdCambio: null,
                IdRancho: null,
                IdDispositivo: null,
                AplicadoEn: null,
                Eliminado: false,
                Datos: null,
                ConsultadoEn: consultadoEn));
        }

        var ranchError = await ValidateRanchMembershipAsync(idUsuarioJwt, item.IdRancho, ct);
        if (ranchError is not null) return ranchError;

        var cambio = await db.CambiosServidor.AsNoTracking()
            .Where(c => c.IdOperacion == item.IdOperacion && c.IdRancho == item.IdRancho)
            .OrderByDescending(c => c.Version)
            .FirstOrDefaultAsync(ct);

        var operacion = cambio?.Operacion
            ?? (string.IsNullOrWhiteSpace(item.Resultado) ? "Eliminar" : (item.VersionResultante <= 1 ? "Crear" : "Actualizar"));
        var eliminado = string.Equals(operacion, "Eliminar", StringComparison.OrdinalIgnoreCase);

        JsonElement? datosElement = null;
        if (!eliminado && await ResolveSyncRecordRanchAsync(item.Entidad, item.IdRegistro, ct) == item.IdRancho)
        {
            var rawJson = !string.IsNullOrWhiteSpace(item.Resultado)
                ? item.Resultado
                : cambio?.Datos ?? cambio?.Despues;
            if (!string.IsNullOrWhiteSpace(rawJson))
            {
                try
                {
                    using var doc = JsonDocument.Parse(rawJson);
                    datosElement = doc.RootElement.Clone();
                }
                catch (JsonException)
                {
                    datosElement = null;
                }
            }
        }

        return Ok(new EstadoOperacionSyncResponse(
            IdOperacion: item.IdOperacion,
            Estado: "applied",
            Aplicada: true,
            Entidad: item.Entidad,
            IdRegistro: item.IdRegistro,
            Operacion: operacion,
            Version: item.VersionResultante,
            IdCambio: cambio?.IdCambio,
            IdRancho: item.IdRancho,
            IdDispositivo: item.IdDispositivo,
            AplicadoEn: DateTime.SpecifyKind(item.AplicadoEn, DateTimeKind.Utc),
            Eliminado: eliminado,
            Datos: datosElement,
            ConsultadoEn: consultadoEn));
    }

    /// <summary>
    /// Consulta la bitácora de auditoría de cambios del rancho paginada por cursor opaco (<c>cursorOpaco</c>).
    /// </summary>
    [HttpGet("auditoria")]
    [ProducesResponseType(typeof(AuditoriaSyncResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    public async Task<ActionResult<AuditoriaSyncResponse>> ObtenerAuditoria(
        [FromQuery] Guid idRancho,
        [FromQuery] string? entidad = null,
        [FromQuery] string? cursorOpaco = null,
        [FromQuery] int limite = 100,
        CancellationToken ct = default)
    {
        var (idUsuarioJwt, authError) = await ValidateAuthenticatedUserAsync(ct);
        if (authError is not null) return new ActionResult<AuditoriaSyncResponse>(authError);

        if (idRancho == Guid.Empty)
            return this.ValidationError("El parámetro idRancho es obligatorio.", nameof(idRancho));

        if (limite is < 1 or > 500)
            return this.ValidationError("El límite debe estar entre 1 y 500.", nameof(limite));

        DateTime? fechaCursor = null;
        Guid idCursor = Guid.Empty;
        if (!string.IsNullOrWhiteSpace(cursorOpaco))
        {
            if (!SyncCursorCodec.TryDecode(cursorOpaco, out var decodedFecha, out idCursor))
                return this.ValidationError("El cursor opaco (cursorOpaco) no es válido.", nameof(cursorOpaco));
            fechaCursor = decodedFecha;
        }

        var ranchError = await ValidateRanchMembershipAsync(idUsuarioJwt, idRancho, ct);
        if (ranchError is not null) return new ActionResult<AuditoriaSyncResponse>(ranchError);

        var access = new RanchAccessService(db);
        if (!await access.IsAdminAsync(idUsuarioJwt, idRancho, ct))
        {
            return new ActionResult<AuditoriaSyncResponse>(
                this.ForbiddenProblem("Solo un administrador del rancho puede consultar la bitácora de auditoría."));
        }

        string? entidadNormalizada = null;
        var query = db.CambiosServidor.AsNoTracking()
            .Where(c => c.IdRancho == idRancho);

        if (!string.IsNullOrWhiteSpace(entidad))
        {
            entidadNormalizada = NormalizeEntityName(entidad) ?? entidad.Trim();
            query = query.Where(c => c.Entidad == entidadNormalizada);
        }

        if (fechaCursor.HasValue)
        {
            var fecha = fechaCursor.Value;
            query = query.Where(c => c.OcurrioEn < fecha ||
                                     (c.OcurrioEn == fecha && c.IdCambio.CompareTo(idCursor) < 0));
        }

        var page = await query
            .OrderByDescending(c => c.OcurrioEn)
            .ThenByDescending(c => c.IdCambio)
            .Take(limite + 1)
            .ToListAsync(ct);

        var hayMasPaginas = page.Count > limite;
        if (hayMasPaginas)
            page.RemoveAt(limite);

        var items = new List<AuditoriaSyncItemDto>(page.Count);
        foreach (var c in page)
        {
            JsonElement? parsedData = null;
            if (!string.IsNullOrWhiteSpace(c.Datos) &&
                await ResolveSyncRecordRanchAsync(c.Entidad, c.IdRegistro, ct) == idRancho)
            {
                try
                {
                    using var doc = JsonDocument.Parse(c.Datos);
                    parsedData = doc.RootElement.Clone();
                }
                catch (JsonException)
                {
                    parsedData = null;
                }
            }

            items.Add(new AuditoriaSyncItemDto(
                IdCambio: c.IdCambio,
                IdRancho: c.IdRancho,
                Entidad: c.Entidad,
                IdRegistro: c.IdRegistro,
                Operacion: c.Operacion,
                Version: c.Version,
                IdOperacion: c.IdOperacion,
                IdUsuario: c.IdUsuario,
                Origen: c.Origen,
                OcurrioEn: DateTime.SpecifyKind(c.OcurrioEn, DateTimeKind.Utc),
                Datos: parsedData));
        }

        var lastDelivered = page.Count > 0 ? page[^1] : null;
        var siguienteCursor = lastDelivered is not null
            ? SyncCursorCodec.Encode(lastDelivered.OcurrioEn, lastDelivered.IdCambio)
            : cursorOpaco;

        return Ok(new AuditoriaSyncResponse(
            IdRancho: idRancho,
            Entidad: entidadNormalizada,
            Cambios: items,
            SiguienteCursorOpaco: siguienteCursor,
            HayMasPaginas: hayMasPaginas,
            FechaServidor: DateTime.UtcNow));
    }

    /// <summary>
    /// Valida el identificador de dispositivo declarado por el cliente.
    /// Nota de alcance: mientras no exista una tabla formal de dispositivos registrados,
    /// IdDispositivo es un identificador de correlación/auditoría (no autenticación criptográfica de hardware).
    /// Si el JWT incluye claim 'device_id'/'idDispositivo' o la cabecera 'X-Device-Id', exige coincidencia.
    /// </summary>
    private (string DeviceId, IActionResult? ErrorResult) ValidateDeviceIdentity(string? rawDeviceId)
    {
        if (string.IsNullOrWhiteSpace(rawDeviceId))
            return (string.Empty, this.ValidationError("El identificador del dispositivo (idDispositivo) es obligatorio.", nameof(OperacionSyncRequest.IdDispositivo)));

        var normalized = rawDeviceId.Trim();
        if (!DeviceIdFormatRegex().IsMatch(normalized))
        {
            return (string.Empty, this.ValidationError(
                "El identificador del dispositivo (idDispositivo) debe tener entre 3 y 120 caracteres válidos (letras, números, . _ : @ -).",
                nameof(OperacionSyncRequest.IdDispositivo)));
        }

        var jwtDeviceClaim = GetBoundDevice();
        if (!string.IsNullOrWhiteSpace(jwtDeviceClaim) &&
            !string.Equals(jwtDeviceClaim.Trim(), normalized, StringComparison.Ordinal))
        {
            return (string.Empty, this.ForbiddenProblem(
                "El dispositivo enviado no coincide con el dispositivo autorizado en el token JWT.",
                "SYNC_DEVICE_MISMATCH"));
        }

        var headerDevice = HttpContext?.Request.Headers["X-Device-Id"].FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(headerDevice) &&
            !string.Equals(headerDevice.Trim(), normalized, StringComparison.Ordinal))
        {
            return (string.Empty, this.ValidationError(
                "La cabecera X-Device-Id no coincide con idDispositivo del cuerpo.",
                nameof(OperacionSyncRequest.IdDispositivo)));
        }

        return (normalized, null);
    }

    private string? GetBoundDevice() =>
        DeviceSessionService.GetDeviceIdClaim(User) ?? User?.FindFirstValue("idDispositivo");

    private ObjectResult SyncIntegrityConflictProblem(
        string tipoConflicto,
        string detail,
        Guid idOperacion,
        string? entidad = null,
        Guid? idRegistro = null,
        string? campo = null,
        Guid? idExistente = null,
        long? versionServidor = null)
    {
        var result = this.ConflictProblem(detail, tipoConflicto);
        if (result.Value is ProblemDetails problem)
        {
            problem.Extensions["tipoConflicto"] = tipoConflicto;
            problem.Extensions["idOperacion"] = idOperacion;
            if (!string.IsNullOrWhiteSpace(entidad)) problem.Extensions["entidad"] = entidad;
            if (idRegistro.HasValue) problem.Extensions["idRegistro"] = idRegistro.Value;
            if (!string.IsNullOrWhiteSpace(campo)) problem.Extensions["campo"] = campo;
            if (idExistente.HasValue) problem.Extensions["idExistente"] = idExistente.Value;
            if (versionServidor.HasValue) problem.Extensions["versionServidor"] = versionServidor.Value;
        }
        return result;
    }

    private ObjectResult SyncEarTagUnavailable(Guid operationId, Guid animalId)
    {
        var result = SyncIntegrityConflictProblem(
            AnimalEarTag.ConflictCode, AnimalEarTag.ConflictDetail, operationId, nameof(Animal), animalId, "arete");
        if (result.Value is ProblemDetails problem)
            problem.Extensions["errors"] = new Dictionary<string, string[]> { ["arete"] = [AnimalEarTag.ConflictDetail] };
        return result;
    }

    private async Task<IActionResult> BuildIdempotentResultAsync(
        RegistroSyncServidor existente,
        Guid idUsuarioJwt,
        Guid idRancho,
        string hashSolicitud,
        string operacionEstandar,
        CancellationToken ct)
    {
        var device = GetBoundDevice();
        if (existente.IdUsuario != idUsuarioJwt || existente.IdRancho != idRancho ||
            (device is not null && !string.Equals(device, existente.IdDispositivo, StringComparison.Ordinal)))
            return UnavailableIdentifier(existente.IdOperacion);

        var ranchError = await ValidateRanchMembershipAsync(idUsuarioJwt, idRancho, ct);
        if (ranchError is not null) return ranchError;

        if (!string.Equals(existente.HashSolicitud, hashSolicitud, StringComparison.OrdinalIgnoreCase))
        {
            return SyncIntegrityConflictProblem(
                tipoConflicto: "IDEMPOTENCY_HASH_MISMATCH",
                detail: "El idOperacion ya fue registrado previamente con usuario, rancho, dispositivo o datos distintos.",
                idOperacion: existente.IdOperacion);
        }

        var cambio = await db.CambiosServidor.AsNoTracking()
            .Where(c => c.IdOperacion == existente.IdOperacion && c.IdRancho == idRancho)
            .Select(c => (Guid?)c.IdCambio)
            .FirstOrDefaultAsync(ct) ?? Guid.Empty;

        JsonElement? datosElement = null;
        if (!string.Equals(operacionEstandar, "Eliminar", StringComparison.OrdinalIgnoreCase) &&
            !string.IsNullOrWhiteSpace(existente.Resultado) &&
            await ResolveSyncRecordRanchAsync(existente.Entidad, existente.IdRegistro, ct) == idRancho)
        {
            using var docExistente = JsonDocument.Parse(existente.Resultado);
            datosElement = docExistente.RootElement.Clone();
        }

        var respuestaPrevia = new OperacionSyncResponse(
            existente.IdOperacion,
            existente.Entidad,
            existente.IdRegistro,
            operacionEstandar,
            existente.VersionResultante,
            cambio,
            DateTime.SpecifyKind(existente.AplicadoEn, DateTimeKind.Utc),
            DuplicadoIgnorado: true,
            datosElement);

        return Ok(respuestaPrevia);
    }

    private ObjectResult UnavailableIdentifier(Guid idOperacion) =>
        SyncIntegrityConflictProblem(
            tipoConflicto: "DUPLICATE_OR_INVALID_REFERENCE",
            detail: "No se pudo usar el identificador o la referencia solicitada.",
            idOperacion: idOperacion);

    private async Task<(Guid UserId, ActionResult? ErrorResult)> ValidateAuthenticatedUserAsync(CancellationToken ct)
    {
        if (User?.Identity?.IsAuthenticated != true)
        {
            return (Guid.Empty, this.UnauthorizedProblem("Debe iniciar sesión con un token JWT válido."));
        }

        var rawClaim = User.FindFirstValue(ClaimTypes.NameIdentifier)
            ?? User.FindFirstValue(JwtRegisteredClaimNames.Sub)
            ?? User.FindFirstValue("sub")
            ?? User.FindFirstValue("idUsuario");

        if (!Guid.TryParse(rawClaim, out var idUsuario) || idUsuario == Guid.Empty)
        {
            return (Guid.Empty, this.UnauthorizedProblem("El token JWT no contiene un claim de usuario válido."));
        }

        var usuarioActivo = await db.Usuarios.AsNoTracking()
            .AnyAsync(u => u.IdUsuario == idUsuario && u.Estado.ToLower() == "activo", ct);

        if (!usuarioActivo)
        {
            return (Guid.Empty, this.UnauthorizedProblem("El usuario autenticado no existe o no está activo."));
        }

        return (idUsuario, null);
    }

    private async Task<ActionResult?> ValidateRanchMembershipAsync(Guid idUsuario, Guid idRancho, CancellationToken ct)
    {
        if (idRancho == Guid.Empty)
            return this.ValidationError("El identificador del rancho (idRancho) es obligatorio.", nameof(OperacionSyncRequest.IdRancho));

        var access = new RanchAccessService(db);
        if (!await access.CanAccessAsync(idUsuario, idRancho, ct))
        {
            return this.ForbiddenProblem("No tienes membresía activa en el rancho solicitado.");
        }

        return null;
    }

    private async Task<ActionResult?> ValidateRanchWriteAccessAsync(Guid idUsuario, Guid idRancho, CancellationToken ct)
    {
        if (idRancho == Guid.Empty)
            return this.ValidationError("El identificador del rancho (idRancho) es obligatorio.", nameof(OperacionSyncRequest.IdRancho));

        var access = new RanchAccessService(db);
        if (!await access.CanWriteAsync(idUsuario, idRancho, ct))
        {
            return this.ForbiddenProblem("Tu rol en el rancho no tiene permisos de escritura para sincronizar cambios.");
        }

        return null;
    }

    private async Task<IActionResult> ProcesarCreacionAsync(
        OperacionSyncRequest request,
        Guid idUsuarioJwt,
        string idDispositivo,
        string entidadNormalizada,
        string operacionEstandar,
        string hashSolicitud,
        JsonElement payload,
        CancellationToken ct)
    {
        if (payload.ValueKind != JsonValueKind.Object)
            return this.ValidationError("El payload debe ser un objeto JSON válido para Crear.", nameof(OperacionSyncRequest.Payload));

        object entidadNueva;
        try
        {
            entidadNueva = CreateEntity(entidadNormalizada);
            ApplyAllowedProperties(entidadNueva, payload, creating: true);
        }
        catch (JsonException)
        {
            return this.ValidationError("El payload contiene campos repetidos o valores incompatibles.", nameof(OperacionSyncRequest.Payload));
        }

        var ahora = DateTime.UtcNow;
        PrepareEntityForCreate(entidadNueva, request, idUsuarioJwt, ahora);

        var isolationError = await ValidateEntityBelongsToRanchAsync(entidadNueva, request.IdRancho, isCreate: true, ct);
        if (isolationError is not null) return isolationError;

        var idRegistro = GetEntityPrimaryKeyGuid(entidadNormalizada, entidadNueva);
        var versionResultante = GetEntityVersion(entidadNueva);
        var idCambio = Guid.NewGuid();

        // Diagnóstico explícito previo a guardar para evitar 409 opacos en duplicados de PK/Arete/Lote
        var preCreateConflict = await DetectPreCreateConflictAsync(entidadNormalizada, entidadNueva, idRegistro, request, ct);
        if (preCreateConflict is not null)
        {
            var receipt = await db.RegistrosSyncServidor.AsNoTracking()
                .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
            return receipt is null
                ? preCreateConflict
                : await BuildIdempotentResultAsync(receipt, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
        }

        await using var tx = db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(System.Data.IsolationLevel.ReadCommitted, ct)
            : null;

        // Reverificación transaccional entre instancias
        var yaRegistrada = await db.RegistrosSyncServidor.AsNoTracking()
            .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
        if (yaRegistrada is not null)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return await BuildIdempotentResultAsync(yaRegistrada, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
        }

        if (entidadNueva is Animal admittedAnimal)
        {
            await AnimalTraceability.LockLotsAsync(db, ct, admittedAnimal.IdLote);
            await AnimalTraceability.LockPasturesAsync(db, ct, admittedAnimal.IdPotrero);
        }
        else if (entidadNueva is MovimientoAnimal requestedMovement)
        {
            await AnimalTraceability.LockLotsAsync(db, ct, requestedMovement.IdLoteOrigen, requestedMovement.IdLoteDestino);
            await AnimalTraceability.LockAnimalAsync(db, requestedMovement.IdAnimal, ct);
        }

        if (entidadNueva is Alimentacion feeding)
            await AnimalTraceability.LockFeedingTargetsAsync(db, ct, default, (feeding.IdLote, feeding.IdAnimal));

        if (entidadNueva is Animal or MovimientoAnimal or Alimentacion)
        {
            var receipt = await db.RegistrosSyncServidor.AsNoTracking()
                .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
            if (receipt is not null)
            {
                if (tx is not null) await tx.RollbackAsync(ct);
                return await BuildIdempotentResultAsync(receipt, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
            }

            var authorization = await ValidateRanchWriteAccessAsync(idUsuarioJwt, request.IdRancho, ct);
            if (authorization is not null) return authorization;
            var validation = await ValidateEntityBelongsToRanchAsync(entidadNueva, request.IdRancho, isCreate: true, ct);
            if (validation is not null) return validation;
        }

        if (entidadNueva is MovimientoAnimal movement)
        {
            var animal = await db.Animales.FirstOrDefaultAsync(a => a.IdAnimal == movement.IdAnimal &&
                a.IdRancho == request.IdRancho && a.EliminadoEn == null, ct);
            if (animal is null) return SyncRecordNotFound();
            var transitionError = await AnimalTraceability.ApplyDeclaredMovementAsync(db, animal, movement, ahora, ct);
            if (transitionError is not null) return this.ValidationError(transitionError);
        }

        db.Add(entidadNueva);
        if (entidadNueva is Animal newAnimal)
            AnimalTraceability.StageEntry(db, newAnimal, idUsuarioJwt, ahora);
        var despuesJson = JsonSerializer.Serialize(entidadNueva, entidadNueva.GetType(), JsonOptions);
        if (entidadNueva is Rancho nuevoRancho)
        {
            db.UsuarioRanchos.Add(new UsuarioRancho
            {
                IdUsuarioRancho = Guid.NewGuid(),
                IdUsuario = idUsuarioJwt,
                IdRancho = nuevoRancho.IdRancho,
                Rol = "Admin",
                Estado = "Activo",
                FechaAlta = ahora
            });
        }

        RegistrarTrazabilidadSync(
            idCambio,
            request.IdOperacion,
            idUsuarioJwt,
            request.IdRancho,
            idDispositivo,
            entidadNormalizada,
            idRegistro,
            operacionEstandar,
            hashSolicitud,
            versionResultante,
            antesJson: null,
            despuesJson: despuesJson,
            datosPullJson: despuesJson,
            ahora: ahora);

        try
        {
            await db.SaveChangesAsync(ct);
            if (tx is not null) await tx.CommitAsync(ct);
        }
        catch (DbUpdateException ex)
        {
            db.ClearPendingPushMetadata();
            if (tx is not null) await tx.RollbackAsync(ct);
            db.ChangeTracker.Clear();

            var concurrentOp = await db.RegistrosSyncServidor.AsNoTracking()
                .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
            if (concurrentOp is not null)
            {
                return await BuildIdempotentResultAsync(concurrentOp, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
            }

            if (entidadNueva is Animal && AnimalEarTag.IsAvailabilityViolation(ex))
                return SyncEarTagUnavailable(request.IdOperacion, idRegistro);

            logger?.LogWarning(
                ex,
                "Sync CREATE DbUpdateException entidad={Entidad} idRegistro={IdRegistro} idRancho={IdRancho} idOperacion={IdOperacion}: {Detalle}",
                entidadNormalizada,
                idRegistro,
                request.IdRancho,
                request.IdOperacion,
                ex.InnerException?.Message ?? ex.Message);

            return UnavailableIdentifier(request.IdOperacion);
        }

        using var doc = JsonDocument.Parse(despuesJson);
        return CreatedAtAction(
            nameof(ObtenerOperacion),
            new { idOperacion = request.IdOperacion },
            new OperacionSyncResponse(
                request.IdOperacion,
                entidadNormalizada,
                idRegistro,
                operacionEstandar,
                versionResultante,
                idCambio,
                ahora,
                DuplicadoIgnorado: false,
                doc.RootElement.Clone()));
    }

    private async Task<IActionResult> ProcesarModificacionOEliminacionAsync(
        OperacionSyncRequest request,
        Guid idUsuarioJwt,
        string idDispositivo,
        string entidadNormalizada,
        string operacionEstandar,
        string hashSolicitud,
        JsonElement payload,
        CancellationToken ct)
    {
        if (!request.IdRegistro.HasValue || request.IdRegistro.Value == Guid.Empty)
            return this.ValidationError($"El campo idRegistro es obligatorio para la operación {operacionEstandar}.", nameof(OperacionSyncRequest.IdRegistro));

        if (!request.VersionBase.HasValue || request.VersionBase.Value < 1)
            return this.ValidationError("Debe enviar la versión del registro (versionBase >= 1) para validar concurrencia.", nameof(OperacionSyncRequest.VersionBase));

        var idRegistro = request.IdRegistro.Value;
        var isRanchClosure = entidadNormalizada == nameof(Rancho) && operacionEstandar == "Eliminar";
        var access = new RanchAccessService(db);

        await using var tx = isRanchClosure
            ? await access.BeginRanchAdministrationAsync(request.IdRancho, idUsuarioJwt, idUsuarioJwt, ct)
            : db.Database.IsRelational()
                ? await db.Database.BeginTransactionAsync(System.Data.IsolationLevel.ReadCommitted, ct)
                : null;

        if (isRanchClosure && !await access.IsAdminAsync(idUsuarioJwt, request.IdRancho, ct))
            return this.ForbiddenProblem("Solo un administrador activo puede cerrar el rancho.");

        // Reverificación transaccional entre instancias antes de evaluar versión
        var yaRegistrada = await db.RegistrosSyncServidor.AsNoTracking()
            .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
        if (yaRegistrada is not null)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return await BuildIdempotentResultAsync(yaRegistrada, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
        }

        if (await ResolveSyncRecordRanchAsync(entidadNormalizada, idRegistro, ct) != request.IdRancho)
            return SyncRecordNotFound();

        if (entidadNormalizada == nameof(Potrero))
            await AnimalTraceability.LockPasturesAsync(db, ct, idRegistro);

        var existente = await FindEntityByIdAsync(entidadNormalizada, idRegistro, ct);
        if (existente is null)
            return SyncRecordNotFound();

        if (existente is MovimientoAnimal historicalMovement && !AnimalTraceability.IsDocumentary(historicalMovement))
            return this.ForbiddenProblem(AnimalTraceability.ProtectedMovement, "MOVEMENT_HISTORY_PROTECTED");

        var versionServidor = GetEntityVersion(existente);
        var eliminadoEnServidor = GetEntityDeletedAt(existente);
        var antesJson = JsonSerializer.Serialize(existente, existente.GetType(), JsonOptions);
        using var docServidor = JsonDocument.Parse(antesJson);

        if (eliminadoEnServidor.HasValue)
        {
            // Eliminación idempotente: si el registro ya estaba eliminado en el servidor y la operación
            // solicitada también es Eliminar, confirmar sin generar conflicto innecesario.
            if (operacionEstandar == "Eliminar")
            {
                var ahoraIdemp = DateTime.UtcNow;
                db.RegistrosSyncServidor.Add(new RegistroSyncServidor
                {
                    IdOperacion = request.IdOperacion,
                    IdUsuario = idUsuarioJwt,
                    IdRancho = request.IdRancho,
                    IdDispositivo = idDispositivo,
                    HashSolicitud = hashSolicitud,
                    Entidad = entidadNormalizada,
                    IdRegistro = idRegistro,
                    Resultado = string.Empty,
                    VersionResultante = versionServidor,
                    AplicadoEn = ahoraIdemp
                });
                try
                {
                    await db.SaveChangesAsync(ct);
                    if (tx is not null) await tx.CommitAsync(ct);
                }
                catch (DbUpdateException)
                {
                    if (tx is not null) await tx.RollbackAsync(ct);
                    db.ChangeTracker.Clear();

                    var concurrentOp = await db.RegistrosSyncServidor.AsNoTracking()
                        .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
                    if (concurrentOp is not null)
                    {
                        return await BuildIdempotentResultAsync(
                            concurrentOp,
                            idUsuarioJwt,
                            request.IdRancho,
                            hashSolicitud,
                            operacionEstandar,
                            ct);
                    }
                }

                return Ok(new OperacionSyncResponse(
                    request.IdOperacion,
                    entidadNormalizada,
                    idRegistro,
                    operacionEstandar,
                    versionServidor,
                    Guid.Empty,
                    ahoraIdemp,
                    DuplicadoIgnorado: true,
                    Datos: null));
            }

            var camposEliminado = await CalcularCamposConflictoDesdeHistorialAsync(
                request.IdRancho, entidadNormalizada, idRegistro,
                request.VersionBase.Value, versionServidor, docServidor.RootElement, payload, ct);

            if (tx is not null) await tx.RollbackAsync(ct);
            return Conflict(new ConflictoSyncResponse(
                TipoConflicto: "DELETED_ON_SERVER",
                Mensaje: "El registro ya fue eliminado previamente en el servidor por otro dispositivo.",
                IdOperacion: request.IdOperacion,
                Entidad: entidadNormalizada,
                IdRegistro: idRegistro,
                VersionEnviada: request.VersionBase,
                VersionServidor: versionServidor,
                CamposModificados: camposEliminado,
                EstadoServidor: docServidor.RootElement.Clone()));
        }

        if (request.VersionBase.Value != versionServidor)
        {
            var camposModificados = await CalcularCamposConflictoDesdeHistorialAsync(
                request.IdRancho, entidadNormalizada, idRegistro,
                request.VersionBase.Value, versionServidor, docServidor.RootElement, payload, ct);

            if (tx is not null) await tx.RollbackAsync(ct);
            return Conflict(new ConflictoSyncResponse(
                TipoConflicto: "VERSION_MISMATCH",
                Mensaje: $"Conflicto de versión: el dispositivo envió la versión {request.VersionBase.Value}, pero la versión actual en el servidor es {versionServidor}.",
                IdOperacion: request.IdOperacion,
                Entidad: entidadNormalizada,
                IdRegistro: idRegistro,
                VersionEnviada: request.VersionBase,
                VersionServidor: versionServidor,
                CamposModificados: camposModificados,
                EstadoServidor: docServidor.RootElement.Clone()));
        }

        var ahora = DateTime.UtcNow;
        if (operacionEstandar == "Actualizar")
        {
            if (existente is Pesaje { OrigenPesaje: not Pesaje.OrigenManual })
                return this.ForbiddenProblem("Solo los pesajes de báscula admiten edición manual.");

            if (payload.ValueKind != JsonValueKind.Object)
            {
                if (tx is not null) await tx.RollbackAsync(ct);
                return this.ValidationError("El payload debe ser un objeto JSON válido para Actualizar.", nameof(OperacionSyncRequest.Payload));
            }

            var previous = existente is Animal animalBefore ? AnimalTraceability.Position.From(animalBefore) : default;
            var priorFeeding = existente is Alimentacion feedingBefore ? (feedingBefore.IdLote, feedingBefore.IdAnimal) : default;
            var priorMovement = existente is MovimientoAnimal documentary
                ? (MovimientoAnimal)db.Entry(documentary).OriginalValues.ToObject()
                : null;
            try
            {
                ApplyPartialUpdate(existente, payload);
            }
            catch (JsonException)
            {
                return this.ValidationError("El payload contiene campos repetidos o valores incompatibles.", nameof(OperacionSyncRequest.Payload));
            }

            if (existente is MovimientoAnimal changedMovement && priorMovement is not null &&
                !AnimalTraceability.HasSameDocumentaryIdentity(priorMovement, changedMovement))
                return this.ValidationError(AnimalTraceability.DocumentaryFields);

            if (existente is Animal positionCandidate)
            {
                await AnimalTraceability.LockLotsAsync(db, ct, previous.LotId, positionCandidate.IdLote);
                await AnimalTraceability.LockPasturesAsync(db, ct, previous.PastureId, positionCandidate.IdPotrero);
                var authorization = await ValidateRanchWriteAccessAsync(idUsuarioJwt, request.IdRancho, ct);
                if (authorization is not null) return authorization;
            }

            if (existente is Alimentacion feedingCandidate)
            {
                await AnimalTraceability.LockFeedingTargetsAsync(db, ct, priorFeeding, (feedingCandidate.IdLote, feedingCandidate.IdAnimal));
                if (await ResolveSyncRecordRanchAsync(entidadNormalizada, idRegistro, ct) != request.IdRancho)
                    return SyncRecordNotFound();
            }

            var postUpdateIsolation = await ValidateEntityBelongsToRanchAsync(existente, request.IdRancho, isCreate: false, ct);
            if (postUpdateIsolation is not null)
            {
                if (tx is not null) await tx.RollbackAsync(ct);
                db.ChangeTracker.Clear();
                return postUpdateIsolation;
            }

            if (existente is MovimientoAnimal editedDocument)
                editedDocument.IdAutor = idUsuarioJwt;

            if (existente is Animal animal && await AnimalEarTag.IsUnavailableAsync(db, animal.Arete, idRegistro, ct))
            {
                if (tx is not null) await tx.RollbackAsync(ct);
                db.ChangeTracker.Clear();
                return SyncEarTagUnavailable(request.IdOperacion, idRegistro);
            }

            if (existente is Animal updatedAnimal)
            {
                var traceError = await AnimalTraceability.StageUpdateAsync(db, updatedAnimal, previous, idUsuarioJwt, ahora, ct, request.FechaLocal);
                if (traceError is not null) return this.ValidationError(traceError);
                updatedAnimal.IdAutor = idUsuarioJwt;
            }
        }
        else
        {
            var deleteConflict = await ValidateEntityCanBeDeletedAsync(
                existente,
                request.IdRancho,
                idUsuarioJwt,
                request.IdOperacion,
                entidadNormalizada,
                idRegistro,
                ct);
            if (deleteConflict is not null)
            {
                if (tx is not null) await tx.RollbackAsync(ct);
                db.ChangeTracker.Clear();
                return deleteConflict;
            }

            SetEntityDeletedAt(existente, ahora);
            if (existente is Animal deactivatedAnimal)
                AnimalTraceability.StageDeactivation(db, deactivatedAnimal, idUsuarioJwt, ahora);
            if (existente is Rancho ranchoEliminado)
            {
                ranchoEliminado.Estado = "Inactivo";
                await access.StageClosingMemberAsync(ranchoEliminado.IdRancho, idUsuarioJwt, ahora, ct);
            }
        }

        db.Entry(existente).Property("VersionRegistro").OriginalValue = request.VersionBase.Value;
        var versionResultante = versionServidor + 1;
        SetEntityVersion(existente, versionResultante);

        var despuesJson = JsonSerializer.Serialize(existente, existente.GetType(), JsonOptions);
        var datosPullJson = operacionEstandar == "Eliminar" ? null : despuesJson;
        var idCambio = Guid.NewGuid();

        RegistrarTrazabilidadSync(
            idCambio,
            request.IdOperacion,
            idUsuarioJwt,
            request.IdRancho,
            idDispositivo,
            entidadNormalizada,
            idRegistro,
            operacionEstandar,
            hashSolicitud,
            versionResultante,
            antesJson: antesJson,
            despuesJson: despuesJson,
            datosPullJson: datosPullJson,
            ahora: ahora);

        try
        {
            await db.SaveChangesAsync(ct);
            if (tx is not null) await tx.CommitAsync(ct);
        }
        catch (DbUpdateConcurrencyException)
        {
            db.ClearPendingPushMetadata();
            if (tx is not null) await tx.RollbackAsync(ct);
            db.ChangeTracker.Clear();

            // Punto 1: si otra instancia ya procesó este mismo IdOperacion, devolver recibo idempotente (nunca VERSION_MISMATCH)
            var concurrentOp = await db.RegistrosSyncServidor.AsNoTracking()
                .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
            if (concurrentOp is not null)
            {
                return await BuildIdempotentResultAsync(concurrentOp, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
            }

            if (await ResolveSyncRecordRanchAsync(entidadNormalizada, idRegistro, ct) != request.IdRancho)
                return SyncRecordNotFound();

            var actualEnServidor = await FindEntityByIdAsNoTrackingAsync(entidadNormalizada, idRegistro, ct);
            if (actualEnServidor is null)
                return SyncRecordNotFound();

            var versionActual = GetEntityVersion(actualEnServidor);
            var estadoActualJson = JsonSerializer.Serialize(actualEnServidor, actualEnServidor.GetType(), JsonOptions);
            using var docActual = JsonDocument.Parse(estadoActualJson);
            var camposConflicto = await CalcularCamposConflictoDesdeHistorialAsync(
                request.IdRancho, entidadNormalizada, idRegistro,
                request.VersionBase.Value, versionActual, docActual.RootElement, payload, ct);

            return Conflict(new ConflictoSyncResponse(
                TipoConflicto: "VERSION_MISMATCH",
                Mensaje: $"Colisión de concurrencia optimista: otro dispositivo modificó el registro simultáneamente (versión actual: {versionActual}).",
                IdOperacion: request.IdOperacion,
                Entidad: entidadNormalizada,
                IdRegistro: idRegistro,
                VersionEnviada: request.VersionBase,
                VersionServidor: versionActual,
                CamposModificados: camposConflicto,
                EstadoServidor: docActual.RootElement.Clone()));
        }
        catch (DbUpdateException ex) when (!isRanchClosure || !RanchAdministrationContentionAttribute.IsLockContention(ex))
        {
            db.ClearPendingPushMetadata();
            if (tx is not null) await tx.RollbackAsync(ct);
            db.ChangeTracker.Clear();

            var concurrentOp = await db.RegistrosSyncServidor.AsNoTracking()
                .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
            if (concurrentOp is not null)
            {
                return await BuildIdempotentResultAsync(concurrentOp, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
            }

            if (existente is Animal && AnimalEarTag.IsAvailabilityViolation(ex))
                return SyncEarTagUnavailable(request.IdOperacion, idRegistro);

            logger?.LogWarning(
                ex,
                "Sync {Operacion} DbUpdateException entidad={Entidad} idRegistro={IdRegistro} idRancho={IdRancho} idOperacion={IdOperacion}: {Detalle}",
                operacionEstandar,
                entidadNormalizada,
                idRegistro,
                request.IdRancho,
                request.IdOperacion,
                ex.InnerException?.Message ?? ex.Message);

            return SyncIntegrityConflictProblem(
                tipoConflicto: "CONSTRAINT_VIOLATION",
                detail: "No se pudo aplicar el cambio por una restricción de integridad en la base de datos.",
                idOperacion: request.IdOperacion,
                entidad: entidadNormalizada,
                idRegistro: idRegistro);
        }

        JsonElement? datosRespuesta = null;
        if (operacionEstandar != "Eliminar")
        {
            using var docDespues = JsonDocument.Parse(despuesJson);
            datosRespuesta = docDespues.RootElement.Clone();
        }

        return Ok(new OperacionSyncResponse(
            request.IdOperacion,
            entidadNormalizada,
            idRegistro,
            operacionEstandar,
            versionResultante,
            idCambio,
            ahora,
            DuplicadoIgnorado: false,
            datosRespuesta));
    }

    private void RegistrarTrazabilidadSync(
        Guid idCambio,
        Guid idOperacion,
        Guid idUsuarioJwt,
        Guid idRancho,
        string idDispositivo,
        string entidadNormalizada,
        Guid idRegistro,
        string operacionEstandar,
        string hashSolicitud,
        long versionResultante,
        string? antesJson,
        string despuesJson,
        string? datosPullJson,
        DateTime ahora)
    {
        db.RegistrosSyncServidor.Add(new RegistroSyncServidor
        {
            IdOperacion = idOperacion,
            IdUsuario = idUsuarioJwt,
            IdRancho = idRancho,
            IdDispositivo = idDispositivo,
            HashSolicitud = hashSolicitud,
            Entidad = entidadNormalizada,
            IdRegistro = idRegistro,
            Resultado = datosPullJson ?? string.Empty,
            VersionResultante = versionResultante,
            AplicadoEn = ahora
        });

        db.SetPendingPushMetadata(new PushTraceMetadata(
            IdCambio: idCambio,
            IdOperacion: idOperacion,
            IdUsuario: idUsuarioJwt,
            IdRancho: idRancho,
            Entidad: entidadNormalizada,
            IdRegistro: idRegistro,
            Operacion: operacionEstandar,
            Version: versionResultante,
            AntesJson: antesJson,
            DespuesJson: despuesJson,
            DatosPullJson: datosPullJson,
            OcurrioEn: ahora));
    }

    /// <summary>
    /// Calcula los campos modificados usando el historial de CambioServidor desde VersionBase
    /// hasta la versión actual del servidor, evitando falsos positivos en actualizaciones parciales (Punto 2).
    /// </summary>
    private async Task<IReadOnlyList<CampoConflictoDto>> CalcularCamposConflictoDesdeHistorialAsync(
        Guid idRancho,
        string entidad,
        Guid idRegistro,
        long versionBase,
        long versionServidor,
        JsonElement estadoServidor,
        JsonElement datosCliente,
        CancellationToken ct)
    {
        var cambiosDesdeBase = await db.CambiosServidor.AsNoTracking()
            .Where(c => c.IdRancho == idRancho
                     && c.Entidad == entidad
                     && c.IdRegistro == idRegistro
                     && c.Version > versionBase
                     && c.Version <= versionServidor)
            .OrderBy(c => c.Version)
            .ToListAsync(ct);

        var primerCambioConAntes = cambiosDesdeBase.FirstOrDefault(c => !string.IsNullOrWhiteSpace(c.Antes));
        if (primerCambioConAntes is null)
        {
            return CalcularCamposModificados(estadoServidor, datosCliente);
        }

        try
        {
            using var docBase = JsonDocument.Parse(primerCambioConAntes.Antes!);
            var diffsPorHistorial = CalcularCamposModificados(estadoServidor, docBase.RootElement);
            var diffsCliente = CalcularCamposModificados(estadoServidor, datosCliente);

            var porCampo = new Dictionary<string, CampoConflictoDto>(StringComparer.OrdinalIgnoreCase);

            // Primero agregamos cada campo que cambió en el servidor desde VersionBase
            foreach (var d in diffsPorHistorial)
            {
                var valorCliente = TryGetNestedJsonValue(datosCliente, d.Campo, out var valCli)
                    ? valCli.Clone()
                    : d.ValorCliente;
                porCampo[d.Campo] = new CampoConflictoDto(d.Campo, d.ValorServidor, valorCliente);
            }

            // Completamos con diferencias explícitas enviadas por el cliente
            foreach (var d in diffsCliente)
            {
                if (!porCampo.ContainsKey(d.Campo))
                {
                    porCampo[d.Campo] = d;
                }
            }

            return porCampo.Values.ToList();
        }
        catch (JsonException)
        {
            return CalcularCamposModificados(estadoServidor, datosCliente);
        }
    }

    private static bool TryGetNestedJsonValue(JsonElement root, string dottedPath, out JsonElement value)
    {
        value = root;
        if (root.ValueKind != JsonValueKind.Object) return false;

        foreach (var segment in dottedPath.Split('.'))
        {
            if (value.ValueKind != JsonValueKind.Object) return false;
            var found = false;
            foreach (var prop in value.EnumerateObject())
            {
                if (prop.Name.Equals(segment, StringComparison.OrdinalIgnoreCase))
                {
                    value = prop.Value;
                    found = true;
                    break;
                }
            }
            if (!found) return false;
        }

        return true;
    }

    public static IReadOnlyList<CampoConflictoDto> CalcularCamposModificados(
        JsonElement estadoServidor,
        JsonElement datosCliente)
    {
        var diferencias = new List<CampoConflictoDto>();
        if (estadoServidor.ValueKind != JsonValueKind.Object || datosCliente.ValueKind != JsonValueKind.Object)
            return diferencias;

        CollectDifferencesRecursive(estadoServidor, datosCliente, prefix: string.Empty, diferencias);
        return diferencias;
    }

    private static void CollectDifferencesRecursive(
        JsonElement objServidor,
        JsonElement objCliente,
        string prefix,
        List<CampoConflictoDto> diferencias)
    {
        var propsServidor = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        foreach (var prop in objServidor.EnumerateObject())
        {
            propsServidor[prop.Name] = prop.Value;
        }

        foreach (var propCliente in objCliente.EnumerateObject())
        {
            if (string.IsNullOrEmpty(prefix) && IsMetadataProperty(propCliente.Name))
                continue;

            var fieldPath = string.IsNullOrEmpty(prefix)
                ? propCliente.Name
                : $"{prefix}.{propCliente.Name}";

            if (!propsServidor.TryGetValue(propCliente.Name, out var valorServidor))
            {
                if (propCliente.Value.ValueKind != JsonValueKind.Null &&
                    propCliente.Value.ValueKind != JsonValueKind.Undefined)
                {
                    using var nullDoc = JsonDocument.Parse("null");
                    diferencias.Add(new CampoConflictoDto(
                        fieldPath,
                        nullDoc.RootElement.Clone(),
                        propCliente.Value.Clone()));
                }
                continue;
            }

            if (!JsonElementsDeepEqual(valorServidor, propCliente.Value))
            {
                diferencias.Add(new CampoConflictoDto(
                    fieldPath,
                    valorServidor.Clone(),
                    propCliente.Value.Clone()));

                if (valorServidor.ValueKind == JsonValueKind.Object &&
                    propCliente.Value.ValueKind == JsonValueKind.Object)
                {
                    CollectDifferencesRecursive(valorServidor, propCliente.Value, fieldPath, diferencias);
                }
            }
        }
    }

    private static bool JsonElementsDeepEqual(JsonElement a, JsonElement b)
    {
        if (a.ValueKind != b.ValueKind)
            return false;

        switch (a.ValueKind)
        {
            case JsonValueKind.String:
                var sa = a.GetString();
                var sb = b.GetString();
                if (string.Equals(sa, sb, StringComparison.Ordinal)) return true;
                if (DateTimeOffset.TryParse(sa, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var da) &&
                    DateTimeOffset.TryParse(sb, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var db))
                {
                    return da.UtcTicks == db.UtcTicks;
                }
                if (Guid.TryParse(sa, out var ga) && Guid.TryParse(sb, out var gb))
                {
                    return ga == gb;
                }
                return false;

            case JsonValueKind.Number:
                if (a.TryGetDecimal(out var decA) && b.TryGetDecimal(out var decB))
                    return decA == decB;
                return a.GetDouble().Equals(b.GetDouble());

            case JsonValueKind.True:
            case JsonValueKind.False:
                return a.GetBoolean() == b.GetBoolean();

            case JsonValueKind.Null:
            case JsonValueKind.Undefined:
                return true;

            case JsonValueKind.Array:
                if (a.GetArrayLength() != b.GetArrayLength()) return false;
                var enumA = a.EnumerateArray();
                var enumB = b.EnumerateArray();
                while (enumA.MoveNext() && enumB.MoveNext())
                {
                    if (!JsonElementsDeepEqual(enumA.Current, enumB.Current))
                        return false;
                }
                return true;

            case JsonValueKind.Object:
                var dictA = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
                foreach (var p in a.EnumerateObject()) dictA[p.Name] = p.Value;

                var dictB = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
                foreach (var p in b.EnumerateObject()) dictB[p.Name] = p.Value;

                if (dictA.Count != dictB.Count) return false;
                foreach (var (key, valA) in dictA)
                {
                    if (!dictB.TryGetValue(key, out var valB)) return false;
                    if (!JsonElementsDeepEqual(valA, valB)) return false;
                }
                return true;

            default:
                return string.Equals(a.GetRawText(), b.GetRawText(), StringComparison.Ordinal);
        }
    }

    private static bool IsMetadataProperty(string name) =>
        name.Equals("versionRegistro", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("creadoEn", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("eliminadoEn", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idAutor", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idAnimal", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idLote", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idPotrero", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idRancho", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idEventoSanitario", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idTratamiento", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idRecordatorio", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idAlimentacion", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idMovimiento", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idPesaje", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idGenealogia", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idEventoReproductivo", StringComparison.OrdinalIgnoreCase);

    public static void ApplyPartialUpdate(object entity, JsonElement datos) =>
        ApplyAllowedProperties(entity, datos, creating: false);

    private static void ApplyAllowedProperties(object entity, JsonElement datos, bool creating)
    {
        var type = entity.GetType();
        if (!AllowedUpdateProperties.TryGetValue(type.Name, out var whitelist))
            return;

        var previousFather = (entity as GenealogiaAnimal)?.IdPadre;
        var previousMother = (entity as GenealogiaAnimal)?.IdMadre;
        var createOnlyProperty = creating ? CreateOnlyProperties.GetValueOrDefault(type.Name) : null;
        var props = type.GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Where(p => p.CanWrite && (whitelist.Contains(p.Name) || p.Name == createOnlyProperty))
            .ToDictionary(p => p.Name, StringComparer.OrdinalIgnoreCase);

        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var jsonProp in datos.EnumerateObject())
        {
            if (!seen.Add(jsonProp.Name))
                throw new JsonException();
            if (!props.TryGetValue(jsonProp.Name, out var propInfo))
                continue;
            var value = jsonProp.Value.Deserialize(propInfo.PropertyType, JsonOptions);
            propInfo.SetValue(entity, value);
        }

        if (entity is GenealogiaAnimal gen)
        {
            gen.Observaciones = GenealogiaService.NormalizeDocumentText(gen.Observaciones);
            gen.FuentePadre = NormalizeGenealogyField(gen.FuentePadre, nameof(gen.FuentePadre), previousFather == gen.IdPadre);
            gen.ObservacionesPadre = NormalizeGenealogyField(gen.ObservacionesPadre, nameof(gen.ObservacionesPadre), previousFather == gen.IdPadre);
            gen.FuenteMadre = NormalizeGenealogyField(gen.FuenteMadre, nameof(gen.FuenteMadre), previousMother == gen.IdMadre);
            gen.ObservacionesMadre = NormalizeGenealogyField(gen.ObservacionesMadre, nameof(gen.ObservacionesMadre), previousMother == gen.IdMadre);
        }
        else if (entity is EventoReproductivo er)
        {
            er.Tipo = er.Tipo?.Trim() ?? string.Empty;
            er.Resultado = string.IsNullOrWhiteSpace(er.Resultado) ? null : er.Resultado.Trim();
            er.Observaciones = string.IsNullOrWhiteSpace(er.Observaciones) ? null : er.Observaciones.Trim();
        }

        string? NormalizeGenealogyField(string? value, string field, bool sameParent) =>
            sameParent || seen.Contains(field) ? GenealogiaService.NormalizeDocumentText(value) : null;
    }

    private async Task<IActionResult?> ValidateEntityBelongsToRanchAsync(
        object entity,
        Guid expectedRanchoId,
        bool isCreate,
        CancellationToken ct)
    {
        switch (entity)
        {
            case Rancho r:
                if (!isCreate && r.IdRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                return null;

            case Lote l:
                if (l.IdRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                return null;

            case Potrero p:
            {
                if (p.IdRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                p.Nombre = p.Nombre?.Trim() ?? string.Empty;
                p.Ubicacion = string.IsNullOrWhiteSpace(p.Ubicacion) ? null : p.Ubicacion.Trim();
                if (p.Nombre.Length is < 1 or > 120)
                    return this.ValidationError("El nombre del potrero admite entre 1 y 120 caracteres.", "nombre");
                if (p.Ubicacion?.Length > 250)
                    return this.ValidationError("La ubicación del potrero admite hasta 250 caracteres.", "ubicacion");
                if (p.Estado is not ("Activo" or "Inactivo"))
                    return this.ValidationError("El estado del potrero debe ser Activo o Inactivo.", "estado");
                if (p.Estado == "Inactivo" && await HasActiveAnimalsInPastureAsync(p.IdPotrero, ct))
                    return this.ValidationError("Reubica a los animales activos antes de desactivar el potrero.", "estado");
                return null;
            }

            case Animal a:
            {
                if (a.IdRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                a.Arete = AnimalEarTag.Normalize(a.Arete);
                a.FechaIngreso = ApiProblemResults.EnsureUtcDate(a.FechaIngreso);
                a.FechaNacimiento = ApiProblemResults.EnsureUtcDate(a.FechaNacimiento);
                a.FechaSalida = ApiProblemResults.EnsureUtcDate(a.FechaSalida);
                var dateError = AnimalTraceability.ValidateAnimalLifecycle(a, DateTime.UtcNow);
                if (dateError is not null) return this.ValidationError(dateError);
                if (string.IsNullOrWhiteSpace(a.Arete) || AnimalEarTag.ExceedsMaxLength(a.Arete))
                    return this.ValidationError($"El arete es obligatorio y admite hasta {AnimalEarTag.MaxLength} caracteres.", "arete");
                if (a.IdLote == Guid.Empty)
                    return this.ValidationError("El identificador de lote (idLote) no es válido.", "idLote");
                if (a.IdLote.HasValue)
                {
                    var loteOk = await db.Lotes.AsNoTracking()
                        .AnyAsync(l => l.IdLote == a.IdLote.Value && l.IdRancho == expectedRanchoId && l.EliminadoEn == null, ct);
                    if (!loteOk)
                        return this.ValidationError("El lote asignado al animal no existe o no pertenece al rancho autorizado.", "idLote");
                }
                var pastureError = await new FarmDomainValidationService(db).ValidateAnimalPastureAsync(a, ct);
                if (pastureError is not null)
                    return this.ValidationError(pastureError, "idPotrero");
                if (!ProcedenciaAnimalCatalog.TryNormalize(a.Procedencia, out var canonicalProc))
                {
                    return this.ValidationError("La procedencia debe pertenecer al catálogo permitido: PROPIO, COMPRADO, NACIDO, DONADO, TRANSFERIDO, INTERCAMBIO, HEREDADO u OTRO.", "procedencia");
                }
                var (normalizedDetailJson, detailError) = ProcedenciaAnimalCatalog.ValidateAndNormalizeDetail(
                    canonicalProc,
                    a.ProcedenciaDetalle,
                    a.FechaNacimiento,
                    a.FechaIngreso == default ? DateTime.UtcNow.Date : a.FechaIngreso);
                if (detailError is not null)
                    return this.ValidationError(detailError, "procedenciaDetalle");
                a.Procedencia = ProcedenciaAnimalCatalog.ToCanonicalString(canonicalProc);
                a.ProcedenciaDetalleJson = normalizedDetailJson;
                var parentError = await new FarmDomainValidationService(db)
                    .ValidateOriginParentsAsync(a, canonicalProc, a.ProcedenciaDetalle, ct);
                return parentError is null ? null : this.ValidationError(parentError, "procedenciaDetalle");
            }

            case Recordatorio rec:
            {
                if (rec.IdRancho != expectedRanchoId)
                    return ForbidRanchMismatch();

                var access = new RanchAccessService(db);
                if (rec.IdAnimal is { } animal && await access.RanchOfAnimalAsync(animal, ct) != expectedRanchoId ||
                    rec.IdLote is { } lot && await access.RanchOfLoteAsync(lot, ct) != expectedRanchoId ||
                    rec.IdTratamiento is { } treatment && await access.RanchOfTratamientoAsync(treatment, ct) != expectedRanchoId)
                    return ForbidRanchMismatch();

                var reminderError = await new FarmDomainValidationService(db).ValidateRecordatorioAsync(rec, ct);
                if (reminderError is not null)
                    return this.ValidationError(reminderError);

                rec.FechaProgramada = ApiProblemResults.EnsureUtc(rec.FechaProgramada);
                if (string.Equals(rec.Estado, "Completado", StringComparison.OrdinalIgnoreCase))
                {
                    rec.FechaCompletado = rec.FechaCompletado.HasValue
                        ? ApiProblemResults.EnsureUtc(rec.FechaCompletado.Value)
                        : DateTime.UtcNow;
                }
                else if (rec.FechaCompletado.HasValue)
                {
                    rec.FechaCompletado = ApiProblemResults.EnsureUtc(rec.FechaCompletado.Value);
                }

                return null;
            }

            case EventoSanitario ev:
            {
                if (!FarmDomainValidationService.IsSafeExternalUri(ev.EvidenciaDiagnosticoUri))
                    return this.ValidationError("La URL debe ser HTTP o HTTPS y no contener credenciales.");
                ev.Fecha = ApiProblemResults.EnsureUtc(ev.Fecha);
                var animalRancho = await db.Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == ev.IdAnimal && a.EliminadoEn == null)
                    .Select(a => a.IdRancho)
                    .FirstOrDefaultAsync(ct);
                if (animalRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                return null;
            }

            case MovimientoAnimal mov:
            {
                mov.Tipo = mov.Tipo?.Trim() ?? string.Empty;
                if (isCreate && mov.Tipo.Equals("CambioPotrero", StringComparison.OrdinalIgnoreCase))
                    return this.ValidationError("Registra la asignación de potrero en el expediente.", "tipo");
                if (!FarmDomainValidationService.TiposMovimientoPermitidos.Contains(mov.Tipo))
                    return this.ValidationError("El tipo de movimiento debe ser Alta, CambioInterno, Traslado, Venta o Baja.", "tipo");
                mov.Fecha = ApiProblemResults.EnsureUtc(mov.Fecha);
                if (mov.IdLoteOrigen.HasValue && mov.IdLoteDestino.HasValue &&
                    mov.IdLoteOrigen.Value != Guid.Empty && mov.IdLoteOrigen == mov.IdLoteDestino)
                {
                    return this.ValidationError("El lote de origen y el lote de destino no pueden ser iguales.", "idLoteDestino");
                }

                var animal = await db.Animales.AsNoTracking()
                    .FirstOrDefaultAsync(a => a.IdAnimal == mov.IdAnimal && a.EliminadoEn == null, ct);
                if (animal is null || animal.IdRancho != expectedRanchoId)
                    return ForbidRanchMismatch();

                var dateError = AnimalTraceability.ValidateDate(animal, mov.Fecha, DateTime.UtcNow);
                if (dateError is not null) return this.ValidationError(dateError, "fecha");

                if (mov.IdLoteOrigen == Guid.Empty || mov.IdLoteDestino == Guid.Empty ||
                    mov.OrigenExterno?.Length > 250 || mov.DestinoExterno?.Length > 250 || mov.Motivo?.Length > 500)
                    return this.ValidationError("El movimiento contiene identificadores o texto fuera del contrato.");

                if (!isCreate)
                {
                    var documentaryError = AnimalTraceability.ValidateDocumentaryFields(mov);
                    return documentaryError is null ? null : this.ValidationError(documentaryError);
                }

                if (mov.IdLoteOrigen.HasValue && mov.IdLoteOrigen.Value != Guid.Empty)
                {
                    var origenRancho = await db.Lotes.AsNoTracking()
                        .Where(l => l.IdLote == mov.IdLoteOrigen.Value && l.EliminadoEn == null)
                        .Select(l => l.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (origenRancho != expectedRanchoId)
                        return ForbidRanchMismatch();
                }

                if (mov.IdLoteDestino.HasValue && mov.IdLoteDestino.Value != Guid.Empty)
                {
                    var destinoRancho = await db.Lotes.AsNoTracking()
                        .Where(l => l.IdLote == mov.IdLoteDestino.Value && l.EliminadoEn == null)
                        .Select(l => l.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (destinoRancho != expectedRanchoId)
                        return ForbidRanchMismatch();
                }

                return null;
            }

            case Pesaje pesaje:
            {
                pesaje.Fecha = ApiProblemResults.EnsureUtc(pesaje.Fecha);
                if (pesaje.OrigenPesaje == Pesaje.OrigenManual)
                {
                    var pesoError = FarmDomainValidationService.ValidatePesaje(pesaje.PesoRealKg);
                    if (pesoError is not null)
                        return this.ValidationError(pesoError, "pesoRealKg");
                    if (Pesaje.TieneIndiciosHistoricosBoviScale(pesaje.FuenteBascula, pesaje.Observaciones))
                        return this.ValidationError("Registra el peso medido y la báscula utilizada para crear un pesaje real.", "fuenteBascula");
                }

                var animalRancho = await db.Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == pesaje.IdAnimal && a.EliminadoEn == null)
                    .Select(a => a.IdRancho)
                    .FirstOrDefaultAsync(ct);
                if (animalRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                return null;
            }

            case GenealogiaAnimal gen:
                return await ValidateGenealogyForSyncAsync(gen, expectedRanchoId, ct);

            case EventoReproductivo er:
            {
                var animal = await db.Animales.AsNoTracking()
                    .FirstOrDefaultAsync(a => a.IdAnimal == er.IdAnimal, ct);
                if (animal is null || animal.IdRancho != expectedRanchoId || animal.EliminadoEn.HasValue)
                    return ForbidRanchMismatch();

                if (er.IdSemental is { } sementalId && sementalId != Guid.Empty)
                {
                    var sementalRancho = await db.Animales.AsNoTracking()
                        .Where(a => a.IdAnimal == sementalId && a.EliminadoEn == null)
                        .Select(a => a.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (sementalRancho != expectedRanchoId)
                        return ForbidRanchMismatch();
                }

                if (isCreate || er.EliminadoEn is null)
                {
                    er.Fecha = ApiProblemResults.EnsureUtc(er.Fecha);
                    var validator = new FarmDomainValidationService(db);
                    var domainError = await validator.ValidateEventoReproductivoAsync(
                        er,
                        isCreate ? null : er.IdEventoReproductivo,
                        ct);
                    if (domainError is not null)
                        return this.ValidationError(domainError);
                }

                return null;
            }

            case Alimentacion al:
            {
                al.Inicio = ApiProblemResults.EnsureUtc(al.Inicio);
                if (al.Fin.HasValue)
                    al.Fin = ApiProblemResults.EnsureUtc(al.Fin.Value);

                if (al.Cantidad <= 0)
                    return this.ValidationError("La cantidad de alimento debe ser mayor a cero.", "cantidad");
                if (al.Fin.HasValue && al.Fin.Value < al.Inicio)
                    return this.ValidationError("La fecha de fin no puede ser anterior a la fecha de inicio.", "fin");

                var hasAnimal = al.IdAnimal.HasValue && al.IdAnimal.Value != Guid.Empty;
                var hasLote = al.IdLote.HasValue && al.IdLote.Value != Guid.Empty;
                if (hasAnimal == hasLote)
                    return this.ValidationError("Debe informarse exactamente uno entre idAnimal e idLote en la alimentación.");

                if (hasAnimal)
                {
                    var animalRancho = await db.Animales.AsNoTracking()
                        .Where(a => a.IdAnimal == al.IdAnimal!.Value && a.EliminadoEn == null)
                        .Select(a => a.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (animalRancho != expectedRanchoId)
                        return ForbidRanchMismatch();
                }

                if (hasLote)
                {
                    var loteRancho = await db.Lotes.AsNoTracking()
                        .Where(l => l.IdLote == al.IdLote!.Value && l.EliminadoEn == null)
                        .Select(l => l.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (loteRancho != expectedRanchoId)
                        return ForbidRanchMismatch();
                }
                return null;
            }

            case Tratamiento tr:
            {
                if (!FarmDomainValidationService.IsSafeExternalUri(tr.PrescripcionUri))
                    return this.ValidationError("La URL debe ser HTTP o HTTPS y no contener credenciales.");
                tr.FechaInicio = ApiProblemResults.EnsureUtc(tr.FechaInicio);
                if (tr.FechaFin.HasValue)
                    tr.FechaFin = ApiProblemResults.EnsureUtc(tr.FechaFin.Value);

                if (tr.Dosis <= 0)
                    return this.ValidationError("La dosis del tratamiento debe ser mayor a cero.", "dosis");
                if (tr.FechaFin.HasValue && tr.FechaFin.Value < tr.FechaInicio)
                    return this.ValidationError("La fecha de fin del tratamiento no puede ser anterior a la fecha de inicio.", "fechaFin");

                var evAnimalId = await db.EventosSanitarios.AsNoTracking()
                    .Where(e => e.IdEventoSanitario == tr.IdEventoSanitario && e.EliminadoEn == null)
                    .Select(e => e.IdAnimal)
                    .FirstOrDefaultAsync(ct);
                var animalRancho = await db.Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == evAnimalId)
                    .Select(a => a.IdRancho)
                    .FirstOrDefaultAsync(ct);
                if (animalRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                return null;
            }

            default:
                return null;
        }
    }

    private async Task<IActionResult?> ValidateEntityCanBeDeletedAsync(
        object entity,
        Guid expectedRanchoId,
        Guid currentUserId,
        Guid idOperacion,
        string entidadNormalizada,
        Guid idRegistro,
        CancellationToken ct)
    {
        switch (entity)
        {
            case Potrero potrero when await HasActiveAnimalsInPastureAsync(potrero.IdPotrero, ct):
                return SyncIntegrityConflictProblem(
                    tipoConflicto: "CONSTRAINT_VIOLATION",
                    detail: "Reubica a los animales activos antes de eliminar el potrero.",
                    idOperacion: idOperacion,
                    entidad: entidadNormalizada,
                    idRegistro: idRegistro);
            case Alimentacion feeding:
                await AnimalTraceability.LockFeedingTargetsAsync(db, ct, (feeding.IdLote, feeding.IdAnimal), default);
                return await ResolveSyncRecordRanchAsync(entidadNormalizada, idRegistro, ct) == expectedRanchoId
                    ? null : SyncRecordNotFound();
            case Lote lote:
            {
                await AnimalTraceability.LockLotsAsync(db, ct, lote.IdLote);
                var hasActiveAnimals = await db.Animales.AsNoTracking()
                    .AnyAsync(a => a.IdLote == lote.IdLote && a.EliminadoEn == null, ct);
                if (hasActiveAnimals)
                {
                    return SyncIntegrityConflictProblem(
                        tipoConflicto: "CONSTRAINT_VIOLATION",
                        detail: "No se puede desactivar un lote que aún tiene animales activos asignados.",
                        idOperacion: idOperacion,
                        entidad: entidadNormalizada,
                        idRegistro: idRegistro);
                }
                return null;
            }

            case Rancho rancho:
            {
                var hasActiveLots = await db.Lotes.AsNoTracking()
                    .AnyAsync(l => l.IdRancho == rancho.IdRancho && l.EliminadoEn == null, ct);
                var hasActiveAnimals = await db.Animales.AsNoTracking()
                    .AnyAsync(a => a.IdRancho == rancho.IdRancho && a.EliminadoEn == null, ct);
                var hasOtherActiveUsers = await db.UsuarioRanchos.AsNoTracking()
                    .AnyAsync(ur => ur.IdRancho == rancho.IdRancho
                                 && ur.IdUsuario != currentUserId
                                 && ur.FechaBaja == null
                                 && ur.Estado.ToLower() == "activo", ct);
                if (hasActiveLots || hasActiveAnimals || hasOtherActiveUsers || await db.Potreros.AsNoTracking()
                    .AnyAsync(p => p.IdRancho == rancho.IdRancho && p.EliminadoEn == null, ct))
                {
                    return SyncIntegrityConflictProblem(
                        tipoConflicto: "CONSTRAINT_VIOLATION",
                        detail: "No se puede desactivar el rancho mientras tenga lotes, animales u otros usuarios activos asociados.",
                        idOperacion: idOperacion,
                        entidad: entidadNormalizada,
                        idRegistro: idRegistro);
                }
                return null;
            }

            case EventoSanitario ev:
            {
                var hasActiveTreatments = await db.Tratamientos.AsNoTracking()
                    .AnyAsync(t => t.IdEventoSanitario == ev.IdEventoSanitario && t.EliminadoEn == null, ct);
                if (hasActiveTreatments)
                {
                    return SyncIntegrityConflictProblem(
                        tipoConflicto: "CONSTRAINT_VIOLATION",
                        detail: "No se puede desactivar un evento sanitario que tiene tratamientos activos asociados.",
                        idOperacion: idOperacion,
                        entidad: entidadNormalizada,
                        idRegistro: idRegistro);
                }
                return null;
            }

            case Tratamiento tr:
            {
                var hasActiveAlerts = await db.Recordatorios.AsNoTracking()
                    .AnyAsync(r => r.IdTratamiento == tr.IdTratamiento && r.IdRancho == expectedRanchoId && r.EliminadoEn == null, ct);
                if (hasActiveAlerts)
                {
                    return SyncIntegrityConflictProblem(
                        tipoConflicto: "CONSTRAINT_VIOLATION",
                        detail: "No se puede desactivar un tratamiento que tiene recordatorios activos asociados.",
                        idOperacion: idOperacion,
                        entidad: entidadNormalizada,
                        idRegistro: idRegistro);
                }
                return null;
            }

            default:
                return null;
        }
    }

    private Task<bool> HasActiveAnimalsInPastureAsync(Guid idPotrero, CancellationToken ct) =>
        db.Animales.AsNoTracking().AnyAsync(a =>
            a.IdPotrero == idPotrero && a.EliminadoEn == null && a.Estado == "Activo", ct);

    private async Task<IActionResult?> DetectPreCreateConflictAsync(
        string entidadNormalizada,
        object entidadNueva,
        Guid idRegistro,
        OperacionSyncRequest request,
        CancellationToken ct)
    {
        if (await ResolveSyncRecordRanchAsync(entidadNormalizada, idRegistro, ct) is not null)
            return UnavailableIdentifier(request.IdOperacion);

        switch (entidadNueva)
        {
            case Animal a:
                if (await AnimalEarTag.IsUnavailableAsync(db, a.Arete, idRegistro, ct))
                    return SyncEarTagUnavailable(request.IdOperacion, idRegistro);
                break;
            case Lote l:
            {
                var normalizedNombre = (l.Nombre ?? string.Empty).Trim();
                if (normalizedNombre.Length > 0)
                {
                    var dupLote = await db.Lotes.AsNoTracking()
                        .FirstOrDefaultAsync(
                            x => x.IdRancho == request.IdRancho && x.Nombre.ToLower() == normalizedNombre.ToLower(),
                            ct);
                    if (dupLote is not null)
                    {
                        return SyncIntegrityConflictProblem(
                            tipoConflicto: "DUPLICATE_OR_INVALID_REFERENCE",
                            detail: $"Ya existe un lote/potrero llamado '{normalizedNombre}' en este rancho.",
                            idOperacion: request.IdOperacion,
                            entidad: entidadNormalizada,
                            idRegistro: idRegistro,
                            campo: "nombre");
                    }
                }
                break;
            }
            case GenealogiaAnimal gen:
            {
                var dupGen = await db.GenealogiasAnimales.AsNoTracking()
                    .FirstOrDefaultAsync(x => x.IdAnimal == gen.IdAnimal, ct);
                if (dupGen is not null)
                {
                    var detalleEstado = dupGen.EliminadoEn.HasValue
                        ? "en un registro desactivado previamente"
                        : "en un vínculo genealógico activo";
                    return SyncIntegrityConflictProblem(
                        tipoConflicto: "DUPLICATE_OR_INVALID_REFERENCE",
                        detail: $"El animal '{gen.IdAnimal}' ya cuenta con genealogía registrada ({detalleEstado}).",
                        idOperacion: request.IdOperacion,
                        entidad: entidadNormalizada,
                        idRegistro: idRegistro,
                        campo: "idAnimal",
                        idExistente: dupGen.IdGenealogia,
                        versionServidor: dupGen.VersionRegistro);
                }
                break;
            }
        }

        return null;
    }

    private static readonly HashSet<string> SyncMaleSexes = new(StringComparer.OrdinalIgnoreCase)
    {
        "macho", "masculino", "m", "male"
    };

    private static readonly HashSet<string> SyncFemaleSexes = new(StringComparer.OrdinalIgnoreCase)
    {
        "hembra", "femenino", "h", "f", "female"
    };

    private static readonly HashSet<string> SyncUnknownSexes = new(StringComparer.OrdinalIgnoreCase)
    {
        "desconocido", "desconocida", "unknown", "nd", "n/a", "indefinido", "indeterminado", "sin especificar"
    };

    private static bool IsSyncValidFatherSex(string? sexo) =>
        string.IsNullOrWhiteSpace(sexo) || SyncUnknownSexes.Contains(sexo.Trim()) || SyncMaleSexes.Contains(sexo.Trim());

    private static bool IsSyncValidMotherSex(string? sexo) =>
        string.IsNullOrWhiteSpace(sexo) || SyncUnknownSexes.Contains(sexo.Trim()) || SyncFemaleSexes.Contains(sexo.Trim());

    private async Task<IActionResult?> ValidateGenealogyForSyncAsync(
        GenealogiaAnimal gen,
        Guid expectedRanchoId,
        CancellationToken ct)
    {
        if (gen.IdAnimal == Guid.Empty)
            return this.ValidationError("El identificador del animal (idAnimal) es obligatorio.", "idAnimal");

        var animal = await db.Animales.AsNoTracking()
            .FirstOrDefaultAsync(a => a.IdAnimal == gen.IdAnimal, ct);
        if (animal is null || animal.IdRancho != expectedRanchoId || animal.EliminadoEn.HasValue)
            return ForbidRanchMismatch();

        if (!gen.IdPadre.HasValue && !gen.IdMadre.HasValue)
            return this.ValidationError("Debe especificar al menos un padre (idPadre) o una madre (idMadre).");

        if (gen.IdPadre == Guid.Empty || gen.IdMadre == Guid.Empty)
            return this.ValidationError("Los identificadores de padre y madre no pueden ser GUID vacíos.");

        if (gen.IdPadre == gen.IdAnimal || gen.IdMadre == gen.IdAnimal)
            return this.ValidationError("Un animal no puede ser su propio padre o madre.");

        if (gen.IdPadre.HasValue && gen.IdPadre == gen.IdMadre)
            return this.ValidationError("El padre y la madre no pueden ser el mismo animal.");

        gen.Observaciones = string.IsNullOrWhiteSpace(gen.Observaciones) ? null : gen.Observaciones.Trim();
        if (gen.Observaciones is not null && gen.Observaciones.Length > GenealogiaService.MaxObservacionesLength)
            return this.ValidationError($"Las observaciones no pueden exceder {GenealogiaService.MaxObservacionesLength} caracteres.", "observaciones");

        var fatherDocumentError = GenealogiaService.ValidateDocument(gen.IdPadre, gen.FuentePadre, gen.ObservacionesPadre, "padre");
        if (fatherDocumentError is not null)
            return this.ValidationError(fatherDocumentError, "documentoPadre");
        var motherDocumentError = GenealogiaService.ValidateDocument(gen.IdMadre, gen.FuenteMadre, gen.ObservacionesMadre, "madre");
        if (motherDocumentError is not null)
            return this.ValidationError(motherDocumentError, "documentoMadre");

        if (gen.IdPadre is { } padreId)
        {
            var padre = await db.Animales.AsNoTracking()
                .FirstOrDefaultAsync(a => a.IdAnimal == padreId && a.IdRancho == expectedRanchoId && a.EliminadoEn == null, ct);
            if (padre is null)
                return ForbidRanchMismatch();
            if (!IsSyncValidFatherSex(padre.Sexo))
                return this.ValidationError("El padre especificado debe ser de sexo macho.", "idPadre");
            if (animal.FechaNacimiento.HasValue && padre.FechaNacimiento.HasValue &&
                padre.FechaNacimiento.Value.Date >= animal.FechaNacimiento.Value.Date)
                return this.ValidationError("La fecha de nacimiento del padre debe ser anterior a la fecha de nacimiento del animal descendiente.", "idPadre");
        }

        if (gen.IdMadre is { } madreId)
        {
            var madre = await db.Animales.AsNoTracking()
                .FirstOrDefaultAsync(a => a.IdAnimal == madreId && a.IdRancho == expectedRanchoId && a.EliminadoEn == null, ct);
            if (madre is null)
                return ForbidRanchMismatch();
            if (!IsSyncValidMotherSex(madre.Sexo))
                return this.ValidationError("La madre especificada debe ser de sexo hembra.", "idMadre");
            if (animal.FechaNacimiento.HasValue && madre.FechaNacimiento.HasValue &&
                madre.FechaNacimiento.Value.Date >= animal.FechaNacimiento.Value.Date)
                return this.ValidationError("La fecha de nacimiento de la madre debe ser anterior a la fecha de nacimiento del animal descendiente.", "idMadre");
        }

        if (await CreatesGenealogyCycleAsync(gen.IdAnimal, gen.IdPadre, gen.IdMadre, expectedRanchoId, gen.IdGenealogia, ct))
            return this.ValidationError("La relación solicitada genera un ciclo genealógico: el animal descendiente ya es ancestro de uno de sus progenitores.");

        return null;
    }

    private async Task<bool> CreatesGenealogyCycleAsync(
        Guid idAnimal,
        Guid? idPadre,
        Guid? idMadre,
        Guid idRancho,
        Guid excludeGenealogyId,
        CancellationToken ct)
    {
        var visited = new HashSet<Guid>();
        var frontier = new List<Guid>();

        if (idPadre is { } p && visited.Add(p)) frontier.Add(p);
        if (idMadre is { } m && visited.Add(m)) frontier.Add(m);

        while (frontier.Count > 0)
        {
            if (frontier.Contains(idAnimal)) return true;

            var levelRels = await (
                from g in db.GenealogiasAnimales.AsNoTracking()
                join a in db.Animales.AsNoTracking() on g.IdAnimal equals a.IdAnimal
                where g.EliminadoEn == null
                      && g.IdGenealogia != excludeGenealogyId
                      && a.EliminadoEn == null
                      && a.IdRancho == idRancho
                      && frontier.Contains(g.IdAnimal)
                select new { g.IdPadre, g.IdMadre }
            ).ToListAsync(ct);

            var nextFrontier = new List<Guid>();
            foreach (var rel in levelRels)
            {
                if (rel.IdPadre is { } nextP)
                {
                    if (nextP == idAnimal) return true;
                    if (visited.Add(nextP)) nextFrontier.Add(nextP);
                }
                if (rel.IdMadre is { } nextM)
                {
                    if (nextM == idAnimal) return true;
                    if (visited.Add(nextM)) nextFrontier.Add(nextM);
                }
            }

            frontier = nextFrontier;
        }

        return false;
    }

    private IActionResult ForbidRanchMismatch() =>
        this.ForbiddenProblem("El recurso relacionado no está disponible.", "AUTH_FORBIDDEN");

    private async Task<object?> FindEntityByIdAsync(string entidadNormalizada, Guid idRegistro, CancellationToken ct) =>
        entidadNormalizada switch
        {
            nameof(Animal) => await db.Animales.FindAsync([idRegistro], ct),
            nameof(Lote) => await db.Lotes.FindAsync([idRegistro], ct),
            nameof(Potrero) => await db.Potreros.FindAsync([idRegistro], ct),
            nameof(Rancho) => await db.Ranchos.FindAsync([idRegistro], ct),
            nameof(EventoSanitario) => await db.EventosSanitarios.FindAsync([idRegistro], ct),
            nameof(Tratamiento) => await db.Tratamientos.FindAsync([idRegistro], ct),
            nameof(Recordatorio) => await db.Recordatorios.FindAsync([idRegistro], ct),
            nameof(Alimentacion) => await db.Alimentaciones.FindAsync([idRegistro], ct),
            nameof(MovimientoAnimal) => await db.MovimientosAnimales.FindAsync([idRegistro], ct),
            nameof(Pesaje) => await db.Pesajes.FindAsync([idRegistro], ct),
            nameof(GenealogiaAnimal) => await db.GenealogiasAnimales.FindAsync([idRegistro], ct),
            nameof(EventoReproductivo) => await db.EventosReproductivos.FindAsync([idRegistro], ct),
            _ => null
        };

    private async Task<object?> FindEntityByIdAsNoTrackingAsync(string entidadNormalizada, Guid idRegistro, CancellationToken ct) =>
        entidadNormalizada switch
        {
            nameof(Animal) => await db.Animales.AsNoTracking().FirstOrDefaultAsync(x => x.IdAnimal == idRegistro, ct),
            nameof(Lote) => await db.Lotes.AsNoTracking().FirstOrDefaultAsync(x => x.IdLote == idRegistro, ct),
            nameof(Potrero) => await db.Potreros.AsNoTracking().FirstOrDefaultAsync(x => x.IdPotrero == idRegistro, ct),
            nameof(Rancho) => await db.Ranchos.AsNoTracking().FirstOrDefaultAsync(x => x.IdRancho == idRegistro, ct),
            nameof(EventoSanitario) => await db.EventosSanitarios.AsNoTracking().FirstOrDefaultAsync(x => x.IdEventoSanitario == idRegistro, ct),
            nameof(Tratamiento) => await db.Tratamientos.AsNoTracking().FirstOrDefaultAsync(x => x.IdTratamiento == idRegistro, ct),
            nameof(Recordatorio) => await db.Recordatorios.AsNoTracking().FirstOrDefaultAsync(x => x.IdRecordatorio == idRegistro, ct),
            nameof(Alimentacion) => await db.Alimentaciones.AsNoTracking().FirstOrDefaultAsync(x => x.IdAlimentacion == idRegistro, ct),
            nameof(MovimientoAnimal) => await db.MovimientosAnimales.AsNoTracking().FirstOrDefaultAsync(x => x.IdMovimiento == idRegistro, ct),
            nameof(Pesaje) => await db.Pesajes.AsNoTracking().FirstOrDefaultAsync(x => x.IdPesaje == idRegistro, ct),
            nameof(GenealogiaAnimal) => await db.GenealogiasAnimales.AsNoTracking().FirstOrDefaultAsync(x => x.IdGenealogia == idRegistro, ct),
            nameof(EventoReproductivo) => await db.EventosReproductivos.AsNoTracking().FirstOrDefaultAsync(x => x.IdEventoReproductivo == idRegistro, ct),
            _ => null
        };

    private IActionResult SyncRecordNotFound() =>
        this.NotFoundProblem("El recurso solicitado no está disponible.", "RESOURCE_NOT_FOUND");

    private Task<Guid?> ResolveSyncRecordRanchAsync(string entity, Guid recordId, CancellationToken ct) =>
        Enum.TryParse<RanchResource>(entity, out var resource)
            ? new RanchAccessService(db).ResolveResourceRanchAsync(resource, recordId, ct)
            : Task.FromResult<Guid?>(null);

    private static object CreateEntity(string entity) => entity switch
    {
        nameof(Animal) => new Animal(),
        nameof(Lote) => new Lote(),
        nameof(Potrero) => new Potrero(),
        nameof(Rancho) => new Rancho(),
        nameof(EventoSanitario) => new EventoSanitario(),
        nameof(Tratamiento) => new Tratamiento(),
        nameof(Recordatorio) => new Recordatorio(),
        nameof(Alimentacion) => new Alimentacion(),
        nameof(MovimientoAnimal) => new MovimientoAnimal(),
        nameof(Pesaje) => new Pesaje(),
        nameof(GenealogiaAnimal) => new GenealogiaAnimal(),
        nameof(EventoReproductivo) => new EventoReproductivo(),
        _ => throw new InvalidOperationException("Entidad no soportada.")
    };

    private static void PrepareEntityForCreate(
        object entity,
        OperacionSyncRequest request,
        Guid idUsuarioJwt,
        DateTime ahora)
    {
        var targetId = request.IdRegistro is { } regId && regId != Guid.Empty
            ? regId
            : Guid.NewGuid();

        switch (entity)
        {
            case Animal a:
                a.IdAnimal = targetId;
                a.IdRancho = request.IdRancho;
                a.IdAutor = idUsuarioJwt;
                a.CreadoEn = ahora;
                if (a.FechaIngreso == default) a.FechaIngreso = ahora.Date;
                if (string.IsNullOrWhiteSpace(a.Procedencia)) a.Procedencia = nameof(ProcedenciaAnimal.PROPIO);
                if (string.IsNullOrWhiteSpace(a.Estado)) a.Estado = "Activo";
                a.VersionRegistro = 1;
                a.EliminadoEn = null;
                break;

            case Lote l:
                l.IdLote = targetId;
                l.IdRancho = request.IdRancho;
                l.IdAutor = idUsuarioJwt;
                l.CreadoEn = ahora;
                if (string.IsNullOrWhiteSpace(l.Estado)) l.Estado = "Activo";
                l.VersionRegistro = 1;
                l.EliminadoEn = null;
                break;

            case Potrero p:
                p.IdPotrero = targetId;
                p.IdRancho = request.IdRancho;
                p.IdAutor = idUsuarioJwt;
                p.CreadoEn = ahora;
                p.VersionRegistro = 1;
                p.EliminadoEn = null;
                break;

            case Rancho r:
                r.IdRancho = request.IdRancho != Guid.Empty ? request.IdRancho : targetId;
                r.IdAutor = idUsuarioJwt;
                r.CreadoEn = ahora;
                if (string.IsNullOrWhiteSpace(r.Estado)) r.Estado = "Activo";
                r.VersionRegistro = 1;
                r.EliminadoEn = null;
                break;

            case EventoSanitario e:
                e.IdEventoSanitario = targetId;
                e.IdAutor = idUsuarioJwt;
                e.Fecha = e.Fecha == default ? ahora : ApiProblemResults.EnsureUtc(e.Fecha);
                e.CreadoEn = ahora;
                e.VersionRegistro = 1;
                e.EliminadoEn = null;
                break;

            case Tratamiento t:
                t.IdTratamiento = targetId;
                t.IdAutor = idUsuarioJwt;
                t.FechaInicio = t.FechaInicio == default ? ahora : ApiProblemResults.EnsureUtc(t.FechaInicio);
                if (t.FechaFin.HasValue) t.FechaFin = ApiProblemResults.EnsureUtc(t.FechaFin.Value);
                t.CreadoEn = ahora;
                t.VersionRegistro = 1;
                t.EliminadoEn = null;
                break;

            case Recordatorio rec:
                rec.IdRecordatorio = targetId;
                rec.IdRancho = request.IdRancho;
                rec.IdAutor = idUsuarioJwt;
                rec.FechaProgramada = rec.FechaProgramada == default ? ahora : ApiProblemResults.EnsureUtc(rec.FechaProgramada);
                if (rec.FechaCompletado.HasValue) rec.FechaCompletado = ApiProblemResults.EnsureUtc(rec.FechaCompletado.Value);
                rec.CreadoEn = ahora;
                rec.VersionRegistro = 1;
                rec.EliminadoEn = null;
                break;

            case Alimentacion al:
                al.IdAlimentacion = targetId;
                al.IdAutor = idUsuarioJwt;
                al.Inicio = al.Inicio == default ? ahora : ApiProblemResults.EnsureUtc(al.Inicio);
                if (al.Fin.HasValue) al.Fin = ApiProblemResults.EnsureUtc(al.Fin.Value);
                al.CreadoEn = ahora;
                al.VersionRegistro = 1;
                al.EliminadoEn = null;
                break;

            case MovimientoAnimal mov:
                mov.IdMovimiento = targetId;
                mov.IdAutor = idUsuarioJwt;
                mov.Fecha = ApiProblemResults.EnsureUtc(mov.Fecha);
                mov.CreadoEn = ahora;
                mov.VersionRegistro = 1;
                mov.EliminadoEn = null;
                break;

            case Pesaje pesaje:
                pesaje.IdPesaje = targetId;
                pesaje.IdAutor = idUsuarioJwt;
                pesaje.Fecha = pesaje.Fecha == default ? ahora : ApiProblemResults.EnsureUtc(pesaje.Fecha);
                if (string.IsNullOrWhiteSpace(pesaje.FuenteBascula)) pesaje.FuenteBascula = "Báscula registrada en campo";
                if (string.IsNullOrWhiteSpace(pesaje.Responsable)) pesaje.Responsable = "Operador de campo";
                pesaje.OrigenPesaje = Pesaje.OrigenManual;
                pesaje.CreadoEn = ahora;
                pesaje.VersionRegistro = 1;
                pesaje.EliminadoEn = null;
                break;

            case GenealogiaAnimal gen:
                gen.IdGenealogia = targetId;
                gen.IdAutor = idUsuarioJwt;
                gen.Observaciones = string.IsNullOrWhiteSpace(gen.Observaciones) ? null : gen.Observaciones.Trim();
                gen.CreadoEn = ahora;
                gen.VersionRegistro = 1;
                gen.EliminadoEn = null;
                break;

            case EventoReproductivo er:
                er.IdEventoReproductivo = targetId;
                er.IdAutor = idUsuarioJwt;
                er.Tipo = er.Tipo?.Trim() ?? string.Empty;
                er.Fecha = er.Fecha == default ? ahora : ApiProblemResults.EnsureUtc(er.Fecha);
                er.Resultado = string.IsNullOrWhiteSpace(er.Resultado) ? null : er.Resultado.Trim();
                er.Observaciones = string.IsNullOrWhiteSpace(er.Observaciones) ? null : er.Observaciones.Trim();
                er.CreadoEn = ahora;
                er.VersionRegistro = 1;
                er.EliminadoEn = null;
                break;
        }
    }

    private static Guid GetEntityPrimaryKeyGuid(string entidadNormalizada, object entity) =>
        entity switch
        {
            Animal a => a.IdAnimal,
            Lote l => l.IdLote,
            Potrero p => p.IdPotrero,
            Rancho r => r.IdRancho,
            EventoSanitario e => e.IdEventoSanitario,
            Tratamiento t => t.IdTratamiento,
            Recordatorio rec => rec.IdRecordatorio,
            Alimentacion al => al.IdAlimentacion,
            MovimientoAnimal mov => mov.IdMovimiento,
            Pesaje pesaje => pesaje.IdPesaje,
            GenealogiaAnimal gen => gen.IdGenealogia,
            EventoReproductivo er => er.IdEventoReproductivo,
            _ => throw new InvalidOperationException($"Entidad desconocida: {entidadNormalizada}")
        };

    private static long GetEntityVersion(object entity) =>
        entity switch
        {
            Animal a => a.VersionRegistro,
            Lote l => l.VersionRegistro,
            Potrero p => p.VersionRegistro,
            Rancho r => r.VersionRegistro,
            EventoSanitario e => e.VersionRegistro,
            Tratamiento t => t.VersionRegistro,
            Recordatorio rec => rec.VersionRegistro,
            Alimentacion al => al.VersionRegistro,
            MovimientoAnimal mov => mov.VersionRegistro,
            Pesaje pesaje => pesaje.VersionRegistro,
            GenealogiaAnimal gen => gen.VersionRegistro,
            EventoReproductivo er => er.VersionRegistro,
            _ => 1
        };

    private static void SetEntityVersion(object entity, long version)
    {
        switch (entity)
        {
            case Animal a: a.VersionRegistro = version; break;
            case Lote l: l.VersionRegistro = version; break;
            case Potrero p: p.VersionRegistro = version; break;
            case Rancho r: r.VersionRegistro = version; break;
            case EventoSanitario e: e.VersionRegistro = version; break;
            case Tratamiento t: t.VersionRegistro = version; break;
            case Recordatorio rec: rec.VersionRegistro = version; break;
            case Alimentacion al: al.VersionRegistro = version; break;
            case MovimientoAnimal mov: mov.VersionRegistro = version; break;
            case Pesaje pesaje: pesaje.VersionRegistro = version; break;
            case GenealogiaAnimal gen: gen.VersionRegistro = version; break;
            case EventoReproductivo er: er.VersionRegistro = version; break;
        }
    }

    private static DateTime? GetEntityDeletedAt(object entity) =>
        entity switch
        {
            Animal a => a.EliminadoEn,
            Lote l => l.EliminadoEn,
            Potrero p => p.EliminadoEn,
            Rancho r => r.EliminadoEn,
            EventoSanitario e => e.EliminadoEn,
            Tratamiento t => t.EliminadoEn,
            Recordatorio rec => rec.EliminadoEn,
            Alimentacion al => al.EliminadoEn,
            MovimientoAnimal mov => mov.EliminadoEn,
            Pesaje pesaje => pesaje.EliminadoEn,
            GenealogiaAnimal gen => gen.EliminadoEn,
            EventoReproductivo er => er.EliminadoEn,
            _ => null
        };

    private static void SetEntityDeletedAt(object entity, DateTime deletedAt)
    {
        switch (entity)
        {
            case Animal a: a.EliminadoEn = deletedAt; break;
            case Lote l: l.EliminadoEn = deletedAt; break;
            case Potrero p: p.EliminadoEn = deletedAt; break;
            case Rancho r: r.EliminadoEn = deletedAt; break;
            case EventoSanitario e: e.EliminadoEn = deletedAt; break;
            case Tratamiento t: t.EliminadoEn = deletedAt; break;
            case Recordatorio rec: rec.EliminadoEn = deletedAt; break;
            case Alimentacion al: al.EliminadoEn = deletedAt; break;
            case MovimientoAnimal mov: mov.EliminadoEn = deletedAt; break;
            case Pesaje pesaje: pesaje.EliminadoEn = deletedAt; break;
            case GenealogiaAnimal gen: gen.EliminadoEn = deletedAt; break;
            case EventoReproductivo er: er.EliminadoEn = deletedAt; break;
        }
    }

    private static string? NormalizeEntityName(string? input)
    {
        if (string.IsNullOrWhiteSpace(input)) return null;
        return input.Trim().ToLowerInvariant() switch
        {
            "animal" or "animales" or "cattle" => nameof(Animal),
            "lote" or "lotes" or "lots" => nameof(Lote),
            "potrero" or "potreros" or "pastures" => nameof(Potrero),
            "rancho" or "ranchos" or "ranches" => nameof(Rancho),
            "eventosanitario" or "eventos-sanitarios" or "healthrecords" => nameof(EventoSanitario),
            "tratamiento" or "tratamientos" or "treatments" => nameof(Tratamiento),
            "recordatorio" or "recordatorios" or "alerts" => nameof(Recordatorio),
            "alimentacion" or "alimentaciones" or "feedingrecords" => nameof(Alimentacion),
            "movimientoanimal" or "movimientos-animales" or "movements" => nameof(MovimientoAnimal),
            "pesaje" or "pesajes" or "weighing" or "weighings" => nameof(Pesaje),
            "genealogia" or "genealogias" or "genealogiaanimal" or "genealogy" => nameof(GenealogiaAnimal),
            "eventoreproductivo" or "eventos-reproductivos" or "reproductionrecords" => nameof(EventoReproductivo),
            _ => null
        };
    }

    private static string? NormalizeOperation(string? input)
    {
        if (string.IsNullOrWhiteSpace(input)) return null;
        return input.Trim().ToUpperInvariant() switch
        {
            "CREAR" or "CREATE" or "ALTA" => "Crear",
            "ACTUALIZAR" or "UPDATE" or "MODIFICAR" => "Actualizar",
            "ELIMINAR" or "DELETE" or "BAJA" => "Eliminar",
            _ => null
        };
    }

    public static string ComputeRequestHash(
        Guid idUsuarioJwt,
        Guid idRancho,
        string idDispositivo,
        string entidadNormalizada,
        Guid? idRegistro,
        string operacionNormalizada,
        long? versionBase,
        JsonElement payload)
    {
        var opCanonical = NormalizeOperation(operacionNormalizada) ?? operacionNormalizada;
        var canonicalPayload = CanonicalizeJson(payload);
        var idRegStr = idRegistro.HasValue && idRegistro.Value != Guid.Empty
            ? idRegistro.Value.ToString("D")
            : string.Empty;
        var verStr = versionBase?.ToString(CultureInfo.InvariantCulture) ?? string.Empty;

        var canonical = $"{idUsuarioJwt:D}|{idRancho:D}|{idDispositivo.Trim()}|{entidadNormalizada}|{idRegStr}|{opCanonical}|{verStr}|{canonicalPayload}";
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(canonical));
        return Convert.ToHexStringLower(bytes);
    }

    public static string CanonicalizeJson(JsonElement element)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Undefined:
            case JsonValueKind.Null:
                return "null";

            case JsonValueKind.True:
                return "true";

            case JsonValueKind.False:
                return "false";

            case JsonValueKind.Number:
                if (element.TryGetDecimal(out var dec))
                    return dec.ToString(CultureInfo.InvariantCulture);
                return element.GetRawText();

            case JsonValueKind.String:
                return JsonSerializer.Serialize(element.GetString());

            case JsonValueKind.Array:
            {
                var items = new List<string>();
                foreach (var item in element.EnumerateArray())
                {
                    items.Add(CanonicalizeJson(item));
                }
                return $"[{string.Join(",", items)}]";
            }

            case JsonValueKind.Object:
            {
                var sortedProps = element.EnumerateObject()
                    .OrderBy(p => p.Name, StringComparer.Ordinal)
                    .Select(p => $"{JsonSerializer.Serialize(p.Name)}:{CanonicalizeJson(p.Value)}");
                return $"{{{string.Join(",", sortedProps)}}}";
            }

            default:
                return element.GetRawText();
        }
    }
}
