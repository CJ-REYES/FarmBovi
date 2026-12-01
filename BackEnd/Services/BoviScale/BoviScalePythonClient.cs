using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using FarmBovi.Api.DTOs;
using Microsoft.Extensions.Options;

namespace FarmBovi.Api.Services.BoviScale;

/// <summary>
/// Implementación HTTP sobre <see cref="IHttpClientFactory"/> para comunicarse con la API Python de BoviScale.
/// - Serializa/deserializa JSON estrictamente tipado.
/// - Aplica cancelación combinada (cliente + timeout configurado).
/// - Valida peso estimado, unidad de medida y rango configurado.
/// - Emite logs técnicos estructurados sin registrar nunca imágenes Base64, URLs internas ni secretos.
/// </summary>
public sealed class BoviScalePythonClient(
    HttpClient httpClient,
    IOptions<BoviScalePythonOptions> optionsAccessor,
    ILogger<BoviScalePythonClient> logger) : IBoviScalePythonClient
{
    private const int MaxResponseBytes = 64 * 1024;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true
    };

    public async Task<PythonEstimationCallResult> EstimateWeightAsync(
        PythonEstimateWeightRequestDto request,
        CancellationToken ct = default)
    {
        var opts = optionsAccessor.Value;

        if (!TryBuildTargetUri(opts, out var targetUri) || opts.EffectiveWeightUnit != "kg" ||
            !opts.SupportsConfiguredApiContract ||
            !opts.SupportsConfiguredImageTransport || request.Image.Format != "base64" ||
            !opts.HasValidBoviScaleIaConfiguration)
        {
            logger.LogWarning(
                "BoviScale Python no configurado correctamente. RequestId={RequestId} AnimalId={AnimalId} RanchId={RanchId}",
                request.RequestId,
                request.AnimalId,
                request.RanchId);

            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.NotConfigured,
                "El servicio de estimación de peso BoviScale no está configurado en el servidor.");
        }

        if (opts.UsesBoviScaleIaContract &&
            (request.ImageMetadata.SizeBytes > BoviScalePythonOptions.BoviScaleIaMaxPhotoBytes ||
             Base64EncodedLength(request.Image.Data) > Base64Limit(BoviScalePythonOptions.BoviScaleIaMaxPhotoBytes)))
        {
            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.PhotoTooLarge,
                "BoviScale-IA acepta fotografías de hasta 8 MiB. Selecciona una imagen más pequeña.");
        }

        if (opts.UsesBoviScaleIaContract &&
            !BoviScalePythonOptions.SupportsBoviScaleIaMimeType(request.Image.MimeType))
        {
            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.ModelRejected,
                "BoviScale-IA acepta fotografías JPEG, PNG o WebP.");
        }

        var timeout = opts.EffectiveTimeout;
        var sw = Stopwatch.StartNew();

        logger.LogInformation(
            "Enviando solicitud a API Python BoviScale. RequestId={RequestId} RanchId={RanchId} AnimalId={AnimalId} MediaId={MediaId} ImageBytes={ImageBytes} Format={Format}",
            request.RequestId,
            request.RanchId,
            request.AnimalId,
            request.MediaId,
            request.ImageMetadata.SizeBytes,
            request.Image.Format);

        using var httpRequest = new HttpRequestMessage(HttpMethod.Post, targetUri);
        httpRequest.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        httpRequest.Headers.TryAddWithoutValidation("X-Request-Id", request.RequestId.ToString());
        httpRequest.Headers.TryAddWithoutValidation("X-Idempotency-Key", request.RequestId.ToString());

        if (!string.IsNullOrWhiteSpace(opts.ApiKey))
        {
            if (string.IsNullOrWhiteSpace(opts.ApiKeyHeaderName) ||
                opts.ApiKey.AsSpan().ContainsAny('\r', '\n'))
            {
                return InvalidApiKeyConfiguration();
            }

            var headerValue = opts.ApiKey.Trim();
            if (!string.IsNullOrWhiteSpace(opts.ApiKeyScheme))
            {
                try
                {
                    headerValue = new AuthenticationHeaderValue(
                        opts.ApiKeyScheme.Trim(),
                        headerValue).ToString();
                }
                catch (FormatException)
                {
                    return InvalidApiKeyConfiguration();
                }
            }

            if (!httpRequest.Headers.TryAddWithoutValidation(opts.ApiKeyHeaderName.Trim(), headerValue))
                return InvalidApiKeyConfiguration();
        }

        var payloadJson = opts.UsesBoviScaleIaContract
            ? JsonSerializer.Serialize(new BoviScaleIaPredictionRequest([request.Image.Data]), JsonOptions)
            : JsonSerializer.Serialize(request, JsonOptions);
        httpRequest.Content = new StringContent(payloadJson, Encoding.UTF8, "application/json");

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(timeout);

        try
        {
            using var response = await httpClient.SendAsync(
                httpRequest,
                HttpCompletionOption.ResponseHeadersRead,
                timeoutCts.Token);

            if (!response.IsSuccessStatusCode)
                return HandleUpstreamHttpError(request, response, sw.ElapsedMilliseconds);

            var mediaType = response.Content.Headers.ContentType?.MediaType;
            if (mediaType is null ||
                !(mediaType.Equals("application/json", StringComparison.OrdinalIgnoreCase) ||
                  mediaType.EndsWith("+json", StringComparison.OrdinalIgnoreCase)))
            {
                return PythonEstimationCallResult.Failure(
                    PythonEstimationErrorKind.InvalidResponse,
                    "El servicio de estimación devolvió una respuesta sin tipo de contenido JSON.");
            }

            var maxBytes = Math.Min(MaxResponseBytes, httpClient.MaxResponseContentBufferSize);
            if (response.Content.Headers.ContentLength > maxBytes)
                return ResponseTooLarge();

            await using var body = await response.Content.ReadAsStreamAsync(timeoutCts.Token);
            var buffer = new byte[maxBytes + 1];
            var length = await body.ReadAtLeastAsync(buffer, buffer.Length, throwOnEndOfStream: false, timeoutCts.Token);
            if (length > maxBytes)
                return ResponseTooLarge();

            var parsed = JsonSerializer.Deserialize<PythonEstimateWeightResponseDto>(
                buffer.AsSpan(0, length), JsonOptions);
            if (parsed is null)
            {
                return PythonEstimationCallResult.Failure(
                    PythonEstimationErrorKind.InvalidResponse,
                    "No se pudo interpretar la respuesta del servicio de estimación.");
            }

            var responseModelVersion = opts.UsesBoviScaleIaContract && response.Headers.TryGetValues(
                "X-BoviScale-Model-Version",
                out var versions)
                ? versions.FirstOrDefault()
                : null;
            return ValidateAndMapSuccessResponse(
                request, parsed, opts, sw.ElapsedMilliseconds, responseModelVersion);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            sw.Stop();
            logger.LogWarning(
                "Solicitud BoviScale cancelada por el cliente. RequestId={RequestId} ElapsedMs={ElapsedMs}",
                request.RequestId,
                sw.ElapsedMilliseconds);
            throw;
        }
        catch (OperationCanceledException)
        {
            sw.Stop();
            logger.LogWarning(
                "Tiempo de espera agotado al contactar API Python BoviScale. RequestId={RequestId} AnimalId={AnimalId} TimeoutSec={TimeoutSec} ElapsedMs={ElapsedMs}",
                request.RequestId,
                request.AnimalId,
                timeout.TotalSeconds,
                sw.ElapsedMilliseconds);

            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.Timeout,
                "Se agotó el tiempo de espera al contactar el servicio de estimación de peso.");
        }
        catch (HttpRequestException ex)
        {
            sw.Stop();
            logger.LogError(
                "Error de conexión con API Python BoviScale. RequestId={RequestId} AnimalId={AnimalId} StatusCode={StatusCode} ElapsedMs={ElapsedMs} ErrorType={ErrorType}",
                request.RequestId,
                request.AnimalId,
                ex.StatusCode,
                sw.ElapsedMilliseconds,
                ex.GetType().Name);

            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.ConnectionError,
                "No fue posible establecer conexión con el servicio de estimación de peso.");
        }
        catch (IOException)
        {
            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.ConnectionError,
                "Se interrumpió la conexión al recibir la respuesta del servicio de estimación.");
        }
        catch (JsonException)
        {
            logger.LogWarning(
                "API Python BoviScale devolvió JSON inválido. RequestId={RequestId} ElapsedMs={ElapsedMs}",
                request.RequestId,
                sw.ElapsedMilliseconds);
            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.InvalidResponse,
                "El servicio de estimación devolvió una respuesta JSON inválida.");
        }
    }

    private static PythonEstimationCallResult ResponseTooLarge() =>
        PythonEstimationCallResult.Failure(
            PythonEstimationErrorKind.InvalidResponse,
            "La respuesta del servicio de estimación excedió el tamaño permitido.");

    private PythonEstimationCallResult HandleUpstreamHttpError(
        PythonEstimateWeightRequestDto request,
        HttpResponseMessage response,
        long elapsedMs)
    {
        var status = response.StatusCode;

        logger.LogWarning(
            "API Python BoviScale respondió error HTTP {StatusCode}. RequestId={RequestId} AnimalId={AnimalId} ElapsedMs={ElapsedMs}",
            (int)status,
            request.RequestId,
            request.AnimalId,
            elapsedMs);

        if (status == HttpStatusCode.TooManyRequests)
        {
            var retryAfterSeconds = ParseRetryAfterSeconds(response.Headers.RetryAfter);
            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.RateLimited,
                "El servicio de estimación alcanzó su límite temporal de solicitudes. Intenta nuevamente más tarde.",
                retryAfterSeconds: retryAfterSeconds);
        }

        if (status == HttpStatusCode.RequestEntityTooLarge)
        {
            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.PhotoTooLarge,
                "La fotografía supera el límite del proveedor configurado. Selecciona una imagen más pequeña.");
        }

        if (status is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
        {
            logger.LogError(
                "Error de autenticación entre GanaBivi y API Python BoviScale (HTTP {StatusCode}). Verifica BoviScale:ApiKey. RequestId={RequestId}",
                (int)status,
                request.RequestId);

            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.UpstreamAuthError,
                "Error de autenticación interna con el servicio de estimación de peso.");
        }

        if (status is HttpStatusCode.UnprocessableEntity or HttpStatusCode.BadRequest)
        {
            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.ModelRejected,
                "El modelo de estimación no pudo procesar la fotografía enviada.");
        }

        if (status == HttpStatusCode.GatewayTimeout)
        {
            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.Timeout,
                "El servicio de estimación excedió el tiempo máximo de procesamiento.");
        }

        return PythonEstimationCallResult.Failure(
            PythonEstimationErrorKind.UpstreamUnavailable,
            "El servicio de estimación de peso no está disponible temporalmente.");
    }

    private PythonEstimationCallResult ValidateAndMapSuccessResponse(
        PythonEstimateWeightRequestDto request,
        PythonEstimateWeightResponseDto parsed,
        BoviScalePythonOptions opts,
        long elapsedMs,
        string? responseModelVersion)
    {
        if ((parsed.RequestId.HasValue && parsed.RequestId.Value != request.RequestId) ||
            (parsed.AnimalId.HasValue && parsed.AnimalId.Value != request.AnimalId))
        {
            logger.LogWarning(
                "Identidad de respuesta Python incompatible con la solicitud. RequestId={RequestId}",
                request.RequestId);

            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.InvalidResponse,
                "La respuesta del servicio de estimación no corresponde a la solicitud enviada.");
        }

        var status = (parsed.Status ?? string.Empty).Trim().ToLowerInvariant();
        var estimatedWeight = opts.UsesBoviScaleIaContract
            ? parsed.EstimatedWeightKg
            : parsed.EstimatedWeight;
        var isBoviScaleIaResponse = opts.UsesBoviScaleIaContract && estimatedWeight.HasValue;
        if (status != "completed" && !(isBoviScaleIaResponse && string.IsNullOrEmpty(status)))
        {
            const string reason = "El servicio de estimación no completó el procesamiento.";

            var kind = status is "rejected_image" or "rejected"
                ? PythonEstimationErrorKind.ModelRejected
                : PythonEstimationErrorKind.InvalidResponse;

            logger.LogWarning(
                "API Python BoviScale devolvió estado no completado. RequestId={RequestId} Classification={Classification} ElapsedMs={ElapsedMs}",
                request.RequestId,
                kind,
                elapsedMs);

            return PythonEstimationCallResult.Failure(kind, reason);
        }

        var expectedUnit = opts.EffectiveWeightUnit;
        var receivedUnit = (parsed.WeightUnit ?? string.Empty).Trim().ToLowerInvariant();
        if (opts.UsesBoviScaleIaContract && string.IsNullOrEmpty(receivedUnit))
            receivedUnit = expectedUnit;
        if (!string.Equals(receivedUnit, expectedUnit, StringComparison.OrdinalIgnoreCase))
        {
            logger.LogWarning(
                "Unidad de peso inválida recibida desde API Python. RequestId={RequestId} ExpectedUnit={Expected}",
                request.RequestId,
                expectedUnit);

            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.InvalidWeight,
                $"La unidad de peso devuelta no es válida. Se esperaba '{expectedUnit}'.");
        }

        if (!estimatedWeight.HasValue)
        {
            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.InvalidWeight,
                "El servicio de estimación no devolvió un peso estimado.");
        }

        var weight = estimatedWeight.Value;
        var minWeight = opts.EffectiveMinWeightKg;
        var maxWeight = opts.EffectiveMaxWeightKg;
        if (weight <= 0 || weight < minWeight || weight > maxWeight)
        {
            logger.LogWarning(
                "Peso estimado fuera de límites configurados. RequestId={RequestId} AnimalId={AnimalId} Weight={Weight} Min={Min} Max={Max}",
                request.RequestId,
                request.AnimalId,
                weight,
                minWeight,
                maxWeight);

            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.InvalidWeight,
                $"El peso estimado devuelto ({weight:0.##} {expectedUnit}) está fuera del rango válido configurado ({minWeight:0.##}–{maxWeight:0.##} {expectedUnit}).");
        }

        decimal? normalizedConfidence = null;
        if (parsed.Confidence.HasValue)
        {
            if (parsed.Confidence.Value < 0m || parsed.Confidence.Value > 1m)
            {
                logger.LogWarning(
                    "Confianza fuera de rango [0,1] recibida desde API Python. RequestId={RequestId} Confidence={Confidence}",
                    request.RequestId,
                    parsed.Confidence.Value);

                return PythonEstimationCallResult.Failure(
                    PythonEstimationErrorKind.InvalidResponse,
                    "El valor de confianza devuelto por el modelo está fuera del rango válido [0, 1].");
            }
            normalizedConfidence = decimal.Round(parsed.Confidence.Value, 4, MidpointRounding.AwayFromZero);
        }

        if (parsed.ProcessingTimeMs is < 0)
        {
            return PythonEstimationCallResult.Failure(
                PythonEstimationErrorKind.InvalidResponse,
                "El servicio de estimación devolvió un tiempo de procesamiento negativo.");
        }

        logger.LogInformation(
            "Estimación BoviScale completada correctamente. RequestId={RequestId} RanchId={RanchId} AnimalId={AnimalId} WeightKg={WeightKg} ElapsedMs={ElapsedMs}",
            request.RequestId,
            request.RanchId,
            request.AnimalId,
            weight,
            elapsedMs);

        var headerModelVersion = NormalizeModelVersion(responseModelVersion);
        var bodyModelVersion = NormalizeModelVersion(parsed.ModelVersion);
        if (headerModelVersion is not null && bodyModelVersion is not null &&
            !string.Equals(headerModelVersion, bodyModelVersion, StringComparison.Ordinal))
        {
            logger.LogWarning(
                "El proveedor devolvió versiones de modelo contradictorias; se toma X-BoviScale-Model-Version como fuente autoritativa. RequestId={RequestId}",
                request.RequestId);
        }

        return PythonEstimationCallResult.Success(new PythonEstimationSuccess(
            EstimatedWeightKg: decimal.Round(weight, 3, MidpointRounding.AwayFromZero),
            WeightUnit: expectedUnit,
            Confidence: normalizedConfidence,
            ModelVersion: headerModelVersion ?? bodyModelVersion,
            Notes: string.IsNullOrWhiteSpace(parsed.Notes) ? null : parsed.Notes.Trim(),
            ProcessingTimeMs: parsed.ProcessingTimeMs));
    }

    private static string? NormalizeModelVersion(string? version)
    {
        var normalized = version?.Trim();
        return string.IsNullOrEmpty(normalized) ? null : normalized;
    }

    private static PythonEstimationCallResult InvalidApiKeyConfiguration() =>
        PythonEstimationCallResult.Failure(
            PythonEstimationErrorKind.NotConfigured,
            "La autenticación del servicio BoviScale no está configurada correctamente.");

    private static int Base64Limit(long byteLimit) => checked((int)(4 * ((byteLimit + 2) / 3)));

    private static int Base64EncodedLength(string? encoded) =>
        encoded is null ? int.MaxValue : encoded.Length;

    private sealed record BoviScaleIaPredictionRequest(
        [property: System.Text.Json.Serialization.JsonPropertyName("images")] string[] Images);

    private static bool TryBuildTargetUri(BoviScalePythonOptions opts, out Uri targetUri)
    {
        targetUri = null!;
        if (string.IsNullOrWhiteSpace(opts.BaseUrl))
            return false;

        if (!Uri.TryCreate(opts.BaseUrl.Trim(), UriKind.Absolute, out var baseUri) ||
            (baseUri.Scheme != Uri.UriSchemeHttp && baseUri.Scheme != Uri.UriSchemeHttps) ||
            !string.IsNullOrEmpty(baseUri.UserInfo) ||
            !string.IsNullOrEmpty(baseUri.Query) ||
            !string.IsNullOrEmpty(baseUri.Fragment))
        {
            return false;
        }

        var endpoint = string.IsNullOrWhiteSpace(opts.AnalyzeEndpoint)
            ? "/api/v1/estimate-weight"
            : opts.AnalyzeEndpoint.Trim();

        if (endpoint.StartsWith("//", StringComparison.Ordinal) || endpoint.Contains('\\') ||
            endpoint.Contains('?') || endpoint.Contains('#') ||
            Uri.TryCreate(endpoint.TrimStart('/'), UriKind.Absolute, out _))
            return false;

        var normalizedBase = new Uri(baseUri.AbsoluteUri.TrimEnd('/') + "/");
        if (!Uri.TryCreate(normalizedBase, endpoint.TrimStart('/'), out var candidate) ||
            candidate.GetLeftPart(UriPartial.Authority) != baseUri.GetLeftPart(UriPartial.Authority))
            return false;

        targetUri = candidate;
        return true;
    }

    private static int? ParseRetryAfterSeconds(RetryConditionHeaderValue? header)
    {
        if (header is null) return null;
        var remaining = header.Delta ?? header.Date - DateTimeOffset.UtcNow;
        return remaining is { } delay
            ? (int)Math.Clamp(Math.Ceiling(delay.TotalSeconds), 1, int.MaxValue)
            : null;
    }
}
