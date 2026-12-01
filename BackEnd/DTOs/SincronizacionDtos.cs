using System.ComponentModel.DataAnnotations;
using System.Text.Json;

namespace FarmBovi.Api.DTOs;

/// <summary>
/// Contrato oficial unificado de entrada para <c>POST /api/sync/operaciones</c>.
/// La identidad del usuario se extrae exclusivamente del token JWT autenticado.
/// </summary>
public sealed class OperacionSyncRequest
{
    [Required(ErrorMessage = "El identificador de operación (idOperacion) es obligatorio.")]
    [NotEmptyGuid]
    public Guid IdOperacion { get; set; }

    [Required(ErrorMessage = "El identificador del rancho (idRancho) es obligatorio.")]
    [NotEmptyGuid]
    public Guid IdRancho { get; set; }

    [Required(ErrorMessage = "El identificador del dispositivo (idDispositivo) es obligatorio.")]
    [NotWhiteSpace]
    [MaxLength(120)]
    public string IdDispositivo { get; set; } = string.Empty;

    [Required(ErrorMessage = "La entidad es obligatoria.")]
    [NotWhiteSpace]
    [MaxLength(80)]
    public string Entidad { get; set; } = string.Empty;

    [NotEmptyGuid(AllowNull = true)]
    public Guid? IdRegistro { get; set; }

    [Required(ErrorMessage = "La operación es obligatoria (Crear, Actualizar o Eliminar).")]
    [NotWhiteSpace]
    [MaxLength(20)]
    public string Operacion { get; set; } = string.Empty;

    public long? VersionBase { get; set; }

    public DateTimeOffset? FechaLocal { get; set; }

    public JsonElement Payload { get; set; }
}

/// <summary>
/// Contrato oficial de confirmación idempotente para <c>POST /api/sync/operaciones</c>.
/// </summary>
public sealed record OperacionSyncResponse(
    Guid IdOperacion,
    string Entidad,
    Guid IdRegistro,
    string Operacion,
    long Version,
    Guid IdCambio,
    DateTime OcurrioEn,
    bool DuplicadoIgnorado,
    JsonElement? Datos);

/// <summary>
/// Detalle de campo divergente en conflictos de concurrencia optimista (HTTP 409).
/// </summary>
public sealed record CampoConflictoDto(
    string Campo,
    JsonElement ValorServidor,
    JsonElement ValorCliente);

/// <summary>
/// Contrato oficial de conflicto de concurrencia/eliminación remota (HTTP 409) en Push.
/// </summary>
public sealed record ConflictoSyncResponse(
    string TipoConflicto,
    string Mensaje,
    Guid IdOperacion,
    string Entidad,
    Guid IdRegistro,
    long? VersionEnviada,
    long VersionServidor,
    IReadOnlyList<CampoConflictoDto> CamposModificados,
    JsonElement? EstadoServidor);

/// <summary>
/// Contrato oficial de reconciliación individual para <c>GET /api/sync/operaciones/{idOperacion}</c>.
/// </summary>
public sealed record EstadoOperacionSyncResponse(
    Guid IdOperacion,
    string Estado,
    bool Aplicada,
    string? Entidad,
    Guid? IdRegistro,
    string? Operacion,
    long? Version,
    Guid? IdCambio,
    Guid? IdRancho,
    string? IdDispositivo,
    DateTime? AplicadoEn,
    bool Eliminado,
    JsonElement? Datos,
    DateTime ConsultadoEn);

/// <summary>
/// Elemento individual entregado en la descarga incremental <c>GET /api/sync/cambios</c>.
/// </summary>
public sealed record CambioPullResponse(
    Guid RemoteId,
    Guid? ClientUuid,
    string Operacion,
    long VersionServidor,
    JsonElement? Datos,
    bool Eliminado,
    DateTime ActualizadoEnServidor,
    Guid? IdOperacion = null,
    [property: System.Text.Json.Serialization.JsonIgnore(
        Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)]
    bool RetiradoDelRancho = false);

/// <summary>
/// Respuesta paginada oficial por cursor opaco (<c>cursorOpaco</c>) para <c>GET /api/sync/cambios</c>.
/// </summary>
public sealed record CambiosPullResponse(
    string Entidad,
    IReadOnlyList<CambioPullResponse> Cambios,
    string? SiguienteCursorOpaco,
    bool HayMasPaginas,
    DateTime FechaServidor);

/// <summary>
/// Error de procesamiento Pull (HTTP 422). <c>CursorVigente</c> conserva el cursor recibido
/// para impedir que el cliente avance más allá de un cambio no procesable.
/// </summary>
public sealed record PullErrorResponse(
    string Codigo,
    string Mensaje,
    string Entidad,
    Guid IdCambio,
    string EntidadServidor,
    Guid RemoteId,
    string? CursorVigente);

/// <summary>
/// Registro de auditoría expuesto por <c>GET /api/sync/auditoria</c> (sin filtrar entidades EF crudas).
/// </summary>
public sealed record AuditoriaSyncItemDto(
    Guid IdCambio,
    Guid IdRancho,
    string Entidad,
    Guid IdRegistro,
    string Operacion,
    long Version,
    Guid? IdOperacion,
    Guid? IdUsuario,
    string Origen,
    DateTime OcurrioEn,
    JsonElement? Datos);

/// <summary>
/// Respuesta paginada oficial por cursor opaco (<c>cursorOpaco</c>) para <c>GET /api/sync/auditoria</c>.
/// </summary>
public sealed record AuditoriaSyncResponse(
    Guid IdRancho,
    string? Entidad,
    IReadOnlyList<AuditoriaSyncItemDto> Cambios,
    string? SiguienteCursorOpaco,
    bool HayMasPaginas,
    DateTime FechaServidor);
