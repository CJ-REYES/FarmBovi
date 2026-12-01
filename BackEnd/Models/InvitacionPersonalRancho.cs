namespace FarmBovi.Api.Models;

public sealed class InvitacionPersonalRancho
{
    public Guid IdInvitacion { get; set; } = Guid.NewGuid();
    public Guid IdRancho { get; set; }
    public Guid IdEmisor { get; set; }
    public Guid? IdDestinatario { get; set; }
    public string CorreoDestinatario { get; set; } = string.Empty;
    public string Rol { get; set; } = string.Empty;
    public string HashCodigo { get; set; } = string.Empty;
    public Guid? IdMembresiaPrevista { get; set; }
    public long? VersionMembresiaPrevista { get; set; }
    public DateTime CreadaEn { get; set; }
    public DateTime ExpiraEn { get; set; }
    public DateTime? CanceladaEn { get; set; }
    public DateTime? AceptadaEn { get; set; }
    public Guid? IdAceptadaPor { get; set; }
}
