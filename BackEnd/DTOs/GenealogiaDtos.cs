using System.ComponentModel.DataAnnotations;

namespace FarmBovi.Api.DTOs;

public sealed record DocumentoVinculoGenealogicoDto(
    [MaxLength(250)] string? Fuente = null,
    [MaxLength(500)] string? Observaciones = null);

public sealed record RegistrarGenealogiaRequest(
    Guid IdAnimal,
    Guid? IdPadre,
    Guid? IdMadre,
    [MaxLength(500, ErrorMessage = "Las observaciones no pueden exceder 500 caracteres.")]
    string? Observaciones = null,
    DocumentoVinculoGenealogicoDto? DocumentoPadre = null,
    DocumentoVinculoGenealogicoDto? DocumentoMadre = null);

public sealed record ActualizarGenealogiaRequest(
    Guid? IdPadre,
    Guid? IdMadre,
    [MaxLength(500, ErrorMessage = "Las observaciones no pueden exceder 500 caracteres.")]
    string? Observaciones = null,
    [Range(1, long.MaxValue, ErrorMessage = "La versión del registro (versionRegistro) es obligatoria y debe ser mayor que cero.")]
    long VersionRegistro = 0,
    DocumentoVinculoGenealogicoDto? DocumentoPadre = null,
    DocumentoVinculoGenealogicoDto? DocumentoMadre = null);

public sealed record AnimalResumenGenealogiaDto(
    Guid IdAnimal,
    Guid IdRancho,
    string Arete,
    string Raza,
    string Sexo,
    DateTime? FechaNacimiento,
    string Estado);

public sealed record GenealogiaRegistroDto(
    Guid IdGenealogia,
    Guid IdAnimal,
    Guid? IdPadre,
    Guid? IdMadre,
    string? Observaciones,
    Guid IdAutor,
    DateTime CreadoEn,
    long VersionRegistro,
    DateTime? EliminadoEn = null,
    string? FuentePadre = null,
    string? ObservacionesPadre = null,
    string? FuenteMadre = null,
    string? ObservacionesMadre = null);

public sealed record PadresAnimalResponse(
    AnimalResumenGenealogiaDto Animal,
    AnimalResumenGenealogiaDto? Padre,
    AnimalResumenGenealogiaDto? Madre,
    string? Observaciones,
    IReadOnlyList<AncestroGenealogicoDto> Ancestros,
    Guid? IdGenealogia = null,
    long? VersionRegistro = null,
    string? FuentePadre = null,
    string? ObservacionesPadre = null,
    string? FuenteMadre = null,
    string? ObservacionesMadre = null,
    Guid? IdAutor = null,
    DateTime? CreadoEn = null);

public sealed record AncestroGenealogicoDto(
    int Generacion,
    string Vinculo,
    Guid IdHijo,
    AnimalResumenGenealogiaDto Animal,
    string? Fuente = null,
    string? Observaciones = null,
    Guid? IdAutor = null,
    DateTime? CreadoEn = null);

public sealed record DescendienteGenealogicoDto(
    int Generacion,
    string RolProgenitor,
    Guid IdPadreOMadreDirecto,
    AnimalResumenGenealogicoDetalleDto Descendiente);

public sealed record AnimalResumenGenealogicoDetalleDto(
    Guid IdAnimal,
    Guid IdRancho,
    string Arete,
    string Raza,
    string Sexo,
    DateTime? FechaNacimiento,
    string Estado,
    Guid? IdPadre,
    Guid? IdMadre);

public sealed record DescendientesAnimalResponse(
    AnimalResumenGenealogiaDto Animal,
    int TotalDescendientes,
    IReadOnlyList<DescendienteGenealogicoDto> Descendientes);
