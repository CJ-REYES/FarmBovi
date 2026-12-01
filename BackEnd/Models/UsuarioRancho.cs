namespace FarmBovi.Api.Models;

public sealed class UsuarioRancho
{
    public Guid IdUsuarioRancho { get; set; } = Guid.NewGuid();
    public Guid IdUsuario { get; set; }
    public Guid IdRancho { get; set; }
    public string Rol { get; set; } = string.Empty;
    public string Estado { get; set; } = string.Empty;
    public DateTime FechaAlta { get; set; } = DateTime.UtcNow;
    public DateTime? FechaBaja { get; set; }
    public DateTime ActualizadoEn { get; set; } = DateTime.UtcNow;
    public long VersionRegistro { get; set; } = 1;
}
