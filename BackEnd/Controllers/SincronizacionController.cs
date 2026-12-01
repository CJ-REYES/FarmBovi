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
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/sync")]
public sealed partial class SincronizacionController(
    FarmDbContext db,
    RanchAccessService access,
    ILogger<SincronizacionController>? logger = null,
    GenealogiaService? genealogiaService = null,
    FarmDomainValidationService? domainValidationService = null) : ControllerBase
{
    private readonly GenealogiaService _genealogiaService = genealogiaService ?? new GenealogiaService(db, access);
    private readonly FarmDomainValidationService _domainValidationService = domainValidationService ?? new FarmDomainValidationService(db);

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true
    };

    [GeneratedRegex(@"^[A-Za-z0-9._:@\-]{3,120}$")]
    private static partial Regex DeviceIdFormatRegex();

    /// <summary>
    /// Lista blanca explícita de propiedades editables por entidad en ApplyPartialUpdate.
    /// Bloquea claves primarias, IdRancho, IdAutor, CreadoEn, VersionRegistro y EliminadoEn.
    /// </summary>
    private static readonly IReadOnlyDictionary<string, HashSet<string>> AllowedUpdateProperties =
        new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase)
        {
            [nameof(Animal)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Animal.IdLote),
                nameof(Animal.Arete),
                nameof(Animal.Raza),
                nameof(Animal.Sexo),
                nameof(Animal.FechaNacimiento),
                nameof(Animal.FechaIngreso),
                nameof(Animal.Procedencia),
                nameof(Animal.ProcedenciaDetalle),
                nameof(Animal.ProcedenciaDetalleJson),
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
            [nameof(Rancho)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Rancho.Nombre),
                nameof(Rancho.UbicacionGeneral),
                nameof(Rancho.Estado)
            },
            [nameof(GenealogiaAnimal)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(GenealogiaAnimal.IdPadre),
                nameof(GenealogiaAnimal.IdMadre),
                nameof(GenealogiaAnimal.Observaciones)
            },
            [nameof(EventoReproductivo)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(EventoReproductivo.IdSemental),
                nameof(EventoReproductivo.Tipo),
                nameof(EventoReproductivo.Fecha),
                nameof(EventoReproductivo.Resultado),
                nameof(EventoReproductivo.Observaciones)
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
                nameof(Tratamiento.Tipo),
                nameof(Tratamiento.Medicamento),
                nameof(Tratamiento.Dosis)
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
                nameof(Pesaje.Observaciones),
                nameof(Pesaje.OrigenPesaje)
            },
            [nameof(Reproduccion)] = new(StringComparer.OrdinalIgnoreCase)
            {
                nameof(Reproduccion.TipoEvento),
                nameof(Reproduccion.Fecha),
                nameof(Reproduccion.Observaciones)
            }
        };

    [HttpPost("operaciones")]
    public async Task<IActionResult> RecibirOperacion([FromBody] OperacionSyncRequest request, CancellationToken ct)
    {
        var (idUsuarioJwt, authError) = await ValidateAuthenticatedUserAsync(ct);
        if (authError is not null) return authError;
        if (request.IdOperacion == Guid.Empty)
            return BadRequest("El identificador de operación (idOperacion) es obligatorio.");
        var (idDispositivo, deviceError) = ValidateDeviceIdentity(request.IdDispositivo);
        if (deviceError is not null) return deviceError;
        var ranchError = await ValidateRanchMembershipAsync(idUsuarioJwt, request.IdRancho, ct);
        if (ranchError is not null) return ranchError;
        var entidadNormalizada = NormalizeEntityName(request.Entidad);
        if (entidadNormalizada is null)
            return BadRequest($"La entidad '{request.Entidad}' no está soportada para sincronización.");
        var operacionEstandar = NormalizeOperation(request.ResolverOperacionBruta());
        if (operacionEstandar is null)
            return BadRequest($"La operación '{request.ResolverOperacionBruta()}' no es válida. Usa Crear, Actualizar o Eliminar.");
        if (entidadNormalizada == nameof(Rancho) && (operacionEstandar is "Actualizar" or "Eliminar") &&
            !await access.IsAdminAsync(idUsuarioJwt, request.IdRancho, ct))
            return Forbid();
        var isCreatingNewRanch = entidadNormalizada == nameof(Rancho) && operacionEstandar == "Crear";
        if (isCreatingNewRanch)
        {
            if (request.IdRancho == Guid.Empty)
                return BadRequest("El identificador del rancho (idRancho) es obligatorio.");

            var existingRanch = await db.Ranchos.AsNoTracking()
                .AnyAsync(r => r.IdRancho == request.IdRancho, ct);
            if (existingRanch)
            {
                var existingRanchError = await ValidateRanchMembershipAsync(idUsuarioJwt, request.IdRancho, ct);
                if (existingRanchError is not null) return existingRanchError;
            }
        }
        else
        {
            var membershipError = await ValidateRanchMembershipAsync(idUsuarioJwt, request.IdRancho, ct);
            if (membershipError is not null) return membershipError;
        }

        if (entidadNormalizada == nameof(Rancho) && operacionEstandar is "Actualizar" or "Eliminar")
        {
            if (!await access.IsAdminAsync(idUsuarioJwt, request.IdRancho, ct))
                return Forbid();
        }

        var payload = request.ResolverPayload();
        var hashSolicitud = ComputeRequestHash(
            idUsuarioJwt,
            request.IdRancho,
            idDispositivo,
            entidadNormalizada,
            request.IdRegistro,
            operacionEstandar,
            request.VersionBase,
            payload);
        var existente = await db.RegistrosSyncServidor.AsNoTracking()
            .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
        if (existente is not null)
        {
            return await BuildIdempotentResultAsync(existente, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
        }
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

    [HttpGet("operaciones/{idOperacion:guid}")]
    public async Task<IActionResult> ObtenerOperacion(Guid idOperacion, CancellationToken ct)
    {
        var (idUsuarioJwt, authError) = await ValidateAuthenticatedUserAsync(ct);
        if (authError is not null) return authError;
        var item = await db.RegistrosSyncServidor.AsNoTracking()
            .SingleOrDefaultAsync(r => r.IdOperacion == idOperacion, ct);
        if (item is null) return NotFound();
        var ranchError = await ValidateRanchMembershipAsync(idUsuarioJwt, item.IdRancho, ct);
        if (ranchError is not null) return ranchError;
        return Ok(item);
    }

    [HttpGet("auditoria")]
    public async Task<IActionResult> ObtenerAuditoria(
        [FromQuery] Guid idRancho,
        [FromQuery] string? entidad,
        [FromQuery] int limite = 100,
        CancellationToken ct = default)
    {
        var (idUsuarioJwt, authError) = await ValidateAuthenticatedUserAsync(ct);
        if (authError is not null) return authError;
        if (idRancho == Guid.Empty)
            return BadRequest("El parámetro idRancho es obligatorio.");
        if (limite is < 1 or > 500)
            return BadRequest("El límite debe estar entre 1 y 500.");
        var ranchError = await ValidateRanchMembershipAsync(idUsuarioJwt, idRancho, ct);
        if (ranchError is not null) return ranchError;
        var query = db.CambiosServidor.AsNoTracking()
            .Where(c => c.IdRancho == idRancho);
        if (!string.IsNullOrWhiteSpace(entidad))
        {
            var norm = NormalizeEntityName(entidad) ?? entidad.Trim();
            query = query.Where(c => c.Entidad == norm);
        }
        var items = await query
            .OrderByDescending(c => c.OcurrioEn)
            .Take(limite)
            .ToListAsync(ct);
        return Ok(items);
    }

    private (string DeviceId, IActionResult? ErrorResult) ValidateDeviceIdentity(string? rawDeviceId)
    {
        if (string.IsNullOrWhiteSpace(rawDeviceId))
            return (string.Empty, BadRequest("El identificador del dispositivo (idDispositivo) es obligatorio."));
        var normalized = rawDeviceId.Trim();
        if (!DeviceIdFormatRegex().IsMatch(normalized))
        {
            return (string.Empty, BadRequest(
                "El identificador del dispositivo (idDispositivo) debe tener entre 3 y 120 caracteres válidos (letras, números, . _ : @ -)."));
        }
        var jwtDeviceClaim = User?.FindFirstValue("device_id") ?? User?.FindFirstValue("idDispositivo");
        if (!string.IsNullOrWhiteSpace(jwtDeviceClaim) &&
            !string.Equals(jwtDeviceClaim.Trim(), normalized, StringComparison.Ordinal))
        {
            return (string.Empty, StatusCode(StatusCodes.Status403Forbidden, new
            {
                mensaje = "El dispositivo enviado no coincide con el dispositivo autorizado en el token JWT."
            }));
        }
        var headerDevice = HttpContext?.Request.Headers["X-Device-Id"].FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(headerDevice) &&
            !string.Equals(headerDevice.Trim(), normalized, StringComparison.Ordinal))
        {
            return (string.Empty, BadRequest("La cabecera X-Device-Id no coincide con idDispositivo del cuerpo."));
        }
        return (normalized, null);
    }

    private async Task<IActionResult> BuildIdempotentResultAsync(
        RegistroSyncServidor existente,
        int idUsuarioJwt,
        Guid idRancho,
        string hashSolicitud,
        string operacionEstandar,
        CancellationToken ct)
    {
        if (existente.IdUsuario != idUsuarioJwt ||
            existente.IdRancho != idRancho ||
            !string.Equals(existente.HashSolicitud, hashSolicitud, StringComparison.OrdinalIgnoreCase))
        {
            return Conflict(new
            {
                tipoConflicto = "IDEMPOTENCY_HASH_MISMATCH",
                mensaje = "El idOperacion ya fue registrado previamente con usuario, rancho, dispositivo o datos distintos.",
                idOperacion = existente.IdOperacion
            });
        }
        var cambio = await db.CambiosServidor.AsNoTracking()
            .Where(c => c.IdOperacion == existente.IdOperacion)
            .Select(c => (Guid?)c.IdCambio)
            .FirstOrDefaultAsync(ct) ?? Guid.Empty;
        JsonElement? datosElement = null;
        if (!string.Equals(operacionEstandar, "Eliminar", StringComparison.OrdinalIgnoreCase) &&
            !string.IsNullOrWhiteSpace(existente.Resultado))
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

    private async Task<(int UserId, IActionResult? ErrorResult)> ValidateAuthenticatedUserAsync(CancellationToken ct)
    {
        if (User?.Identity?.IsAuthenticated != true)
        {
            return (0, Unauthorized(new { mensaje = "Debe iniciar sesión con un token JWT válido." }));
        }
        var rawClaim = User.FindFirstValue(ClaimTypes.NameIdentifier)
            ?? User.FindFirstValue(JwtRegisteredClaimNames.Sub)
            ?? User.FindFirstValue("sub")
            ?? User.FindFirstValue("idUsuario");
        if (string.IsNullOrWhiteSpace(rawClaim) || !int.TryParse(rawClaim, out int idInt) || idInt <= 0)
        {
            return (0, Unauthorized(new { mensaje = "El token JWT no contiene un ID de usuario numérico válido." }));
        }
        var usuarioActivo = await db.Usuarios.AsNoTracking()
            .AnyAsync(u => u.Id == idInt && u.Estado.ToLower() == "activo", ct);
        if (!usuarioActivo)
        {
            return (0, Unauthorized(new { mensaje = "El usuario autenticado no existe o no está activo." }));
        }
        return (idInt, null);
    }

    private async Task<IActionResult> ProcesarCreacionAsync(
        OperacionSyncRequest request,
        int idUsuarioJwt,
        string idDispositivo,
        string entidadNormalizada,
        string operacionEstandar,
        string hashSolicitud,
        JsonElement payload,
        CancellationToken ct)
    {
        if (payload.ValueKind != JsonValueKind.Object)
            return BadRequest("El payload/datos debe ser un objeto JSON válido para Crear.");
        object entidadNueva;
        try
        {
            entidadNueva = DeserializeEntity(entidadNormalizada, payload);
        }
        catch (JsonException ex)
        {
            return BadRequest($"El payload no coincide con el esquema de {entidadNormalizada}: {ex.Message}");
        }
        var ahora = DateTime.UtcNow;
        PrepareEntityForCreate(entidadNueva, request, idUsuarioJwt, ahora);
        var isolationError = await ValidateEntityBelongsToRanchAsync(entidadNueva, request.IdRancho, isCreate: true, ct, idUsuarioJwt);
        if (isolationError is not null) return isolationError;
        var idRegistro = GetEntityPrimaryKeyGuid(entidadNormalizada, entidadNueva);
        var versionResultante = GetEntityVersion(entidadNueva);
        var despuesJson = JsonSerializer.Serialize(entidadNueva, entidadNueva.GetType(), JsonOptions);
        var idCambio = Guid.NewGuid();

        // Diagnóstico explícito previo a guardar para evitar 409 opacos en duplicados de PK/Arete/Lote/Genealogía
        var preCreateConflict = await DetectPreCreateConflictAsync(entidadNormalizada, entidadNueva, idRegistro, request, ct);
        if (preCreateConflict is not null) return preCreateConflict;

        await using var tx = db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(ct)
            : null;
        var yaRegistrada = await db.RegistrosSyncServidor.AsNoTracking()
            .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
        if (yaRegistrada is not null)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return await BuildIdempotentResultAsync(yaRegistrada, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
        }
        db.Add(entidadNueva);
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

            logger?.LogWarning(
                ex,
                "Sync CREATE DbUpdateException entidad={Entidad} idRegistro={IdRegistro} idRancho={IdRancho} idOperacion={IdOperacion}: {Detalle}",
                entidadNormalizada,
                idRegistro,
                request.IdRancho,
                request.IdOperacion,
                ex.InnerException?.Message ?? ex.Message);

            return Conflict(new
            {
                tipoConflicto = "DUPLICATE_OR_INVALID_REFERENCE",
                mensaje = "No se pudo crear el registro por restricción de unicidad o clave foránea.",
                idOperacion = request.IdOperacion,
                entidad = entidadNormalizada,
                idRegistro
            });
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
        int idUsuarioJwt,
        string idDispositivo,
        string entidadNormalizada,
        string operacionEstandar,
        string hashSolicitud,
        JsonElement payload,
        CancellationToken ct)
    {
        if (!request.IdRegistro.HasValue || request.IdRegistro.Value == Guid.Empty)
            return BadRequest($"El campo idRegistro es obligatorio para la operación {operacionEstandar}.");
        if (!request.VersionBase.HasValue || request.VersionBase.Value < 1)
            return BadRequest("Debe enviar la versión del registro (versionBase >= 1) para validar concurrencia.");
        var idRegistro = request.IdRegistro.Value;
        await using var tx = db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(ct)
            : null;
        var yaRegistrada = await db.RegistrosSyncServidor.AsNoTracking()
            .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
        if (yaRegistrada is not null)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return await BuildIdempotentResultAsync(yaRegistrada, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
        }
        var existente = await FindEntityByIdAsync(entidadNormalizada, idRegistro, ct);
        if (existente is null)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return NotFound($"No se encontró el registro '{idRegistro}' en la entidad '{entidadNormalizada}'.");
        }
        var isolationError = await ValidateEntityBelongsToRanchAsync(existente, request.IdRancho, isCreate: false, ct, idUsuarioJwt);
        if (isolationError is not null)
        {
            if (tx is not null) await tx.RollbackAsync(ct);
            return isolationError;
        }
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
            if (payload.ValueKind != JsonValueKind.Object)
            {
                if (tx is not null) await tx.RollbackAsync(ct);
                return BadRequest("El payload/datos debe ser un objeto JSON válido para Actualizar.");
            }
            ApplyPartialUpdate(existente, payload);
            var postUpdateIsolation = await ValidateEntityBelongsToRanchAsync(existente, request.IdRancho, isCreate: false, ct, idUsuarioJwt);
            if (postUpdateIsolation is not null)
            {
                if (tx is not null) await tx.RollbackAsync(ct);
                db.ChangeTracker.Clear();
                return postUpdateIsolation;
            }
        }
        else
        {
            SetEntityDeletedAt(existente, ahora);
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
            var concurrentOp = await db.RegistrosSyncServidor.AsNoTracking()
                .SingleOrDefaultAsync(r => r.IdOperacion == request.IdOperacion, ct);
            if (concurrentOp is not null)
            {
                return await BuildIdempotentResultAsync(concurrentOp, idUsuarioJwt, request.IdRancho, hashSolicitud, operacionEstandar, ct);
            }
            var actualEnServidor = await FindEntityByIdAsNoTrackingAsync(entidadNormalizada, idRegistro, ct);
            if (actualEnServidor is null)
                return NotFound($"El registro '{idRegistro}' ya no existe en el servidor.");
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

            logger?.LogWarning(
                ex,
                "Sync {Operacion} DbUpdateException entidad={Entidad} idRegistro={IdRegistro} idRancho={IdRancho} idOperacion={IdOperacion}: {Detalle}",
                operacionEstandar,
                entidadNormalizada,
                idRegistro,
                request.IdRancho,
                request.IdOperacion,
                ex.InnerException?.Message ?? ex.Message);

            return Conflict(new
            {
                tipoConflicto = "CONSTRAINT_VIOLATION",
                mensaje = "No se pudo aplicar el cambio por una restricción de integridad en la base de datos.",
                idOperacion = request.IdOperacion,
                entidad = entidadNormalizada,
                idRegistro
            });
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
        int idUsuarioJwt,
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
            foreach (var d in diffsPorHistorial)
            {
                var valorCliente = TryGetNestedJsonValue(datosCliente, d.Campo, out var valCli)
                    ? valCli.Clone()
                    : d.ValorCliente;
                porCampo[d.Campo] = new CampoConflictoDto(d.Campo, d.ValorServidor, valorCliente);
            }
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
        name.Equals("idRancho", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idGenealogia", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idEventoSanitario", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idTratamiento", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idRecordatorio", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idAlimentacion", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idMovimiento", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idPesaje", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("idReproduccion", StringComparison.OrdinalIgnoreCase);

    public static void ApplyPartialUpdate(object entity, JsonElement datos)
    {
        var type = entity.GetType();
        if (!AllowedUpdateProperties.TryGetValue(type.Name, out var whitelist))
            return;
        var props = type.GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Where(p => p.CanWrite && whitelist.Contains(p.Name))
            .ToDictionary(p => p.Name, p => p, StringComparer.OrdinalIgnoreCase);
        foreach (var jsonProp in datos.EnumerateObject())
        {
            if (!whitelist.Contains(jsonProp.Name)) continue;
            if (!props.TryGetValue(jsonProp.Name, out var propInfo)) continue;
            var value = JsonSerializer.Deserialize(jsonProp.Value.GetRawText(), propInfo.PropertyType, JsonOptions);
            propInfo.SetValue(entity, value);
        }
    }

    private async Task<IActionResult?> ValidateEntityBelongsToRanchAsync(
        object entity,
        Guid expectedRanchoId,
        bool isCreate,
        CancellationToken ct,
        int? userId = null)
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
            case Animal a:
            {
                if (a.IdRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                if (a.IdLote.HasValue && a.IdLote.Value != Guid.Empty)
                {
                    var loteOk = await db.Lotes.AsNoTracking()
                        .AnyAsync(l => l.IdLote == a.IdLote.Value && l.IdRancho == expectedRanchoId && l.EliminadoEn == null, ct);
                    if (!loteOk)
                        return BadRequest("El lote asignado al animal no existe o no pertenece al rancho autorizado.");
                }
                if (!ProcedenciaAnimalCatalog.TryNormalize(a.Procedencia, out var canonicalProc))
                {
                    return BadRequest("La procedencia debe pertenecer al catálogo permitido: PROPIO, COMPRADO, NACIDO, DONADO, TRANSFERIDO, INTERCAMBIO, HEREDADO u OTRO.");
                }
                var (normalizedDetailJson, detailError) = ProcedenciaAnimalCatalog.ValidateAndNormalizeDetail(
                    canonicalProc,
                    a.ProcedenciaDetalle,
                    a.FechaNacimiento,
                    a.FechaIngreso == default ? DateTime.UtcNow.Date : a.FechaIngreso);
                if (detailError is not null)
                    return BadRequest(detailError);
                a.Procedencia = ProcedenciaAnimalCatalog.ToCanonicalString(canonicalProc);
                a.ProcedenciaDetalleJson = normalizedDetailJson;
                return null;
            }
            case GenealogiaAnimal gen:
            {
                if (gen.IdAnimal == Guid.Empty)
                    return BadRequest("El identificador del animal (idAnimal) es obligatorio.");

                var animalRancho = await db.Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == gen.IdAnimal && a.EliminadoEn == null)
                    .Select(a => (Guid?)a.IdRancho)
                    .FirstOrDefaultAsync(ct);

                if (animalRancho is null)
                    return BadRequest("El animal descendiente especificado no existe o está eliminado.");

                if (animalRancho.Value != expectedRanchoId)
                    return ForbidRanchMismatch();

                if (gen.IdPadre is { } padreId && padreId != Guid.Empty)
                {
                    var padreRancho = await db.Animales.AsNoTracking()
                        .Where(a => a.IdAnimal == padreId && a.EliminadoEn == null)
                        .Select(a => (Guid?)a.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (padreRancho is not null && padreRancho.Value != expectedRanchoId)
                        return ForbidRanchMismatch();
                }

                if (gen.IdMadre is { } madreId && madreId != Guid.Empty)
                {
                    var madreRancho = await db.Animales.AsNoTracking()
                        .Where(a => a.IdAnimal == madreId && a.EliminadoEn == null)
                        .Select(a => (Guid?)a.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (madreRancho is not null && madreRancho.Value != expectedRanchoId)
                        return ForbidRanchMismatch();
                }

                if (gen.Observaciones is { Length: > GenealogiaService.MaxObservacionesLength })
                    return BadRequest($"Las observaciones no pueden exceder {GenealogiaService.MaxObservacionesLength} caracteres.");

                var effectiveUserId = userId ?? gen.IdAutor;
                var validation = await _genealogiaService.ValidarParentescoAsync(
                    gen.IdAnimal,
                    gen.IdPadre,
                    gen.IdMadre,
                    effectiveUserId,
                    ct);

                if (validation.Status == GenealogiaOperationStatus.Forbidden)
                    return ForbidRanchMismatch();

                if (validation.Status == GenealogiaOperationStatus.BadRequest)
                    return BadRequest(validation.Error ?? "Relación genealógica inválida.");

                return null;
            }
            case Recordatorio rec:
                if (rec.IdRancho != expectedRanchoId)
                    return ForbidRanchMismatch();

                if (rec.IdAnimal is { } reminderAnimalId)
                {
                    var reminderAnimalRanch = await db.Animales.AsNoTracking()
                        .Where(a => a.IdAnimal == reminderAnimalId && a.EliminadoEn == null)
                        .Select(a => (Guid?)a.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (reminderAnimalRanch is null)
                        return BadRequest("El animal asociado al recordatorio no existe o está eliminado.");
                    if (reminderAnimalRanch.Value != expectedRanchoId)
                        return ForbidRanchMismatch();
                }

                if (rec.IdLote is { } reminderLotId)
                {
                    var reminderLotRanch = await db.Lotes.AsNoTracking()
                        .Where(l => l.IdLote == reminderLotId && l.EliminadoEn == null)
                        .Select(l => (Guid?)l.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (reminderLotRanch is null)
                        return BadRequest("El lote asociado al recordatorio no existe o está eliminado.");
                    if (reminderLotRanch.Value != expectedRanchoId)
                        return ForbidRanchMismatch();
                }

                if (rec.IdTratamiento is { } reminderTreatmentId)
                {
                    var eventAnimalId = await (from t in db.Tratamientos.AsNoTracking()
                                               join e in db.EventosSanitarios.AsNoTracking() on t.IdEventoSanitario equals e.IdEventoSanitario
                                               where t.IdTratamiento == reminderTreatmentId && t.EliminadoEn == null && e.EliminadoEn == null
                                               select (Guid?)e.IdAnimal).FirstOrDefaultAsync(ct);
                    if (eventAnimalId is null)
                        return BadRequest("El tratamiento asociado al recordatorio no existe o está eliminado.");
                    var treatmentRanch = await db.Animales.AsNoTracking()
                        .Where(a => a.IdAnimal == eventAnimalId.Value && a.EliminadoEn == null)
                        .Select(a => (Guid?)a.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (treatmentRanch is null)
                        return BadRequest("El animal del tratamiento asociado al recordatorio no existe o está eliminado.");
                    if (treatmentRanch.Value != expectedRanchoId)
                        return ForbidRanchMismatch();
                }
                return null;
            case EventoReproductivo reproductiveEvent:
            {
                var animalRanch = await db.Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == reproductiveEvent.IdAnimal && a.EliminadoEn == null)
                    .Select(a => (Guid?)a.IdRancho)
                    .FirstOrDefaultAsync(ct);
                if (animalRanch is null)
                    return BadRequest("El animal asociado al evento reproductivo no existe o está eliminado.");
                if (animalRanch.Value != expectedRanchoId)
                    return ForbidRanchMismatch();

                if (reproductiveEvent.IdSemental is { } sireId)
                {
                    var sireRanch = await db.Animales.AsNoTracking()
                        .Where(a => a.IdAnimal == sireId && a.EliminadoEn == null)
                        .Select(a => (Guid?)a.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (sireRanch is null)
                        return BadRequest("El semental asociado al evento reproductivo no existe o está eliminado.");
                    if (sireRanch.Value != expectedRanchoId)
                        return ForbidRanchMismatch();
                }

                var validationError = await _domainValidationService.ValidateEventoReproductivoAsync(
                    reproductiveEvent,
                    excludeEventId: isCreate ? null : reproductiveEvent.IdEventoReproductivo,
                    ct);
                return validationError is null ? null : BadRequest(validationError);
            }
            case EventoSanitario ev:
            {
                var animalRancho = await db.Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == ev.IdAnimal)
                    .Select(a => a.IdRancho)
                    .FirstOrDefaultAsync(ct);
                if (animalRancho == Guid.Empty)
                    return BadRequest("El animal asociado al evento sanitario no existe.");
                if (animalRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                return null;
            }
            case MovimientoAnimal mov:
            {
                var animalRancho = await db.Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == mov.IdAnimal && a.EliminadoEn == null)
                    .Select(a => (Guid?)a.IdRancho)
                    .FirstOrDefaultAsync(ct);
                if (animalRancho is null)
                    return BadRequest("El animal asociado al movimiento no existe.");
                if (animalRancho.Value != expectedRanchoId)
                    return ForbidRanchMismatch();

                foreach (var lotId in new[] { mov.IdLoteOrigen, mov.IdLoteDestino })
                {
                    if (lotId is not { } id) continue;

                    var lotRanchId = await db.Lotes.AsNoTracking()
                        .Where(l => l.IdLote == id && l.EliminadoEn == null)
                        .Select(l => (Guid?)l.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (lotRanchId is null)
                        return BadRequest("El lote asociado al movimiento no existe o está eliminado.");
                    if (lotRanchId.Value != expectedRanchoId)
                        return ForbidRanchMismatch();
                }

                var (_, movementError) = await _domainValidationService.ValidateAndPrepareMovimientoAsync(mov, ct);
                if (movementError is not null) return BadRequest(movementError);
                return null;
            }
            case Pesaje pesaje:
            {
                var pesoError = FarmDomainValidationService.ValidatePesaje(pesaje.PesoRealKg);
                if (pesoError is not null)
                    return BadRequest(pesoError);

                var animalRancho = await db.Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == pesaje.IdAnimal)
                    .Select(a => a.IdRancho)
                    .FirstOrDefaultAsync(ct);
                if (animalRancho == Guid.Empty)
                    return BadRequest("El animal asociado al pesaje no existe.");
                if (animalRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                return null;
            }
            case Alimentacion al:
            {
                if (al.IdAnimal.HasValue && al.IdAnimal.Value != Guid.Empty)
                {
                    var animalRancho = await db.Animales.AsNoTracking()
                        .Where(a => a.IdAnimal == al.IdAnimal.Value)
                        .Select(a => a.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (animalRancho != expectedRanchoId)
                        return ForbidRanchMismatch();
                }
                if (al.IdLote.HasValue && al.IdLote.Value != Guid.Empty)
                {
                    var loteRancho = await db.Lotes.AsNoTracking()
                        .Where(l => l.IdLote == al.IdLote.Value)
                        .Select(l => l.IdRancho)
                        .FirstOrDefaultAsync(ct);
                    if (loteRancho != expectedRanchoId)
                        return ForbidRanchMismatch();
                }
                return null;
            }
            case Tratamiento tr:
            {
                var evAnimalId = await db.EventosSanitarios.AsNoTracking()
                    .Where(e => e.IdEventoSanitario == tr.IdEventoSanitario)
                    .Select(e => e.IdAnimal)
                    .FirstOrDefaultAsync(ct);
                if (evAnimalId == Guid.Empty)
                    return BadRequest("El evento sanitario asociado al tratamiento no existe.");
                var animalRancho = await db.Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == evAnimalId)
                    .Select(a => a.IdRancho)
                    .FirstOrDefaultAsync(ct);
                if (animalRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                return null;
            }
            case Reproduccion rep:
            {
                var animalRancho = await db.Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == rep.IdAnimal)
                    .Select(a => a.IdRancho)
                    .FirstOrDefaultAsync(ct);
                if (animalRancho == Guid.Empty)
                    return BadRequest("El animal asociado al registro de reproducción no existe.");
                if (animalRancho != expectedRanchoId)
                    return ForbidRanchMismatch();
                return null;
            }
            default:
                return null;
        }
    }

    private async Task<IActionResult?> DetectPreCreateConflictAsync(
        string entidadNormalizada,
        object entidadNueva,
        Guid idRegistro,
        OperacionSyncRequest request,
        CancellationToken ct)
    {
        var existingByPk = await FindEntityByIdAsNoTrackingAsync(entidadNormalizada, idRegistro, ct);
        if (existingByPk is not null)
        {
            var versionActual = GetEntityVersion(existingByPk);
            var eliminado = GetEntityDeletedAt(existingByPk);
            return Conflict(new
            {
                tipoConflicto = "DUPLICATE_OR_INVALID_REFERENCE",
                campo = "idRegistro",
                mensaje = eliminado.HasValue
                    ? $"El registro '{idRegistro}' de '{entidadNormalizada}' ya existe en el servidor (desactivado)."
                    : $"El registro '{idRegistro}' de '{entidadNormalizada}' ya existe en el servidor (versión {versionActual}).",
                idOperacion = request.IdOperacion,
                entidad = entidadNormalizada,
                idRegistro,
                versionServidor = versionActual
            });
        }

        switch (entidadNueva)
        {
            case Animal a:
            {
                var normalizedArete = (a.Arete ?? string.Empty).Trim();
                if (normalizedArete.Length > 0)
                {
                    var dupArete = await db.Animales.AsNoTracking()
                        .FirstOrDefaultAsync(
                            x => x.IdRancho == request.IdRancho && x.Arete.ToLower() == normalizedArete.ToLower(),
                            ct);
                    if (dupArete is not null)
                    {
                        var detalleEstado = dupArete.EliminadoEn.HasValue
                            ? "en un registro desactivado previamente"
                            : "en otro bovino activo";
                        return Conflict(new
                        {
                            tipoConflicto = "DUPLICATE_OR_INVALID_REFERENCE",
                            campo = "arete",
                            mensaje = $"Ya existe el arete '{normalizedArete}' en este rancho ({detalleEstado}).",
                            idOperacion = request.IdOperacion,
                            entidad = entidadNormalizada,
                            idRegistro
                        });
                    }
                }
                break;
            }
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
                        return Conflict(new
                        {
                            tipoConflicto = "DUPLICATE_OR_INVALID_REFERENCE",
                            campo = "nombre",
                            mensaje = $"Ya existe un lote/potrero llamado '{normalizedNombre}' en este rancho.",
                            idOperacion = request.IdOperacion,
                            entidad = entidadNormalizada,
                            idRegistro
                        });
                    }
                }
                break;
            }
            case GenealogiaAnimal gen:
            {
                var dupGenealogy = await db.GenealogiasAnimales.AsNoTracking()
                    .FirstOrDefaultAsync(x => x.IdAnimal == gen.IdAnimal && x.EliminadoEn == null, ct);
                if (dupGenealogy is not null)
                {
                    return Conflict(new
                    {
                        tipoConflicto = "DUPLICATE_OR_INVALID_REFERENCE",
                        campo = "idAnimal",
                        mensaje = $"El animal '{gen.IdAnimal}' ya cuenta con un registro de genealogía activo.",
                        idOperacion = request.IdOperacion,
                        entidad = entidadNormalizada,
                        idRegistro
                    });
                }
                break;
            }
        }

        return null;
    }

    private IActionResult ForbidRanchMismatch() =>
        StatusCode(StatusCodes.Status403Forbidden, new
        {
            mensaje = "El registro objetivo pertenece a otro rancho fuera de tu autorización."
        });

    private async Task<object?> FindEntityByIdAsync(string entidadNormalizada, Guid idRegistro, CancellationToken ct) =>
        entidadNormalizada switch
        {
            nameof(Animal) => await db.Animales.FindAsync([idRegistro], ct),
            nameof(Lote) => await db.Lotes.FindAsync([idRegistro], ct),
            nameof(Rancho) => await db.Ranchos.FindAsync([idRegistro], ct),
            nameof(GenealogiaAnimal) => await db.GenealogiasAnimales.FindAsync([idRegistro], ct),
            nameof(EventoReproductivo) => await db.EventosReproductivos.FindAsync([idRegistro], ct),
            nameof(EventoSanitario) => await db.EventosSanitarios.FindAsync([idRegistro], ct),
            nameof(Tratamiento) => await db.Tratamientos.FindAsync([idRegistro], ct),
            nameof(Recordatorio) => await db.Recordatorios.FindAsync([idRegistro], ct),
            nameof(Alimentacion) => await db.Alimentaciones.FindAsync([idRegistro], ct),
            nameof(MovimientoAnimal) => await db.MovimientosAnimales.FindAsync([idRegistro], ct),
            nameof(Pesaje) => await db.Pesajes.FindAsync([idRegistro], ct),
            nameof(Reproduccion) => await db.Reproduccion.FindAsync([idRegistro], ct),
            _ => null
        };

    private async Task<object?> FindEntityByIdAsNoTrackingAsync(string entidadNormalizada, Guid idRegistro, CancellationToken ct) =>
        entidadNormalizada switch
        {
            nameof(Animal) => await db.Animales.AsNoTracking().FirstOrDefaultAsync(x => x.IdAnimal == idRegistro, ct),
            nameof(Lote) => await db.Lotes.AsNoTracking().FirstOrDefaultAsync(x => x.IdLote == idRegistro, ct),
            nameof(Rancho) => await db.Ranchos.AsNoTracking().FirstOrDefaultAsync(x => x.IdRancho == idRegistro, ct),
            nameof(GenealogiaAnimal) => await db.GenealogiasAnimales.AsNoTracking().FirstOrDefaultAsync(x => x.IdGenealogia == idRegistro, ct),
            nameof(EventoReproductivo) => await db.EventosReproductivos.AsNoTracking().FirstOrDefaultAsync(x => x.IdEventoReproductivo == idRegistro, ct),
            nameof(EventoSanitario) => await db.EventosSanitarios.AsNoTracking().FirstOrDefaultAsync(x => x.IdEventoSanitario == idRegistro, ct),
            nameof(Tratamiento) => await db.Tratamientos.AsNoTracking().FirstOrDefaultAsync(x => x.IdTratamiento == idRegistro, ct),
            nameof(Recordatorio) => await db.Recordatorios.AsNoTracking().FirstOrDefaultAsync(x => x.IdRecordatorio == idRegistro, ct),
            nameof(Alimentacion) => await db.Alimentaciones.AsNoTracking().FirstOrDefaultAsync(x => x.IdAlimentacion == idRegistro, ct),
            nameof(MovimientoAnimal) => await db.MovimientosAnimales.AsNoTracking().FirstOrDefaultAsync(x => x.IdMovimiento == idRegistro, ct),
            nameof(Pesaje) => await db.Pesajes.AsNoTracking().FirstOrDefaultAsync(x => x.IdPesaje == idRegistro, ct),
            nameof(Reproduccion) => await db.Reproduccion.AsNoTracking().FirstOrDefaultAsync(x => x.IdReproduccion == idRegistro, ct),
            _ => null
        };

    private static object DeserializeEntity(string entidadNormalizada, JsonElement datos)
    {
        var raw = datos.GetRawText();
        return entidadNormalizada switch
        {
            nameof(Animal) => JsonSerializer.Deserialize<Animal>(raw, JsonOptions)!,
            nameof(Lote) => JsonSerializer.Deserialize<Lote>(raw, JsonOptions)!,
            nameof(Rancho) => JsonSerializer.Deserialize<Rancho>(raw, JsonOptions)!,
            nameof(GenealogiaAnimal) => JsonSerializer.Deserialize<GenealogiaAnimal>(raw, JsonOptions)!,
            nameof(EventoReproductivo) => JsonSerializer.Deserialize<EventoReproductivo>(raw, JsonOptions)!,
            nameof(EventoSanitario) => JsonSerializer.Deserialize<EventoSanitario>(raw, JsonOptions)!,
            nameof(Tratamiento) => JsonSerializer.Deserialize<Tratamiento>(raw, JsonOptions)!,
            nameof(Recordatorio) => JsonSerializer.Deserialize<Recordatorio>(raw, JsonOptions)!,
            nameof(Alimentacion) => JsonSerializer.Deserialize<Alimentacion>(raw, JsonOptions)!,
            nameof(MovimientoAnimal) => JsonSerializer.Deserialize<MovimientoAnimal>(raw, JsonOptions)!,
            nameof(Pesaje) => JsonSerializer.Deserialize<Pesaje>(raw, JsonOptions)!,
            nameof(Reproduccion) => JsonSerializer.Deserialize<Reproduccion>(raw, JsonOptions)!,
            _ => throw new InvalidOperationException($"Entidad no soportada: {entidadNormalizada}")
        };
    }

    private static void PrepareEntityForCreate(
        object entity,
        OperacionSyncRequest request,
        int idUsuarioJwt,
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
                if (string.IsNullOrWhiteSpace(l.Estado)) l.Estado = "Activo";
                l.VersionRegistro = 1;
                l.EliminadoEn = null;
                break;
            case Rancho r:
                r.IdRancho = request.IdRancho != Guid.Empty ? request.IdRancho : targetId;
                r.IdAutor = idUsuarioJwt;
                if (string.IsNullOrWhiteSpace(r.Estado)) r.Estado = "Activo";
                r.VersionRegistro = 1;
                r.EliminadoEn = null;
                break;
            case GenealogiaAnimal gen:
                gen.IdGenealogia = targetId;
                gen.IdAutor = idUsuarioJwt;
                gen.CreadoEn = ahora;
                gen.VersionRegistro = 1;
                gen.EliminadoEn = null;
                break;
            case EventoReproductivo e:
                e.IdEventoReproductivo = targetId;
                e.IdAutor = idUsuarioJwt;
                if (e.Fecha == default) e.Fecha = ahora;
                e.CreadoEn = ahora;
                e.VersionRegistro = 1;
                e.EliminadoEn = null;
                break;
            case EventoSanitario e:
                e.IdEventoSanitario = targetId;
                e.IdAutor = idUsuarioJwt;
                if (e.Fecha == default) e.Fecha = ahora;
                e.VersionRegistro = 1;
                e.EliminadoEn = null;
                break;
            case Tratamiento t:
                t.IdTratamiento = targetId;
                t.IdAutor = idUsuarioJwt;
                t.VersionRegistro = 1;
                t.EliminadoEn = null;
                break;
            case Recordatorio rec:
                rec.IdRecordatorio = targetId;
                rec.IdRancho = request.IdRancho;
                rec.IdAutor = idUsuarioJwt;
                if (rec.FechaProgramada == default) rec.FechaProgramada = ahora;
                rec.VersionRegistro = 1;
                rec.EliminadoEn = null;
                break;
            case Alimentacion al:
                al.IdAlimentacion = targetId;
                al.IdAutor = idUsuarioJwt;
                if (al.Inicio == default) al.Inicio = ahora;
                al.VersionRegistro = 1;
                al.EliminadoEn = null;
                break;
            case MovimientoAnimal mov:
                mov.IdMovimiento = targetId;
                mov.IdAutor = idUsuarioJwt;
                if (mov.Fecha == default) mov.Fecha = ahora;
                mov.VersionRegistro = 1;
                mov.EliminadoEn = null;
                break;
            case Pesaje pesaje:
                pesaje.IdPesaje = targetId;
                pesaje.IdAutor = idUsuarioJwt;
                if (pesaje.Fecha == default) pesaje.Fecha = ahora;
                if (string.IsNullOrWhiteSpace(pesaje.FuenteBascula)) pesaje.FuenteBascula = "Báscula registrada en campo";
                if (string.IsNullOrWhiteSpace(pesaje.Responsable)) pesaje.Responsable = "Operador de campo";
                if (string.IsNullOrWhiteSpace(pesaje.OrigenPesaje)) pesaje.OrigenPesaje = "manual";
                pesaje.CreadoEn = ahora;
                pesaje.VersionRegistro = 1;
                pesaje.EliminadoEn = null;
                break;
            case Reproduccion rep:
                rep.IdReproduccion = targetId;
                rep.IdAutor = idUsuarioJwt;
                if (rep.Fecha == default) rep.Fecha = ahora;
                rep.VersionRegistro = 1;
                rep.EliminadoEn = null;
                break;
        }
    }

    private static Guid GetEntityPrimaryKeyGuid(string entidadNormalizada, object entity) =>
        entity switch
        {
            Animal a => a.IdAnimal,
            Lote l => l.IdLote,
            Rancho r => r.IdRancho,
            GenealogiaAnimal gen => gen.IdGenealogia,
            EventoReproductivo e => e.IdEventoReproductivo,
            EventoSanitario e => e.IdEventoSanitario,
            Tratamiento t => t.IdTratamiento,
            Recordatorio rec => rec.IdRecordatorio,
            Alimentacion al => al.IdAlimentacion,
            MovimientoAnimal mov => mov.IdMovimiento,
            Pesaje pesaje => pesaje.IdPesaje,
            Reproduccion rep => rep.IdReproduccion,
            _ => throw new InvalidOperationException($"Entidad desconocida: {entidadNormalizada}")
        };

    private static long GetEntityVersion(object entity) =>
        entity switch
        {
            Animal a => a.VersionRegistro,
            Lote l => l.VersionRegistro,
            Rancho r => r.VersionRegistro,
            GenealogiaAnimal gen => gen.VersionRegistro,
            EventoReproductivo e => e.VersionRegistro,
            EventoSanitario e => e.VersionRegistro,
            Tratamiento t => t.VersionRegistro,
            Recordatorio rec => rec.VersionRegistro,
            Alimentacion al => al.VersionRegistro,
            MovimientoAnimal mov => mov.VersionRegistro,
            Pesaje pesaje => pesaje.VersionRegistro,
            Reproduccion rep => rep.VersionRegistro,
            _ => 1
        };

    private static void SetEntityVersion(object entity, long version)
    {
        switch (entity)
        {
            case Animal a: a.VersionRegistro = version; break;
            case Lote l: l.VersionRegistro = version; break;
            case Rancho r: r.VersionRegistro = version; break;
            case GenealogiaAnimal gen: gen.VersionRegistro = version; break;
            case EventoReproductivo e: e.VersionRegistro = version; break;
            case EventoSanitario e: e.VersionRegistro = version; break;
            case Tratamiento t: t.VersionRegistro = version; break;
            case Recordatorio rec: rec.VersionRegistro = version; break;
            case Alimentacion al: al.VersionRegistro = version; break;
            case MovimientoAnimal mov: mov.VersionRegistro = version; break;
            case Pesaje pesaje: pesaje.VersionRegistro = version; break;
            case Reproduccion rep: rep.VersionRegistro = version; break;
        }
    }

    private static DateTime? GetEntityDeletedAt(object entity) =>
        entity switch
        {
            Animal a => a.EliminadoEn,
            Lote l => l.EliminadoEn,
            Rancho r => r.EliminadoEn,
            GenealogiaAnimal gen => gen.EliminadoEn,
            EventoReproductivo e => e.EliminadoEn,
            EventoSanitario e => e.EliminadoEn,
            Tratamiento t => t.EliminadoEn,
            Recordatorio rec => rec.EliminadoEn,
            Alimentacion al => al.EliminadoEn,
            MovimientoAnimal mov => mov.EliminadoEn,
            Pesaje pesaje => pesaje.EliminadoEn,
            Reproduccion rep => rep.EliminadoEn,
            _ => null
        };

    private static void SetEntityDeletedAt(object entity, DateTime deletedAt)
    {
        switch (entity)
        {
            case Animal a: a.EliminadoEn = deletedAt; break;
            case Lote l: l.EliminadoEn = deletedAt; break;
            case Rancho r: r.EliminadoEn = deletedAt; break;
            case GenealogiaAnimal gen: gen.EliminadoEn = deletedAt; break;
            case EventoReproductivo e: e.EliminadoEn = deletedAt; break;
            case EventoSanitario e: e.EliminadoEn = deletedAt; break;
            case Tratamiento t: t.EliminadoEn = deletedAt; break;
            case Recordatorio rec: rec.EliminadoEn = deletedAt; break;
            case Alimentacion al: al.EliminadoEn = deletedAt; break;
            case MovimientoAnimal mov: mov.EliminadoEn = deletedAt; break;
            case Pesaje pesaje: pesaje.EliminadoEn = deletedAt; break;
            case Reproduccion rep: rep.EliminadoEn = deletedAt; break;
        }
    }

    private static string? NormalizeEntityName(string? input)
    {
        if (string.IsNullOrWhiteSpace(input)) return null;
        return input.Trim().ToLowerInvariant() switch
        {
            "animal" or "animales" or "cattle" => nameof(Animal),
            "lote" or "lotes" or "lots" => nameof(Lote),
            "rancho" or "ranchos" => nameof(Rancho),
            "genealogiaanimal" or "genealogia" or "genealogy" => nameof(GenealogiaAnimal),
            "eventoreproductivo" or "eventos-reproductivos" or "reproductionrecords" => nameof(EventoReproductivo),
            "eventosanitario" or "eventos-sanitarios" or "healthrecords" => nameof(EventoSanitario),
            "tratamiento" or "tratamientos" => nameof(Tratamiento),
            "recordatorio" or "recordatorios" or "alerts" => nameof(Recordatorio),
            "alimentacion" or "alimentaciones" or "feedingrecords" => nameof(Alimentacion),
            "movimientoanimal" or "movimientos-animales" or "movements" => nameof(MovimientoAnimal),
            "pesaje" or "pesajes" or "weighing" or "weighings" => nameof(Pesaje),
            "reproduccion" or "reproducciones" or "reproduction" => nameof(Reproduccion),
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
        int idUsuarioJwt,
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
        var canonical = $"{idUsuarioJwt}|{idRancho:D}|{idDispositivo.Trim()}|{entidadNormalizada}|{idRegStr}|{opCanonical}|{verStr}|{canonicalPayload}";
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

    private async Task<IActionResult?> ValidateRanchMembershipAsync(int idUsuario, Guid idRancho, CancellationToken ct)
    {
        if (idRancho == Guid.Empty)
            return BadRequest("El campo idRancho es obligatorio.");

        if (!await access.CanAccessAsync(idUsuario, idRancho, ct))
            return Forbid();

        return null;
    }
}
