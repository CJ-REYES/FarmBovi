using System.Text.Json;
using System.Text.Json.Serialization;

namespace FarmBovi.Api.Models;

/// <summary>
/// Catálogo tipado del origen histórico de incorporación de un animal al rancho.
/// Nota de modelado: la pertenencia actual se determina por (IdRancho + Estado = Activo);
/// Procedencia representa exclusivamente el origen histórico. PROPIO se conserva por
/// compatibilidad con inventario base histórico preexistente sin origen desglosado.
/// </summary>
[JsonConverter(typeof(JsonStringEnumConverter))]
public enum ProcedenciaAnimal
{
    PROPIO,
    COMPRADO,
    NACIDO,
    DONADO,
    TRANSFERIDO,
    INTERCAMBIO,
    HEREDADO,
    OTRO
}

[JsonConverter(typeof(JsonStringEnumConverter))]
public enum TipoNacimientoAnimal
{
    Natural,
    Asistido,
    Cesarea,
    TransferenciaEmbrion,
    InseminacionArtificial
}

public sealed class ProcedenciaDetalleDto
{
    // COMPRADO
    public DateTime? FechaCompra { get; set; }
    public string? Proveedor { get; set; }
    public decimal? PrecioCompra { get; set; }
    public string? DocumentoReferencia { get; set; }
    public string? RanchoOrigen { get; set; }

    // NACIDO
    public Guid? IdMadre { get; set; }
    public string? ReferenciaMadre { get; set; }
    public Guid? IdPadre { get; set; }
    public string? ReferenciaPadre { get; set; }
    public string? TipoNacimiento { get; set; }
    public string? NotasGenealogia { get; set; }

    // DONADO
    public DateTime? FechaRecepcion { get; set; }
    public string? Donante { get; set; }

    // TRANSFERIDO
    public DateTime? FechaTransferencia { get; set; }
    public string? IdMovimientoOrigen { get; set; }

    // INTERCAMBIO
    public string? Contraparte { get; set; }
    public DateTime? FechaIntercambio { get; set; }
    public string? DescripcionIntercambio { get; set; }

    // HEREDADO
    public DateTime? FechaHerencia { get; set; }
    public string? TitularOrigen { get; set; }

    // OTRO
    public string? DescripcionOtro { get; set; }
}

public static class ProcedenciaAnimalCatalog
{
    internal static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    private static readonly Dictionary<string, ProcedenciaAnimal> Aliases = new(StringComparer.OrdinalIgnoreCase)
    {
        ["PROPIO"] = ProcedenciaAnimal.PROPIO,
        ["RANCHO"] = ProcedenciaAnimal.PROPIO,
        ["INVENTARIO PROPIO"] = ProcedenciaAnimal.PROPIO,

        ["COMPRADO"] = ProcedenciaAnimal.COMPRADO,
        ["COMPRA"] = ProcedenciaAnimal.COMPRADO,

        ["NACIDO"] = ProcedenciaAnimal.NACIDO,
        ["NACIMIENTO"] = ProcedenciaAnimal.NACIDO,
        ["NACIMIENTO EN RANCHO"] = ProcedenciaAnimal.NACIDO,

        ["DONADO"] = ProcedenciaAnimal.DONADO,
        ["DONACION"] = ProcedenciaAnimal.DONADO,
        ["DONACIÓN"] = ProcedenciaAnimal.DONADO,

        ["TRANSFERIDO"] = ProcedenciaAnimal.TRANSFERIDO,
        ["TRASLADO"] = ProcedenciaAnimal.TRANSFERIDO,
        ["TRANSFERENCIA"] = ProcedenciaAnimal.TRANSFERIDO,

        ["INTERCAMBIO"] = ProcedenciaAnimal.INTERCAMBIO,

        ["HEREDADO"] = ProcedenciaAnimal.HEREDADO,
        ["HERENCIA"] = ProcedenciaAnimal.HEREDADO,

        ["OTRO"] = ProcedenciaAnimal.OTRO
    };

    private static readonly Dictionary<string, string> TipoNacimientoAliases = new(StringComparer.OrdinalIgnoreCase)
    {
        ["Natural"] = nameof(TipoNacimientoAnimal.Natural),
        ["Parto natural"] = nameof(TipoNacimientoAnimal.Natural),
        ["Asistido"] = nameof(TipoNacimientoAnimal.Asistido),
        ["Parto asistido"] = nameof(TipoNacimientoAnimal.Asistido),
        ["Cesarea"] = nameof(TipoNacimientoAnimal.Cesarea),
        ["Cesárea"] = nameof(TipoNacimientoAnimal.Cesarea),
        ["TransferenciaEmbrion"] = nameof(TipoNacimientoAnimal.TransferenciaEmbrion),
        ["Transferencia de embrión"] = nameof(TipoNacimientoAnimal.TransferenciaEmbrion),
        ["InseminacionArtificial"] = nameof(TipoNacimientoAnimal.InseminacionArtificial),
        ["Inseminación artificial"] = nameof(TipoNacimientoAnimal.InseminacionArtificial)
    };

    public static bool TryNormalize(string? raw, out ProcedenciaAnimal value)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            value = default;
            return false;
        }

        return Aliases.TryGetValue(raw.Trim(), out value);
    }

    public static string ToCanonicalString(ProcedenciaAnimal value) => value.ToString();

    public static ProcedenciaDetalleDto? DeserializeDetail(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
            return null;

        try
        {
            return JsonSerializer.Deserialize<ProcedenciaDetalleDto>(json, JsonOptions);
        }
        catch
        {
            return null;
        }
    }

    public static (string? SerializedJson, string? Error) ValidateAndNormalizeDetail(
        ProcedenciaAnimal procedencia,
        ProcedenciaDetalleDto? rawDetail,
        DateTime? fechaNacimiento,
        DateTime fechaIngreso)
    {
        var ingresoDate = fechaIngreso.Date;

        static string? Clean(string? value, int maxLength, string fieldLabel, out string? error)
        {
            error = null;
            if (string.IsNullOrWhiteSpace(value)) return null;
            var trimmed = value.Trim();
            if (trimmed.Length > maxLength)
            {
                error = $"{fieldLabel} no puede exceder {maxLength} caracteres.";
                return null;
            }
            return trimmed;
        }

        static DateTime? NormalizeDate(DateTime? value) =>
            value.HasValue ? DateTime.SpecifyKind(value.Value.Date, DateTimeKind.Utc) : null;

        string? err;
        var clean = new ProcedenciaDetalleDto();

        switch (procedencia)
        {
            case ProcedenciaAnimal.PROPIO:
                return (null, null);

            case ProcedenciaAnimal.COMPRADO:
            {
                if (rawDetail is null) return (null, null);

                clean.FechaCompra = NormalizeDate(rawDetail.FechaCompra);
                if (clean.FechaCompra.HasValue && clean.FechaCompra.Value.Date > ingresoDate)
                    return (null, "La fecha de compra no puede ser posterior a la fecha de ingreso.");

                clean.Proveedor = Clean(rawDetail.Proveedor, 150, "El proveedor o vendedor", out err);
                if (err is not null) return (null, err);

                if (rawDetail.PrecioCompra.HasValue)
                {
                    if (rawDetail.PrecioCompra.Value < 0 || rawDetail.PrecioCompra.Value > 100_000_000m)
                        return (null, "El precio de compra debe ser mayor o igual a cero.");
                    clean.PrecioCompra = Math.Round(rawDetail.PrecioCompra.Value, 2);
                }

                clean.DocumentoReferencia = Clean(rawDetail.DocumentoReferencia, 120, "El documento de referencia", out err);
                if (err is not null) return (null, err);

                clean.RanchoOrigen = Clean(rawDetail.RanchoOrigen, 150, "El rancho de origen", out err);
                if (err is not null) return (null, err);
                break;
            }

            case ProcedenciaAnimal.NACIDO:
            {
                if (fechaNacimiento.HasValue && fechaNacimiento.Value.Date > ingresoDate)
                    return (null, "La fecha de nacimiento no puede ser posterior a la fecha de ingreso.");

                if (rawDetail is null) return (null, null);

                if (rawDetail.IdMadre.HasValue && rawDetail.IdMadre.Value == Guid.Empty)
                    return (null, "El identificador de la madre no es válido.");
                if (rawDetail.IdPadre.HasValue && rawDetail.IdPadre.Value == Guid.Empty)
                    return (null, "El identificador del padre no es válido.");
                if (rawDetail.IdMadre.HasValue && rawDetail.IdPadre.HasValue && rawDetail.IdMadre == rawDetail.IdPadre)
                    return (null, "La madre y el padre no pueden ser el mismo animal.");

                clean.IdMadre = rawDetail.IdMadre;
                clean.IdPadre = rawDetail.IdPadre;

                clean.ReferenciaMadre = Clean(rawDetail.ReferenciaMadre, 120, "La referencia de la madre", out err);
                if (err is not null) return (null, err);

                clean.ReferenciaPadre = Clean(rawDetail.ReferenciaPadre, 120, "La referencia del padre", out err);
                if (err is not null) return (null, err);

                if (!string.IsNullOrWhiteSpace(rawDetail.TipoNacimiento))
                {
                    if (!TipoNacimientoAliases.TryGetValue(rawDetail.TipoNacimiento.Trim(), out var normalizedTipo))
                        return (null, "El tipo de nacimiento no pertenece al catálogo permitido (Natural, Asistido, Cesarea, TransferenciaEmbrion, InseminacionArtificial).");
                    clean.TipoNacimiento = normalizedTipo;
                }

                clean.NotasGenealogia = Clean(rawDetail.NotasGenealogia, 400, "Las notas de genealogía", out err);
                if (err is not null) return (null, err);
                break;
            }

            case ProcedenciaAnimal.DONADO:
            {
                if (rawDetail is null)
                    return (null, "Para procedencia DONADO debes indicar la fecha de recepción y la persona o entidad donante.");

                clean.FechaRecepcion = NormalizeDate(rawDetail.FechaRecepcion);
                if (!clean.FechaRecepcion.HasValue)
                    return (null, "La fecha de recepción es obligatoria para animales donados.");
                if (clean.FechaRecepcion.Value.Date > ingresoDate)
                    return (null, "La fecha de recepción no puede ser posterior a la fecha de ingreso.");

                clean.Donante = Clean(rawDetail.Donante, 150, "La persona o entidad donante", out err);
                if (err is not null) return (null, err);
                if (clean.Donante is null)
                    return (null, "La persona o entidad donante es obligatoria para animales donados.");

                clean.DocumentoReferencia = Clean(rawDetail.DocumentoReferencia, 120, "El documento de referencia", out err);
                if (err is not null) return (null, err);
                break;
            }

            case ProcedenciaAnimal.TRANSFERIDO:
            {
                if (rawDetail is null)
                    return (null, "Para procedencia TRANSFERIDO debes indicar el rancho de origen y la fecha de transferencia.");

                clean.RanchoOrigen = Clean(rawDetail.RanchoOrigen, 150, "El rancho de origen", out err);
                if (err is not null) return (null, err);
                if (clean.RanchoOrigen is null)
                    return (null, "El rancho de origen es obligatorio para animales transferidos.");

                clean.FechaTransferencia = NormalizeDate(rawDetail.FechaTransferencia);
                if (!clean.FechaTransferencia.HasValue)
                    return (null, "La fecha de transferencia es obligatoria para animales transferidos.");
                if (clean.FechaTransferencia.Value.Date > ingresoDate)
                    return (null, "La fecha de transferencia no puede ser posterior a la fecha de ingreso.");

                clean.IdMovimientoOrigen = Clean(rawDetail.IdMovimientoOrigen, 80, "El identificador del movimiento", out err);
                if (err is not null) return (null, err);
                break;
            }

            case ProcedenciaAnimal.INTERCAMBIO:
            {
                if (rawDetail is null)
                    return (null, "Para procedencia INTERCAMBIO debes indicar contraparte, fecha y descripción del intercambio.");

                clean.Contraparte = Clean(rawDetail.Contraparte, 150, "La contraparte del intercambio", out err);
                if (err is not null) return (null, err);
                if (clean.Contraparte is null)
                    return (null, "La contraparte es obligatoria para procedencia INTERCAMBIO.");

                clean.FechaIntercambio = NormalizeDate(rawDetail.FechaIntercambio);
                if (!clean.FechaIntercambio.HasValue)
                    return (null, "La fecha del intercambio es obligatoria.");
                if (clean.FechaIntercambio.Value.Date > ingresoDate)
                    return (null, "La fecha del intercambio no puede ser posterior a la fecha de ingreso.");

                clean.DescripcionIntercambio = Clean(rawDetail.DescripcionIntercambio, 400, "La descripción del intercambio", out err);
                if (err is not null) return (null, err);
                if (clean.DescripcionIntercambio is null)
                    return (null, "La descripción del intercambio es obligatoria.");
                break;
            }

            case ProcedenciaAnimal.HEREDADO:
            {
                if (rawDetail is null)
                    return (null, "Para procedencia HEREDADO debes indicar la fecha y la persona o titular de origen.");

                clean.FechaHerencia = NormalizeDate(rawDetail.FechaHerencia);
                if (!clean.FechaHerencia.HasValue)
                    return (null, "La fecha es obligatoria para animales heredados.");
                if (clean.FechaHerencia.Value.Date > ingresoDate)
                    return (null, "La fecha de herencia no puede ser posterior a la fecha de ingreso.");

                clean.TitularOrigen = Clean(rawDetail.TitularOrigen, 150, "La persona o titular de origen", out err);
                if (err is not null) return (null, err);
                if (clean.TitularOrigen is null)
                    return (null, "La persona o titular de origen es obligatoria para animales heredados.");

                clean.DocumentoReferencia = Clean(rawDetail.DocumentoReferencia, 120, "El documento de referencia", out err);
                if (err is not null) return (null, err);
                break;
            }

            case ProcedenciaAnimal.OTRO:
            {
                clean.DescripcionOtro = Clean(rawDetail?.DescripcionOtro, 400, "La descripción de la procedencia", out err);
                if (err is not null) return (null, err);
                if (clean.DescripcionOtro is null)
                    return (null, "Para procedencia OTRO es obligatorio capturar una descripción detallada.");
                break;
            }
        }

        var serialized = JsonSerializer.Serialize(clean, JsonOptions);
        return (serialized == "{}" ? null : serialized, null);
    }

    public static string BuildMovementOriginSummary(string procedencia, ProcedenciaDetalleDto? detail)
    {
        if (!TryNormalize(procedencia, out var canonical))
            return procedencia.Trim();

        return canonical switch
        {
            ProcedenciaAnimal.COMPRADO when !string.IsNullOrWhiteSpace(detail?.Proveedor) => $"COMPRADO ({detail.Proveedor})",
            ProcedenciaAnimal.DONADO when !string.IsNullOrWhiteSpace(detail?.Donante) => $"DONADO ({detail.Donante})",
            ProcedenciaAnimal.TRANSFERIDO when !string.IsNullOrWhiteSpace(detail?.RanchoOrigen) => $"TRANSFERIDO ({detail.RanchoOrigen})",
            ProcedenciaAnimal.INTERCAMBIO when !string.IsNullOrWhiteSpace(detail?.Contraparte) => $"INTERCAMBIO ({detail.Contraparte})",
            ProcedenciaAnimal.HEREDADO when !string.IsNullOrWhiteSpace(detail?.TitularOrigen) => $"HEREDADO ({detail.TitularOrigen})",
            ProcedenciaAnimal.OTRO when !string.IsNullOrWhiteSpace(detail?.DescripcionOtro) =>
                $"OTRO: {(detail.DescripcionOtro.Length > 100 ? detail.DescripcionOtro[..100] : detail.DescripcionOtro)}",
            _ => canonical.ToString()
        };
    }
}
