using System.ComponentModel.DataAnnotations.Schema;
using System.Text.Json;

namespace FarmBovi.Api.Models;

public sealed class Animal
{
    public Guid IdAnimal { get; set; } = Guid.NewGuid();
    public Guid IdRancho { get; set; }
    public Guid? IdLote { get; set; }
    public Guid? IdPotrero { get; set; }
    public string Arete { get; set; } = string.Empty;
    public string Raza { get; set; } = string.Empty;
    public string Sexo { get; set; } = string.Empty;
    public DateTime? FechaNacimiento { get; set; }
    public DateTime FechaIngreso { get; set; }
    public string Procedencia { get; set; } = string.Empty;
    public string? ProcedenciaDetalleJson { get; set; }

    [NotMapped]
    public ProcedenciaDetalleDto? ProcedenciaDetalle
    {
        get => ProcedenciaAnimalCatalog.DeserializeDetail(ProcedenciaDetalleJson);
        set => ProcedenciaDetalleJson = value is null
            ? null
            : JsonSerializer.Serialize(value, ProcedenciaAnimalCatalog.JsonOptions);
    }

    public string Estado { get; set; } = string.Empty;
    public DateTime? FechaSalida { get; set; }
    public string? Observaciones { get; set; }
    public Guid IdAutor { get; set; }
    public DateTime CreadoEn { get; set; } = DateTime.UtcNow;
    public DateTime ActualizadoEn { get; set; } = DateTime.UtcNow;
    public long VersionRegistro { get; set; } = 1;
    public DateTime? EliminadoEn { get; set; }
}
