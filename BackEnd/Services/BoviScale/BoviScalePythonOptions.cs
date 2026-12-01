namespace FarmBovi.Api.Services.BoviScale;

/// <summary>
/// Configuración del servicio externo en Python para estimación de peso BoviScale.
/// Debe configurarse mediante User Secrets (desarrollo) o variables de entorno
/// (<c>BoviScale__BaseUrl</c>, <c>BoviScale__ApiKey</c>) y jamás exponerse al navegador.
/// </summary>
public sealed class BoviScalePythonOptions
{
    public const string SectionName = "BoviScale";
    public const long BoviScaleIaMaxPhotoBytes = 8L * 1024 * 1024;

    /// <summary>URL base interna del servicio Python (ej. <c>http://boviscale-ml:8000</c>).</summary>
    public string BaseUrl { get; set; } = string.Empty;

    /// <summary>Ruta del endpoint de inferencia en Python.</summary>
    public string AnalyzeEndpoint { get; set; } = "/api/v1/estimate-weight";

    /// <summary>Nombre del encabezado HTTP para autenticación servicio-a-servicio.</summary>
    public string ApiKeyHeaderName { get; set; } = "X-Api-Key";

    /// <summary>Esquema opcional de autenticación, por ejemplo <c>Bearer</c>.</summary>
    public string ApiKeyScheme { get; set; } = string.Empty;

    /// <summary>Contrato del proveedor remoto: <c>legacy</c> o <c>boviscale-ia</c>.</summary>
    public string ApiContract { get; set; } = "legacy";

    /// <summary>Secreto servicio-a-servicio (solo en User Secrets o variable de entorno).</summary>
    public string ApiKey { get; set; } = string.Empty;

    /// <summary>Tiempo máximo hacia el proveedor. Un valor no positivo usa el predeterminado del contrato.</summary>
    public int TimeoutSeconds { get; set; }

    /// <summary>Límite inferior plausible del peso estimado en kilogramos (&gt; 0).</summary>
    public decimal MinValidWeightKg { get; set; } = 15m;

    /// <summary>Límite superior plausible del peso estimado en kilogramos.</summary>
    public decimal MaxValidWeightKg { get; set; } = 2000m;

    /// <summary>Unidad de medida canónica aceptada desde la API Python.</summary>
    public string AllowedWeightUnit { get; set; } = "kg";

    /// <summary>Formato de representación de la imagen dentro del JSON acordado (<c>base64</c>).</summary>
    public string ImageTransportFormat { get; set; } = "base64";

    private int DefaultTimeoutSeconds => UsesBoviScaleIaContract ? 60 : 25;

    public TimeSpan EffectiveTimeout => TimeSpan.FromSeconds(Math.Min(
        TimeoutSeconds > 0 ? TimeoutSeconds : DefaultTimeoutSeconds,
        UsesBoviScaleIaContract ? 60 : 120));

    // Reserva 15 s adicionales para que GanaBivi valide, persista y devuelva el resultado.
    public int ClientRequestTimeoutMs =>
        (Math.Max(DefaultTimeoutSeconds, (int)EffectiveTimeout.TotalSeconds) + 15) * 1000;

    public decimal EffectiveMinWeightKg => MinValidWeightKg > 0 ? MinValidWeightKg : 1m;

    public decimal EffectiveMaxWeightKg =>
        MaxValidWeightKg > EffectiveMinWeightKg ? MaxValidWeightKg : 2500m;

    public string EffectiveWeightUnit =>
        string.IsNullOrWhiteSpace(AllowedWeightUnit) ? "kg" : AllowedWeightUnit.Trim().ToLowerInvariant();

    public bool SupportsConfiguredImageTransport =>
        string.IsNullOrWhiteSpace(ImageTransportFormat) ||
        string.Equals(ImageTransportFormat.Trim(), "base64", StringComparison.OrdinalIgnoreCase);

    public bool UsesBoviScaleIaContract =>
        string.Equals(ApiContract?.Trim(), "boviscale-ia", StringComparison.OrdinalIgnoreCase);

    public bool SupportsConfiguredApiContract =>
        UsesBoviScaleIaContract ||
        string.Equals(ApiContract?.Trim(), "legacy", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// El perfil BoviScale-IA solo transmite fotografías a un origen HTTPS con la ruta,
    /// autenticación y formatos que publica el proveedor. El perfil legado no cambia.
    /// </summary>
    public bool HasValidBoviScaleIaConfiguration
    {
        get
        {
            if (!UsesBoviScaleIaContract)
                return true;

            if (!Uri.TryCreate(BaseUrl?.Trim(), UriKind.Absolute, out var baseUri) ||
                baseUri.Scheme != Uri.UriSchemeHttps ||
                !string.Equals(baseUri.AbsolutePath, "/", StringComparison.Ordinal) ||
                !string.IsNullOrEmpty(baseUri.UserInfo) ||
                !string.IsNullOrEmpty(baseUri.Query) ||
                !string.IsNullOrEmpty(baseUri.Fragment) ||
                !string.Equals(AnalyzeEndpoint?.Trim(), "/api/predict", StringComparison.Ordinal) ||
                !string.Equals(ApiKeyHeaderName?.Trim(), "Authorization", StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(ApiKeyScheme?.Trim(), "Bearer", StringComparison.OrdinalIgnoreCase) ||
                !IsValidProviderCredential(ApiKey) ||
                EffectiveWeightUnit != "kg" ||
                !string.Equals(ImageTransportFormat?.Trim(), "base64", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            return true;
        }
    }

    public static bool SupportsBoviScaleIaMimeType(string? mimeType) =>
        mimeType?.Trim().ToLowerInvariant() is "image/jpeg" or "image/png" or "image/webp";

    private static bool IsValidProviderCredential(string? credential)
    {
        if (string.IsNullOrWhiteSpace(credential))
            return false;

        var value = credential.Trim();
        if (value.Length < 32)
            return false;

        foreach (var character in value)
        {
            if (!char.IsAsciiLetterOrDigit(character) && character is not ('-' or '_'))
                return false;
        }

        return true;
    }
}
