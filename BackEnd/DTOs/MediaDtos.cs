using System.ComponentModel.DataAnnotations;

namespace FarmBovi.Api.DTOs;

public sealed record ArchivoMultimediaDto(
    Guid IdArchivo,
    Guid IdRancho,
    Guid? IdAnimal,
    string EntidadRelacionada,
    Guid? IdEntidadRelacionada,
    string Tipo,
    string NombreArchivo,
    string MimeType,
    string Extension,
    long TamanoBytes,
    string? ChecksumSha256,
    string ProveedorAlmacenamiento,
    string RutaArchivo,
    string Estado,
    string UrlContenido,
    string UrlPublica,
    DateTime FechaCaptura,
    DateTime FechaCarga,
    DateTime CreadoEn,
    long VersionRegistro,
    DateTime? EliminadoEn,
    string? OrigenFechaCaptura = null,
    string? VistaCaptura = null,
    string? CondicionesCaptura = null,
    DateTime? FechaSeleccionPerfil = null);

public sealed record SeleccionarFotoPerfilDto(DateTimeOffset FechaSeleccionPerfil);

public sealed class UploadArchivoMultimediaForm
{
    public IFormFile? Archivo { get; set; }
    public Guid? IdArchivo { get; set; }
    public bool ConfirmarBaja { get; set; }
    public Guid? IdRancho { get; set; }
    public Guid? IdAnimal { get; set; }

    [MaxLength(40)]
    public string? EntidadRelacionada { get; set; }

    public Guid? IdEntidadRelacionada { get; set; }

    [MaxLength(30)]
    public string? Tipo { get; set; }

    [MaxLength(255)]
    public string? NombreArchivo { get; set; }

    [MaxLength(64)]
    public string? ChecksumSha256 { get; set; }

    public DateTime? FechaCaptura { get; set; }
    public DateTimeOffset? FechaSeleccionPerfil { get; set; }

    [MaxLength(10)]
    public string? OrigenFechaCaptura { get; set; }

    [MaxLength(100)]
    public string? VistaCaptura { get; set; }

    [MaxLength(500)]
    public string? CondicionesCaptura { get; set; }
}
