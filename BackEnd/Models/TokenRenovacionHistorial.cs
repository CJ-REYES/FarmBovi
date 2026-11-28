namespace FarmBovi.Api.Models;

/// <summary>
/// Historial de hashes SHA-256 de refresh tokens previamente rotados o revocados.
/// Permite detectar reutilización de tokens comprometidos y revocar inmediatamente
/// toda la familia de tokens de la sesión afectada.
/// </summary>
public sealed class TokenRenovacionHistorial
{
    public Guid IdHistorial { get; set; }
    public Guid IdSesion { get; set; }
    public Guid IdUsuario { get; set; }
    public Guid FamiliaTokenId { get; set; }
    public string TokenHash { get; set; } = string.Empty;
    public DateTime ConsumidoEnUtc { get; set; }
    public DateTime ExpiraEnUtc { get; set; }
}
