using System.ComponentModel.DataAnnotations;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;

namespace FarmBovi.Api.DTOs;

[AttributeUsage(AttributeTargets.Property)]
internal sealed class EarTagLengthAttribute() : MaxLengthAttribute(AnimalEarTag.MaxLength)
{
    public override bool IsValid(object? value) => value is not string tag || !AnimalEarTag.ExceedsMaxLength(tag);
}

public sealed class AnimalCreateDto : IValidatableObject
{
    [NotEmptyGuid(AllowNull = true)]
    public Guid? IdAnimal { get; set; }

    [Required, NotEmptyGuid]
    public Guid IdRancho { get; set; }

    [NotEmptyGuid(AllowNull = true)]
    public Guid? IdLote { get; set; }

    [NotEmptyGuid(AllowNull = true)]
    public Guid? IdPotrero { get; set; }

    private string arete = string.Empty;

    [Required, NotWhiteSpace, EarTagLength]
    public string Arete
    {
        get => arete;
        set => arete = AnimalEarTag.Normalize(value);
    }

    [Required, NotWhiteSpace, MaxLength(80)]
    public string Raza { get; set; } = string.Empty;

    [Required, NotWhiteSpace, MaxLength(15)]
    public string Sexo { get; set; } = string.Empty;

    [ValidDateRange(AllowNull = true)]
    public DateTime? FechaNacimiento { get; set; }

    [Required, ValidDateRange]
    public DateTime FechaIngreso { get; set; }

    [Required, NotWhiteSpace, MaxLength(50)]
    public string Procedencia { get; set; } = string.Empty;

    public ProcedenciaDetalleDto? ProcedenciaDetalle { get; set; }

    [Required, NotWhiteSpace, MaxLength(25)]
    public string Estado { get; set; } = string.Empty;

    [ValidDateRange(AllowNull = true)]
    public DateTime? FechaSalida { get; set; }

    [MaxLength(1000)]
    public string? Observaciones { get; set; }

    [NotEmptyGuid(AllowNull = true)]
    public Guid? IdAutor { get; set; }

    public IEnumerable<ValidationResult> Validate(ValidationContext validationContext)
    {
        var ingresoDate = ApiProblemResults.EnsureUtcDate(FechaIngreso);

        if (FechaNacimiento.HasValue && ApiProblemResults.EnsureUtcDate(FechaNacimiento.Value) > ingresoDate)
        {
            yield return new ValidationResult(
                "La fecha de nacimiento no puede ser posterior a la fecha de ingreso.",
                [nameof(FechaNacimiento), nameof(FechaIngreso)]);
        }

        if (FechaSalida.HasValue && ApiProblemResults.EnsureUtcDate(FechaSalida.Value) < ingresoDate)
        {
            yield return new ValidationResult(
                "La fecha de salida no puede ser anterior a la fecha de ingreso.",
                [nameof(FechaSalida), nameof(FechaIngreso)]);
        }

        if (!ProcedenciaAnimalCatalog.TryNormalize(Procedencia, out var canonicalProcedencia))
        {
            yield return new ValidationResult(
                "La procedencia debe pertenecer al catálogo permitido: PROPIO, COMPRADO, NACIDO, DONADO, TRANSFERIDO, INTERCAMBIO, HEREDADO u OTRO.",
                [nameof(Procedencia)]);
        }
        else
        {
            var (_, detailError) = ProcedenciaAnimalCatalog.ValidateAndNormalizeDetail(
                canonicalProcedencia,
                ProcedenciaDetalle,
                FechaNacimiento.HasValue ? ApiProblemResults.EnsureUtcDate(FechaNacimiento.Value) : null,
                ingresoDate);
            if (detailError is not null)
            {
                yield return new ValidationResult(detailError, [nameof(ProcedenciaDetalle)]);
            }
        }
    }
}

public sealed class AnimalUpdateDto : IValidatableObject
{
    [NotEmptyGuid(AllowNull = true)]
    public Guid? IdRancho { get; set; }

    private Guid? _idLote;

    [System.Text.Json.Serialization.JsonIgnore]
    public bool IncluyeIdLote { get; private set; }

    [NotEmptyGuid(AllowNull = true)]
    public Guid? IdLote
    {
        get => _idLote;
        set
        {
            _idLote = value;
            IncluyeIdLote = true;
        }
    }

    private Guid? _idPotrero;

    [System.Text.Json.Serialization.JsonIgnore]
    public bool IncluyeIdPotrero { get; private set; }

    [NotEmptyGuid(AllowNull = true)]
    public Guid? IdPotrero
    {
        get => _idPotrero;
        set
        {
            _idPotrero = value;
            IncluyeIdPotrero = true;
        }
    }

    private string arete = string.Empty;

    [Required, NotWhiteSpace, EarTagLength]
    public string Arete
    {
        get => arete;
        set => arete = AnimalEarTag.Normalize(value);
    }

    [Required, NotWhiteSpace, MaxLength(80)]
    public string Raza { get; set; } = string.Empty;

    [Required, NotWhiteSpace, MaxLength(15)]
    public string Sexo { get; set; } = string.Empty;

    [ValidDateRange(AllowNull = true)]
    public DateTime? FechaNacimiento { get; set; }

    [Required, ValidDateRange]
    public DateTime FechaIngreso { get; set; }

    [Required, NotWhiteSpace, MaxLength(50)]
    public string Procedencia { get; set; } = string.Empty;

    public ProcedenciaDetalleDto? ProcedenciaDetalle { get; set; }

    [Required, NotWhiteSpace, MaxLength(25)]
    public string Estado { get; set; } = string.Empty;

    [ValidDateRange(AllowNull = true)]
    public DateTime? FechaSalida { get; set; }

    [MaxLength(1000)]
    public string? Observaciones { get; set; }

    [NotEmptyGuid(AllowNull = true)]
    public Guid? IdAutor { get; set; }

    [ValidDateRange(AllowNull = true)]
    public DateTime? EliminadoEn { get; set; }

    public IEnumerable<ValidationResult> Validate(ValidationContext validationContext)
    {
        var ingresoDate = ApiProblemResults.EnsureUtcDate(FechaIngreso);

        if (FechaNacimiento.HasValue && ApiProblemResults.EnsureUtcDate(FechaNacimiento.Value) > ingresoDate)
        {
            yield return new ValidationResult(
                "La fecha de nacimiento no puede ser posterior a la fecha de ingreso.",
                [nameof(FechaNacimiento), nameof(FechaIngreso)]);
        }

        if (FechaSalida.HasValue && ApiProblemResults.EnsureUtcDate(FechaSalida.Value) < ingresoDate)
        {
            yield return new ValidationResult(
                "La fecha de salida no puede ser anterior a la fecha de ingreso.",
                [nameof(FechaSalida), nameof(FechaIngreso)]);
        }

        if (!ProcedenciaAnimalCatalog.TryNormalize(Procedencia, out var canonicalProcedencia))
        {
            yield return new ValidationResult(
                "La procedencia debe pertenecer al catálogo permitido: PROPIO, COMPRADO, NACIDO, DONADO, TRANSFERIDO, INTERCAMBIO, HEREDADO u OTRO.",
                [nameof(Procedencia)]);
        }
        else
        {
            var (_, detailError) = ProcedenciaAnimalCatalog.ValidateAndNormalizeDetail(
                canonicalProcedencia,
                ProcedenciaDetalle,
                FechaNacimiento.HasValue ? ApiProblemResults.EnsureUtcDate(FechaNacimiento.Value) : null,
                ingresoDate);
            if (detailError is not null)
            {
                yield return new ValidationResult(detailError, [nameof(ProcedenciaDetalle)]);
            }
        }
    }
}

public sealed class AnimalResponseDto
{
    public Guid IdAnimal { get; set; }
    public Guid IdRancho { get; set; }
    public Guid? IdLote { get; set; }
    public Guid? IdPotrero { get; set; }
    public string Arete { get; set; } = string.Empty;
    public string Raza { get; set; } = string.Empty;
    public string Sexo { get; set; } = string.Empty;
    public DateTime? FechaNacimiento { get; set; }
    public DateTime FechaIngreso { get; set; }
    public string Procedencia { get; set; } = string.Empty;
    public ProcedenciaDetalleDto? ProcedenciaDetalle { get; set; }
    public string Estado { get; set; } = string.Empty;
    public DateTime? FechaSalida { get; set; }
    public string? Observaciones { get; set; }
    public Guid IdAutor { get; set; }
    public DateTime CreadoEn { get; set; }
    public long VersionRegistro { get; set; }
    public DateTime? EliminadoEn { get; set; }
}
