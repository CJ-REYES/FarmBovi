namespace FarmBovi.Api.Models;

/// <summary>
/// Dispositivo lógico registrado por un usuario autenticado.
/// El identificador del cliente sirve para correlación, auditoría y revocación por dispositivo,
/// pero jamás constituye una credencial de autenticación por sí solo.
/// </summary>
public sealed class DispositivoUsuario
{
    public Guid IdDispositivoUsuario { get; set; }
    public Guid IdUsuario { get; set; }
    public string IdentificadorCliente { get; set; } = string.Empty;
    public string NombreDispositivo { get; set; } = string.Empty;
    public string Plataforma { get; set; } = string.Empty;
    public string? VersionApp { get; set; }
    public string Estado { get; set; } = "Activo";
    public DateTime RegistradoEnUtc { get; set; }
    public DateTime UltimaActividadUtc { get; set; }
    public DateTime? RevocadoEnUtc { get; set; }
    public string? MotivoRevocacion { get; set; }
}
