using System.Net;
using System.Text;
using System.Text.Json;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Services.BoviScale;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace FarmBovi.Tests;

public sealed class BoviScaleRailwayContractTests
{
    private const string ValidApiKey = "test-provider-key-0123456789-ABCDEF";

    [Fact]
    public async Task ContratoBoviScaleIa_EnvíaBase64ConBearerYLeePesoYVersionDeRailway()
    {
        HttpRequestMessage? sentRequest = null;
        string? sentBody = null;
        using var handler = new RecordingHttpHandler(async (request, _) =>
        {
            sentRequest = request;
            sentBody = await request.Content!.ReadAsStringAsync();
            var response = JsonResponse(HttpStatusCode.OK, """{"estimated_weight_kg":341.4,"model_version":"body-model-v0"}""");
            response.Headers.Add("X-BoviScale-Model-Version", "field-bandas-v1");
            return response;
        });
        using var httpClient = NewHttpClient(handler);
        var client = NewClient(httpClient, NewOptions());
        var request = NewRequest(mimeType: " IMAGE/PNG ");

        var result = await client.EstimateWeightAsync(request);

        Assert.True(result.Ok);
        Assert.Equal(PythonEstimationErrorKind.None, result.ErrorKind);
        Assert.Equal(341.4m, result.Data!.EstimatedWeightKg);
        Assert.Equal("kg", result.Data.WeightUnit);
        Assert.Equal("field-bandas-v1", result.Data.ModelVersion);
        Assert.NotNull(sentRequest);
        Assert.Equal(
            "https://boviscale-api-production.up.railway.app/api/predict",
            sentRequest!.RequestUri!.ToString());
        Assert.Equal("Bearer", sentRequest.Headers.Authorization!.Scheme);
        Assert.Equal(ValidApiKey, sentRequest.Headers.Authorization.Parameter);

        using var body = JsonDocument.Parse(sentBody!);
        Assert.Equal(JsonValueKind.Array, body.RootElement.GetProperty("images").ValueKind);
        Assert.Equal(request.Image.Data, body.RootElement.GetProperty("images")[0].GetString());
        Assert.Single(body.RootElement.EnumerateObject());
    }

    [Fact]
    public async Task VersionDeModelo_SiSoloExisteEnJsonSeUsaComoCompatibilidad()
    {
        using var handler = new RecordingHttpHandler((_, _) => Task.FromResult(
            JsonResponse(HttpStatusCode.OK,
                """{"estimated_weight_kg":341.4,"model_version":"body-model-v1"}""")));
        using var httpClient = NewHttpClient(handler);

        var result = await NewClient(httpClient, NewOptions()).EstimateWeightAsync(NewRequest());

        Assert.True(result.Ok);
        Assert.Equal("body-model-v1", result.Data!.ModelVersion);
    }

    [Fact]
    public async Task VersionDeModelo_SiFaltaEnCabeceraYJsonQuedaNula()
    {
        using var handler = new RecordingHttpHandler((_, _) => Task.FromResult(
            JsonResponse(HttpStatusCode.OK, """{"estimated_weight_kg":341.4}""")));
        using var httpClient = NewHttpClient(handler);

        var result = await NewClient(httpClient, NewOptions()).EstimateWeightAsync(NewRequest());

        Assert.True(result.Ok);
        Assert.Null(result.Data!.ModelVersion);
    }

    [Fact]
    public async Task PerfilBoviScaleIa_InferenciaValidaPuedeSuperarLos40Segundos()
    {
        using var handler = new RecordingHttpHandler(async (_, cancellationToken) =>
        {
            await Task.Delay(TimeSpan.FromSeconds(41), cancellationToken);
            return JsonResponse(HttpStatusCode.OK, """{"estimated_weight_kg":341.4}""");
        });
        using var httpClient = NewHttpClient(handler);

        var result = await NewClient(httpClient, NewOptions()).EstimateWeightAsync(NewRequest());

        Assert.True(result.Ok);
        Assert.Equal(341.4m, result.Data!.EstimatedWeightKg);
        Assert.Equal(1, handler.CallCount);
    }

    [Theory]
    [InlineData("legacy", null, 25, 40_000)]
    [InlineData("legacy", -1, 25, 40_000)]
    [InlineData("legacy", 2, 2, 40_000)]
    [InlineData("legacy", 60, 60, 75_000)]
    [InlineData("legacy", 120, 120, 135_000)]
    [InlineData("legacy", 999, 120, 135_000)]
    [InlineData("boviscale-ia", null, 60, 75_000)]
    [InlineData("boviscale-ia", 0, 60, 75_000)]
    [InlineData("boviscale-ia", 2, 2, 75_000)]
    [InlineData("boviscale-ia", 999, 60, 75_000)]
    public void PlazosDeProveedorYCliente_RespetanContratoYConfiguracion(
        string contract, int? configuredSeconds, int providerSeconds, int clientMs)
    {
        var options = new BoviScalePythonOptions { ApiContract = contract };
        if (configuredSeconds.HasValue)
            options.TimeoutSeconds = configuredSeconds.Value;

        Assert.Equal(TimeSpan.FromSeconds(providerSeconds), options.EffectiveTimeout);
        Assert.Equal(clientMs, options.ClientRequestTimeoutMs);
    }

    [Fact]
    public async Task PerfilBoviScaleIa_RechazaConfiguracionInseguraAntesDeEnviarFoto()
    {
        Action<BoviScalePythonOptions>[] invalidConfigurations =
        [
            options => options.BaseUrl = "http://boviscale-api-production.up.railway.app",
            options => options.ApiKey = string.Empty,
            options => options.ApiKey = "short-key",
            options => options.ApiKey = "contains spaces and is long enough but invalid",
            options => options.ApiKeyHeaderName = "X-Api-Key",
            options => options.ApiKeyScheme = string.Empty,
            options => options.ApiKeyScheme = "Basic",
            options => options.AnalyzeEndpoint = "/legacy/predict",
            options => options.BaseUrl = "https://user:pass@boviscale-api-production.up.railway.app"
        ];

        foreach (var configureInvalid in invalidConfigurations)
        {
            var options = NewOptions();
            configureInvalid(options);
            using var handler = new RecordingHttpHandler((_, _) => Task.FromResult(
                JsonResponse(HttpStatusCode.OK, """{"estimated_weight_kg":341.4}""")));
            using var httpClient = NewHttpClient(handler);
            var result = await NewClient(httpClient, options).EstimateWeightAsync(NewRequest());

            Assert.False(result.Ok);
            Assert.Equal(PythonEstimationErrorKind.NotConfigured, result.ErrorKind);
            Assert.Equal(0, handler.CallCount);
        }
    }

    [Theory]
    [InlineData(HttpStatusCode.Unauthorized)]
    [InlineData(HttpStatusCode.Forbidden)]
    public async Task Proveedor_RechazoDeAutenticacionSeClasificaComoErrorDeAutenticacion(
        HttpStatusCode status)
    {
        using var handler = new RecordingHttpHandler((_, _) => Task.FromResult(
            JsonResponse(status, "{}")));
        using var httpClient = NewHttpClient(handler);

        var result = await NewClient(httpClient, NewOptions()).EstimateWeightAsync(NewRequest());

        Assert.False(result.Ok);
        Assert.Equal(PythonEstimationErrorKind.UpstreamAuthError, result.ErrorKind);
        Assert.Equal(1, handler.CallCount);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(14)]
    [InlineData(2001)]
    public async Task ContratoBoviScaleIa_RechazaPesoInvalido(double weight)
    {
        using var handler = new RecordingHttpHandler((_, _) => Task.FromResult(
            JsonResponse(HttpStatusCode.OK, $$"""{"estimated_weight_kg":{{weight}}}""")));
        using var httpClient = NewHttpClient(handler);

        var result = await NewClient(httpClient, NewOptions()).EstimateWeightAsync(NewRequest());

        Assert.False(result.Ok);
        Assert.Equal(PythonEstimationErrorKind.InvalidWeight, result.ErrorKind);
    }

    [Fact]
    public async Task Proveedor_HTTP413SeClasificaComoFotoDemasiadoGrande()
    {
        using var handler = new RecordingHttpHandler((_, _) => Task.FromResult(
            JsonResponse(HttpStatusCode.RequestEntityTooLarge, "{}")));
        using var httpClient = NewHttpClient(handler);

        var result = await NewClient(httpClient, NewOptions()).EstimateWeightAsync(NewRequest());

        Assert.False(result.Ok);
        Assert.Equal(PythonEstimationErrorKind.PhotoTooLarge, result.ErrorKind);
    }

    [Fact]
    public async Task ContratoBoviScaleIa_RechazaFotoMayorA8MiBAntesDeCodificarSolicitud()
    {
        using var handler = new RecordingHttpHandler((_, _) => Task.FromResult(
            JsonResponse(HttpStatusCode.OK, """{"estimated_weight_kg":341.4}""")));
        using var httpClient = NewHttpClient(handler);

        var result = await NewClient(httpClient, NewOptions()).EstimateWeightAsync(
            NewRequest(sizeBytes: BoviScalePythonOptions.BoviScaleIaMaxPhotoBytes + 1));

        Assert.False(result.Ok);
        Assert.Equal(PythonEstimationErrorKind.PhotoTooLarge, result.ErrorKind);
        Assert.Equal(0, handler.CallCount);
    }

    [Fact]
    public async Task ContratoBoviScaleIa_RespuestaCorruptaSeClasificaComoInvalida()
    {
        using var handler = new RecordingHttpHandler((_, _) => Task.FromResult(
            JsonResponse(HttpStatusCode.OK, "{json roto")));
        using var httpClient = NewHttpClient(handler);

        var result = await NewClient(httpClient, NewOptions()).EstimateWeightAsync(NewRequest());

        Assert.False(result.Ok);
        Assert.Equal(PythonEstimationErrorKind.InvalidResponse, result.ErrorKind);
    }

    [Fact]
    public async Task PerfilBoviScaleIa_TimeoutSeClasificaYLaCancelacionDelClienteSePropaga()
    {
        var timeoutOptions = NewOptions();
        timeoutOptions.TimeoutSeconds = 1;
        using (var timeoutHandler = new RecordingHttpHandler(async (_, ct) =>
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
            return JsonResponse(HttpStatusCode.OK, "{}");
        }))
        using (var timeoutHttpClient = NewHttpClient(timeoutHandler))
        {
            var timeout = await NewClient(timeoutHttpClient, timeoutOptions)
                .EstimateWeightAsync(NewRequest());
            Assert.False(timeout.Ok);
            Assert.Equal(PythonEstimationErrorKind.Timeout, timeout.ErrorKind);
        }

        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var cancelHandler = new RecordingHttpHandler(async (_, ct) =>
        {
            started.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
            return JsonResponse(HttpStatusCode.OK, "{}");
        });
        using var cancelHttpClient = NewHttpClient(cancelHandler);
        using var cancellation = new CancellationTokenSource();
        var pending = NewClient(cancelHttpClient, NewOptions())
            .EstimateWeightAsync(NewRequest(), cancellation.Token);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cancellation.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
    }

    private static BoviScalePythonOptions NewOptions()
    {
        return new BoviScalePythonOptions
        {
            BaseUrl = "https://boviscale-api-production.up.railway.app",
            AnalyzeEndpoint = "/api/predict",
            ApiContract = "boviscale-ia",
            ApiKeyHeaderName = "Authorization",
            ApiKeyScheme = "Bearer",
            ApiKey = ValidApiKey,
            AllowedWeightUnit = "kg",
            ImageTransportFormat = "base64"
        };
    }

    private static BoviScalePythonClient NewClient(
        HttpClient httpClient,
        BoviScalePythonOptions options) => new(
            httpClient,
            Options.Create(options),
            NullLogger<BoviScalePythonClient>.Instance);

    private static HttpClient NewHttpClient(HttpMessageHandler handler) => new(handler)
    {
        Timeout = Timeout.InfiniteTimeSpan
    };

    private static HttpResponseMessage JsonResponse(HttpStatusCode status, string body) => new(status)
    {
        Content = new StringContent(body, Encoding.UTF8, "application/json")
    };

    private static PythonEstimateWeightRequestDto NewRequest(
        long sizeBytes = 13,
        string mimeType = "image/jpeg") => new(
        Guid.NewGuid(),
        Guid.NewGuid(),
        Guid.NewGuid(),
        Guid.NewGuid(),
        new PythonAnimalContextDto("Brahman", "Hembra", 30),
        new PythonImagePayloadDto("base64", mimeType, "dGVzdC1pbWFnZQ=="),
        new PythonImageMetadataDto(sizeBytes, null, DateTime.UtcNow, "lateral", null));

    private sealed class RecordingHttpHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        public int CallCount { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            CallCount++;
            return handler(request, cancellationToken);
        }
    }
}
