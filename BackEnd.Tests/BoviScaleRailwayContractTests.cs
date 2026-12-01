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
    [Fact]
    public async Task ContratoBoviScaleIa_EnvíaBase64ConBearerYLeePesoYVersionDeRailway()
    {
        HttpRequestMessage? sentRequest = null;
        string? sentBody = null;

        using var handler = new RecordingHttpHandler(async request =>
        {
            sentRequest = request;
            sentBody = await request.Content!.ReadAsStringAsync();
            var response = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"estimated_weight_kg":341.4}""",
                    Encoding.UTF8,
                    "application/json")
            };
            response.Headers.Add("X-BoviScale-Model-Version", "field-bandas-v1");
            return response;
        });

        using var httpClient = new HttpClient(handler);
        var options = Options.Create(new BoviScalePythonOptions
        {
            BaseUrl = "https://boviscale-api-production.up.railway.app",
            AnalyzeEndpoint = "/api/predict",
            ApiContract = "boviscale-ia",
            ApiKeyHeaderName = "Authorization",
            ApiKeyScheme = "Bearer",
            ApiKey = "test-key",
            AllowedWeightUnit = "kg",
            ImageTransportFormat = "base64"
        });
        var client = new BoviScalePythonClient(
            httpClient,
            options,
            NullLogger<BoviScalePythonClient>.Instance);
        var request = NewRequest();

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
        Assert.Equal("test-key", sentRequest.Headers.Authorization.Parameter);

        using var body = JsonDocument.Parse(sentBody!);
        Assert.Equal(
            JsonValueKind.Array,
            body.RootElement.GetProperty("images").ValueKind);
        Assert.Equal(
            request.Image.Data,
            body.RootElement.GetProperty("images")[0].GetString());
        Assert.Single(body.RootElement.EnumerateObject());
    }

    [Fact]
    public async Task ContratoBoviScaleIa_RechazaLaRespuestaSinPeso()
    {
        using var handler = new RecordingHttpHandler(_ => Task.FromResult(
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"status":"completed"}""",
                    Encoding.UTF8,
                    "application/json")
            }));
        using var httpClient = new HttpClient(handler);
        var options = Options.Create(new BoviScalePythonOptions
        {
            BaseUrl = "https://boviscale-api-production.up.railway.app",
            AnalyzeEndpoint = "/api/predict",
            ApiContract = "boviscale-ia",
            ApiKeyHeaderName = "Authorization",
            ApiKeyScheme = "Bearer",
            ApiKey = "test-key"
        });
        var client = new BoviScalePythonClient(
            httpClient,
            options,
            NullLogger<BoviScalePythonClient>.Instance);

        var result = await client.EstimateWeightAsync(NewRequest());

        Assert.False(result.Ok);
        Assert.Equal(PythonEstimationErrorKind.InvalidWeight, result.ErrorKind);
    }

    private static PythonEstimateWeightRequestDto NewRequest()
    {
        var requestId = Guid.NewGuid();
        return new PythonEstimateWeightRequestDto(
            requestId,
            Guid.NewGuid(),
            Guid.NewGuid(),
            Guid.NewGuid(),
            new PythonAnimalContextDto("Brahman", "Hembra", 30),
            new PythonImagePayloadDto("base64", "image/jpeg", "dGVzdC1pbWFnZQ=="),
            new PythonImageMetadataDto(13, null, DateTime.UtcNow, "lateral", null));
    }

    private sealed class RecordingHttpHandler(
        Func<HttpRequestMessage, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken) => handler(request);
    }
}
