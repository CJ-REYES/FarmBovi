namespace FarmBovi.Api.Models;

/// <summary>
/// Registro persistente de eventos relevantes de seguridad de autenticación,
/// sesiones por dispositivo, rotaciones, reutilización de tokens y revocaciones.
/// Jamás almacena contraseñas, JWTs ni refresh tokens originales.
/// </summary>
public sealed class EventoSeguridadSesion
{
    public Guid IdEvento { get; set; }
    public Guid? IdUsuario { get; set; }
    public Guid? IdSesion { get; set; }
    public Guid? IdDispositivoUsuario { get; set; }
    public string TipoEvento { get; set; } = string.Empty;
    public string Detalle { get; set; } = string.Empty;
    public string? IpOrigen { get; set; }
    public DateTime OcurrioEnUtc { get; set; }
}
