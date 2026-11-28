namespace FarmBovi.Api.Models;

/// <summary>
/// Sesión autenticada asociada a un usuario y un dispositivo específico.
/// Almacena únicamente el hash SHA-256 del refresh token activo (jamás el valor original).
/// </summary>
public sealed class SesionDispositivo
{
    public Guid IdSesion { get; set; }
    public Guid IdUsuario { get; set; }
    public Guid IdDispositivoUsuario { get; set; }
    public Guid FamiliaTokenId { get; set; }
    public string RefreshTokenHash { get; set; } = string.Empty;
    public string Estado { get; set; } = "Activa";
    public DateTime CreadaEnUtc { get; set; }
    public DateTime UltimaRevalidacionUtc { get; set; }
    public DateTime ExpiraEnUtc { get; set; }
    public DateTime? RevocadaEnUtc { get; set; }
    public string? MotivoRevocacion { get; set; }
    public string? IpOrigen { get; set; }
    public string? UserAgent { get; set; }
    public long VersionRegistro { get; set; } = 1;
}
