using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc.Testing;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services.BoviScale;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Xunit;

namespace FarmBovi.Tests;

public sealed class BoviScaleIntegrationTests : IAsyncLifetime
{
    private static readonly PasswordHasher<Usuario> Hasher = new();

    private const string InternalPythonUrl = "http://python-internal-secret.local:8765";
    private const string InternalPythonApiKey = "super-secret-python-api-key-998877";

    // PNG válido 1x1 (67 bytes)
    private static readonly byte[] ValidPngBytes = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");

    private readonly FarmBoviApiFactory _baseFactory = new();
    private readonly StubPythonHttpHandler _pythonHandler = new();
    private readonly CapturingLoggerProvider _loggerProvider = new();
    private WebApplicationFactory<Program> _factory = null!;

    private readonly Guid _userA = Guid.NewGuid();
    private readonly Guid _userB = Guid.NewGuid();
    private readonly Guid _userInactive = Guid.NewGuid();
    private readonly Guid _ranchA = Guid.NewGuid();
    private readonly Guid _ranchB = Guid.NewGuid();
    private readonly Guid _animalA1 = Guid.NewGuid();
    private readonly Guid _animalA2 = Guid.NewGuid();
    private readonly Guid _animalB1 = Guid.NewGuid();
    private Guid _mediaA1;
    private Guid _mediaB1;

    public async Task InitializeAsync()
    {
        _factory = ConfigureFactory(_baseFactory);
        await SeedDomainAsync(_factory);
    }

    private WebApplicationFactory<Program> ConfigureFactory(
        FarmBoviApiFactory factory,
        bool useBoviScaleIaContract = false) =>
        factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting(
                "BoviScale:BaseUrl",
                useBoviScaleIaContract ? "https://boviscale-ia-test.local" : InternalPythonUrl);
            builder.UseSetting(
                "BoviScale:AnalyzeEndpoint",
                useBoviScaleIaContract ? "/api/predict" : "/api/v1/estimate-weight");
            builder.UseSetting(
                "BoviScale:ApiKeyHeaderName",
                useBoviScaleIaContract ? "Authorization" : "X-Api-Key");
            builder.UseSetting("BoviScale:ApiKeyScheme", useBoviScaleIaContract ? "Bearer" : string.Empty);
            builder.UseSetting("BoviScale:ApiContract", useBoviScaleIaContract ? "boviscale-ia" : "legacy");
            builder.UseSetting("BoviScale:ApiKey", InternalPythonApiKey);
            builder.UseSetting("BoviScale:TimeoutSeconds", useBoviScaleIaContract ? "60" : "2");
            builder.UseSetting("BoviScale:MinValidWeightKg", "15");
            builder.UseSetting("BoviScale:MaxValidWeightKg", "2000");
            builder.UseSetting("BoviScale:AllowedWeightUnit", "kg");
            builder.UseSetting("BoviScale:ImageTransportFormat", "base64");

            builder.ConfigureTestServices(services =>
            {
                services.AddSingleton<ILoggerProvider>(_loggerProvider);
                services.AddHttpClient<IBoviScalePythonClient, BoviScalePythonClient>(client =>
                {
                    client.Timeout = Timeout.InfiniteTimeSpan;
                }).ConfigurePrimaryHttpMessageHandler(() => _pythonHandler);
            });
        });

    public Task DisposeAsync()
    {
        _factory.Dispose();
        _baseFactory.Dispose();
        _pythonHandler.Dispose();
        _loggerProvider.Dispose();
        return Task.CompletedTask;
    }

    private async Task SeedDomainAsync(WebApplicationFactory<Program> factory)
    {
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
            var uA = NewUser(_userA, "Carlos Ganadero", "carlos.bs@farmbovi.test", "Activo");
            var uB = NewUser(_userB, "Pedro Externo", "pedro.bs@farmbovi.test", "Activo");
            var uInact = NewUser(_userInactive, "Usuario Inactivo", "inactivo.bs@farmbovi.test", "Inactivo");
            db.Usuarios.AddRange(uA, uB, uInact);

            db.Ranchos.AddRange(
                new Rancho { IdRancho = _ranchA, Nombre = "Rancho Norte", UbicacionGeneral = "Norte", Estado = "Activo", IdAutor = _userA },
                new Rancho { IdRancho = _ranchB, Nombre = "Rancho Sur", UbicacionGeneral = "Sur", Estado = "Activo", IdAutor = _userB });

            db.UsuarioRanchos.AddRange(
                new UsuarioRancho { IdUsuario = _userA, IdRancho = _ranchA, Rol = "Administrador", Estado = "Activo" },
                new UsuarioRancho { IdUsuario = _userB, IdRancho = _ranchB, Rol = "Administrador", Estado = "Activo" },
                new UsuarioRancho { IdUsuario = _userInactive, IdRancho = _ranchA, Rol = "Operador", Estado = "Activo" });

            db.Animales.AddRange(
                new Animal
                {
                    IdAnimal = _animalA1,
                    IdRancho = _ranchA,
                    Arete = "BS-A1",
                    Raza = "Brahman",
                    Sexo = "Hembra",
                    FechaNacimiento = new DateTime(2024, 5, 1, 0, 0, 0, DateTimeKind.Utc),
                    FechaIngreso = new DateTime(2025, 1, 10, 0, 0, 0, DateTimeKind.Utc),
                    Procedencia = "Propio",
                    Estado = "Activo",
                    IdAutor = _userA
                },
                new Animal
                {
                    IdAnimal = _animalA2,
                    IdRancho = _ranchA,
                    Arete = "BS-A2",
                    Raza = "Angus",
                    Sexo = "Macho",
                    FechaIngreso = new DateTime(2025, 2, 10, 0, 0, 0, DateTimeKind.Utc),
                    Procedencia = "Propio",
                    Estado = "Activo",
                    IdAutor = _userA
                },
                new Animal
                {
                    IdAnimal = _animalB1,
                    IdRancho = _ranchB,
                    Arete = "BS-B1",
                    Raza = "Holstein",
                    Sexo = "Hembra",
                    FechaIngreso = new DateTime(2025, 3, 10, 0, 0, 0, DateTimeKind.Utc),
                    Procedencia = "Propio",
                    Estado = "Activo",
                    IdAutor = _userB
                });

            await db.SaveChangesAsync();
        }

        _mediaA1 = await UploadAnimalPhotoAsync(_userA, _ranchA, _animalA1, factory);
        _mediaB1 = await UploadAnimalPhotoAsync(_userB, _ranchB, _animalB1, factory);
    }

    private async Task<Guid> UploadAnimalPhotoAsync(
        Guid userId, Guid ranchId, Guid animalId, WebApplicationFactory<Program>? factory = null,
        string tipo = "BoviScaleVision")
    {
        using var client = Client(userId, factory);
        var mediaId = Guid.NewGuid();
        using var form = new MultipartFormDataContent();
        var file = new ByteArrayContent(ValidPngBytes);
        file.Headers.ContentType = new MediaTypeHeaderValue("image/png");
        form.Add(file, "archivo", "boviscale.png");
        form.Add(new StringContent(mediaId.ToString()), "idArchivo");
        form.Add(new StringContent(ranchId.ToString()), "idRancho");
        form.Add(new StringContent(animalId.ToString()), "idAnimal");
        form.Add(new StringContent(tipo), "tipo");

        using var res = await client.PostAsync("/api/media/archivos", form);
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        return mediaId;
    }

    private HttpClient Client(Guid? userId = null, WebApplicationFactory<Program>? factory = null)
    {
        var client = (factory ?? _factory).CreateClient();
        if (userId is { } id)
        {
            client.DefaultRequestHeaders.Authorization =
                new AuthenticationHeaderValue("Bearer", FarmBoviApiFactory.CreateToken(id));
        }
        return client;
    }

    private static Usuario NewUser(Guid id, string nombre, string correo, string estado)
    {
        var u = new Usuario { IdUsuario = id, Nombre = nombre, Correo = correo, Estado = estado };
        u.Contrasena = Hasher.HashPassword(u, "ClaveSegura123!");
        return u;
    }

    [Fact]
    public async Task CapacidadesDeCliente_ExponeLimitesSegunPerfilSinSecretos()
    {
        using var legacyClient = Client(_userA);
        using var legacyResponse = await legacyClient.GetAsync("/api/boviscale/capabilities");
        Assert.True(legacyResponse.StatusCode == HttpStatusCode.OK,
            $"{legacyResponse.StatusCode}: {await legacyResponse.Content.ReadAsStringAsync()}");
        var legacy = await legacyResponse.Content.ReadFromJsonAsync<BoviScaleClientCapabilitiesDto>();
        Assert.Equal(40_000, legacy!.RequestTimeoutMs);
        Assert.Null(legacy.MaxPhotoBytes);

        using var iaBaseFactory = new FarmBoviApiFactory();
        using var iaFactory = ConfigureFactory(iaBaseFactory, useBoviScaleIaContract: true);
        await SeedDomainAsync(iaFactory);
        using var iaClient = Client(_userA, iaFactory);
        using var iaResponse = await iaClient.GetAsync("/api/boviscale/capabilities");
        Assert.Equal(HttpStatusCode.OK, iaResponse.StatusCode);
        var ia = await iaResponse.Content.ReadFromJsonAsync<BoviScaleClientCapabilitiesDto>();
        Assert.Equal(75_000, ia!.RequestTimeoutMs);
        Assert.Equal(BoviScalePythonOptions.BoviScaleIaMaxPhotoBytes, ia.MaxPhotoBytes);
        var responseBody = await iaResponse.Content.ReadAsStringAsync();
        Assert.DoesNotContain(InternalPythonApiKey, responseBody, StringComparison.Ordinal);
        Assert.DoesNotContain(InternalPythonUrl, responseBody, StringComparison.OrdinalIgnoreCase);
    }

    private static HttpResponseMessage JsonResponse(HttpStatusCode status, object payload) =>
        new(status)
        {
            Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json")
        };

    [Fact]
    public async Task FotoDePerfil_NoInvocaAlProveedor()
    {
        _pythonHandler.Reset();
        var mediaId = await UploadAnimalPhotoAsync(_userA, _ranchA, _animalA1, tipo: "FotoPerfil");
        using var client = Client(_userA);
        using var response = await client.PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = Guid.NewGuid(), idAnimal = _animalA1, idRancho = _ranchA, idArchivo = mediaId
        });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Contains("captura BoviScale", await response.Content.ReadAsStringAsync());
        Assert.Equal(0, _pythonHandler.CallCount);
    }

    [Fact]
    public async Task RespuestaExitosa_EnviaJsonAcordadoAPython_RegistraPesajeYNoExponeSecretosNiFotosEnLogs()
    {
        _pythonHandler.Reset();
        _loggerProvider.Clear();

        var requestId = Guid.NewGuid();
        string? capturedBody = null;
        HttpRequestMessage? capturedReq = null;

        _pythonHandler.Handler = async (req, _) =>
        {
            capturedReq = req;
            capturedBody = await req.Content!.ReadAsStringAsync();
            var response = JsonResponse(HttpStatusCode.OK, new
            {
                request_id = requestId,
                animal_id = _animalA1,
                status = "completed",
                estimated_weight = 482.5,
                weight_unit = "kg",
                confidence = 0.8925,
                model_version = "boviscale-v1.2.0",
                processing_time_ms = 1140,
                notes = "Postura lateral correcta"
            });
            response.Headers.Add("X-BoviScale-Model-Version", "cabecera-ajena-al-contrato-legado");
            return response;
        };

        var clientA = Client(_userA);
        var res = await clientA.PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idRancho = _ranchA,
            idArchivo = _mediaA1,
            anguloCaptura = "Lateral 90°",
            distanciaEstimadaCm = 210,
            observaciones = "Captura en manga"
        });

        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        var rawResponse = await res.Content.ReadAsStringAsync();

        // Nunca exponer URL interna ni credenciales de Python al navegador
        Assert.DoesNotContain(InternalPythonUrl, rawResponse, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(InternalPythonApiKey, rawResponse, StringComparison.OrdinalIgnoreCase);

        var dto = JsonSerializer.Deserialize<EstimacionPesoBoviScaleResponseDto>(
            rawResponse,
            new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

        Assert.NotEqual(Guid.Empty, dto.IdPesaje);
        Assert.Equal(requestId, dto.IdSolicitud);
        Assert.Equal(_ranchA, dto.IdRancho);
        Assert.Equal(_animalA1, dto.IdAnimal);
        Assert.Equal(_mediaA1, dto.IdArchivoMultimedia);
        Assert.Equal(482.5m, dto.PesoEstimadoKg);
        Assert.Equal("kg", dto.UnidadPeso);
        Assert.Equal(0.8925m, dto.ConfianzaModelo);
        Assert.Equal("boviscale-v1.2.0", dto.VersionModelo);
        Assert.Equal("boviscale_ia", dto.OrigenPesaje);
        Assert.Equal("BoviScale IA (boviscale-v1.2.0)", dto.FuenteBascula);
        Assert.Equal("Carlos Ganadero", dto.Responsable);
        Assert.False(dto.DuplicadoIgnorado);
        Assert.Equal(1140, dto.TiempoProcesamientoMs);

        // Verificar solicitud HTTP enviada a Python (URL, headers y JSON exacto con Base64)
        Assert.NotNull(capturedReq);
        Assert.Equal($"{InternalPythonUrl}/api/v1/estimate-weight", capturedReq!.RequestUri!.ToString());
        Assert.Equal(InternalPythonApiKey, capturedReq.Headers.GetValues("X-Api-Key").Single());
        Assert.Equal(requestId.ToString(), capturedReq.Headers.GetValues("X-Idempotency-Key").Single());

        using var sentDoc = JsonDocument.Parse(capturedBody!);
        var root = sentDoc.RootElement;
        Assert.Equal(requestId.ToString(), root.GetProperty("request_id").GetString());
        Assert.Equal(_ranchA.ToString(), root.GetProperty("ranch_id").GetString());
        Assert.Equal(_animalA1.ToString(), root.GetProperty("animal_id").GetString());
        Assert.Equal(_mediaA1.ToString(), root.GetProperty("media_id").GetString());
        Assert.Equal("Brahman", root.GetProperty("animal_context").GetProperty("breed").GetString());
        Assert.Equal("base64", root.GetProperty("image").GetProperty("format").GetString());
        Assert.Equal("image/png", root.GetProperty("image").GetProperty("mime_type").GetString());
        Assert.Equal(Convert.ToBase64String(ValidPngBytes), root.GetProperty("image").GetProperty("data").GetString());

        // Verificar persistencia real en la tabla existente Pesaje + CambioServidor para Sync Pull
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
            var saved = await db.Pesajes.AsNoTracking().SingleAsync(p => p.IdSolicitud == requestId);
            Assert.Equal(dto.IdPesaje, saved.IdPesaje);
            Assert.Equal(_animalA1, saved.IdAnimal);
            Assert.Equal(_mediaA1, saved.IdArchivoMultimedia);
            Assert.Equal(482.5m, saved.PesoEstimadoKg);
            Assert.Equal("boviscale-v1.2.0", saved.VersionModelo);
            Assert.Null(saved.PesoRealKg);
            Assert.Null(saved.PesoOrigenNoConfirmadoKg);
            Assert.Equal("boviscale_ia", saved.OrigenPesaje);

            var syncChange = await db.CambiosServidor.AsNoTracking()
                .FirstOrDefaultAsync(c => c.Entidad == nameof(Pesaje) && c.IdRegistro == saved.IdPesaje);
            Assert.NotNull(syncChange);
            Assert.Equal(_ranchA, syncChange!.IdRancho);
        }

        // Consultar estimación registrada por GET
        var getRes = await clientA.GetAsync($"/api/boviscale/estimaciones/{requestId}");
        Assert.Equal(HttpStatusCode.OK, getRes.StatusCode);

        var pullResponse = await clientA.GetFromJsonAsync<JsonElement>(
            $"/api/sync/cambios?entidad=weighings&idRancho={_ranchA}");
        var pulled = pullResponse.GetProperty("cambios").EnumerateArray()
            .Single(c => c.GetProperty("remoteId").GetGuid() == dto.IdPesaje)
            .GetProperty("datos");
        Assert.Equal(JsonValueKind.Null, pulled.GetProperty("pesoRealKg").ValueKind);
        Assert.Equal(482.5m, pulled.GetProperty("pesoEstimadoKg").GetDecimal());
        Assert.False(pulled.TryGetProperty("peso", out _));

        // Verificar que los logs técnicos NO registran Base64 de la foto ni el secreto API Key
        var allLogs = string.Join("\n", _loggerProvider.Messages);
        Assert.Contains(requestId.ToString(), allLogs);
        Assert.DoesNotContain(Convert.ToBase64String(ValidPngBytes), allLogs);
        Assert.DoesNotContain(InternalPythonApiKey, allLogs);
    }

    [Theory]
    [InlineData("field-bandas-v1", "otra-version", "field-bandas-v1")]
    [InlineData(null, null, null)]
    public async Task BoviScaleIa_FotoPrivadaJsonRespuestaExpedientePullYReintentoTrasRespuestaPerdidaSonIdempotentes(
        string? headerVersion, string? bodyVersion, string? expectedVersion)
    {
        using var iaBaseFactory = new FarmBoviApiFactory();
        using var iaFactory = ConfigureFactory(iaBaseFactory, useBoviScaleIaContract: true);
        await SeedDomainAsync(iaFactory);
        _pythonHandler.Reset();

        var requestId = Guid.NewGuid();
        var providerCalls = 0;
        string? bodySentToProvider = null;
        HttpRequestMessage? providerRequest = null;
        _pythonHandler.Handler = async (request, ct) =>
        {
            providerCalls++;
            providerRequest = request;
            bodySentToProvider = await request.Content!.ReadAsStringAsync(ct);
            var payload = new Dictionary<string, object> { ["estimated_weight_kg"] = 476.3m };
            if (bodyVersion is not null)
                payload["model_version"] = bodyVersion;
            var response = JsonResponse(HttpStatusCode.OK, payload);
            if (headerVersion is not null)
                response.Headers.Add("X-BoviScale-Model-Version", headerVersion);
            return response;
        };

        using var client = Client(_userA, iaFactory);
        var requestBody = new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idRancho = _ranchA,
            idArchivo = _mediaA1
        };

        // El archivo existe solo en el almacenamiento privado; el backend lo valida y lo lee.
        using (var firstResponse = await client.PostAsJsonAsync("/api/boviscale/estimaciones", requestBody))
            Assert.Equal(HttpStatusCode.Created, firstResponse.StatusCode);

        Assert.NotNull(providerRequest);
        Assert.Equal("https://boviscale-ia-test.local/api/predict", providerRequest!.RequestUri!.ToString());
        Assert.Equal("Bearer", providerRequest.Headers.Authorization!.Scheme);
        Assert.Equal(InternalPythonApiKey, providerRequest.Headers.Authorization.Parameter);
        Assert.Equal(requestId.ToString(), providerRequest.Headers.GetValues("X-Idempotency-Key").Single());
        Assert.Equal("application/json", providerRequest.Content!.Headers.ContentType!.MediaType);

        using (var json = JsonDocument.Parse(bodySentToProvider!))
        {
            var root = json.RootElement;
            Assert.Single(root.EnumerateObject());
            Assert.Equal(JsonValueKind.Array, root.GetProperty("images").ValueKind);
            Assert.Single(root.GetProperty("images").EnumerateArray());
            Assert.Equal(Convert.ToBase64String(ValidPngBytes), root.GetProperty("images")[0].GetString());
        }

        // El consumidor descarta la primera respuesta como si se hubiera perdido y repite el mismo UUID.
        using var retryResponse = await client.PostAsJsonAsync("/api/boviscale/estimaciones", requestBody);
        Assert.Equal(HttpStatusCode.OK, retryResponse.StatusCode);
        var dto = (await retryResponse.Content.ReadFromJsonAsync<EstimacionPesoBoviScaleResponseDto>())!;
        Assert.True(dto.DuplicadoIgnorado);
        Assert.Equal(476.3m, dto.PesoEstimadoKg);
        Assert.Equal(expectedVersion, dto.VersionModelo);
        Assert.Equal(1, providerCalls);

        await using (var scope = iaFactory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
            var saved = await db.Pesajes.AsNoTracking().SingleAsync(p => p.IdSolicitud == requestId);
            Assert.Equal(dto.IdPesaje, saved.IdPesaje);
            Assert.Equal(476.3m, saved.PesoEstimadoKg);
            Assert.Equal(expectedVersion, saved.VersionModelo);
            Assert.Null(saved.PesoRealKg);
            Assert.Null(saved.PesoOrigenNoConfirmadoKg);
            Assert.Equal("boviscale_ia", saved.OrigenPesaje);
        }

        using var record = await client.GetAsync($"/api/boviscale/estimaciones/{requestId}");
        Assert.Equal(HttpStatusCode.OK, record.StatusCode);
        var pullResponse = await client.GetFromJsonAsync<JsonElement>(
            $"/api/sync/cambios?entidad=weighings&idRancho={_ranchA}");
        var pulled = pullResponse.GetProperty("cambios").EnumerateArray()
            .Single(change => change.GetProperty("remoteId").GetGuid() == dto.IdPesaje)
            .GetProperty("datos");
        Assert.Equal(476.3m, pulled.GetProperty("pesoEstimadoKg").GetDecimal());
        var pulledVersion = pulled.TryGetProperty("versionModelo", out var version) ? version.GetString() : null;
        Assert.Equal(expectedVersion, pulledVersion);
        Assert.Equal(JsonValueKind.Null, pulled.GetProperty("pesoRealKg").ValueKind);
        Assert.False(pulled.TryGetProperty("peso", out _));

        // Un 413 del proveedor se devuelve sin clasificarlo como caída reintentable.
        _pythonHandler.Reset();
        _pythonHandler.Handler = (_, _) => Task.FromResult(
            JsonResponse(HttpStatusCode.RequestEntityTooLarge, new { error = "payload too large" }));
        var oversizedRequestId = Guid.NewGuid();
        using var oversizedResponse = await client.PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = oversizedRequestId,
            idAnimal = _animalA1,
            idRancho = _ranchA,
            idArchivo = _mediaA1
        });
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, oversizedResponse.StatusCode);
        await using var verificationScope = iaFactory.Services.CreateAsyncScope();
        var verificationDb = verificationScope.ServiceProvider.GetRequiredService<FarmDbContext>();
        Assert.False(await verificationDb.Pesajes.AsNoTracking().AnyAsync(p => p.IdSolicitud == oversizedRequestId));
    }

    [Theory]
    [InlineData(HttpStatusCode.Unauthorized)]
    [InlineData(HttpStatusCode.Forbidden)]
    public async Task BoviScaleIa_ProveedorRechazaCredencial_DevuelveCodigoNoReintentableYSinPesaje(HttpStatusCode status)
    {
        using var iaBaseFactory = new FarmBoviApiFactory();
        using var iaFactory = ConfigureFactory(iaBaseFactory, useBoviScaleIaContract: true);
        await SeedDomainAsync(iaFactory);
        _pythonHandler.Reset();
        _pythonHandler.Handler = (_, _) => Task.FromResult(
            JsonResponse(status, new { error = "unauthorized" }));

        var requestId = Guid.NewGuid();
        using var client = Client(_userA, iaFactory);
        using var response = await client.PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idRancho = _ranchA,
            idArchivo = _mediaA1
        });

        Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("BOVISCALE_UPSTREAM_AUTH_FAILED", problem.GetProperty("errorCode").GetString());
        Assert.Equal("Falló la autenticación del proveedor BoviScale.", problem.GetProperty("title").GetString());
        await using var scope = iaFactory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        Assert.False(await db.Pesajes.AsNoTracking().AnyAsync(p => p.IdSolicitud == requestId));
    }

    [Theory]
    [InlineData("")]
    [InlineData("clave-corta")]
    public async Task BoviScaleIa_CredencialLocalInvalida_DevuelveCodigoConfiguracionSinEnviarFoto(string credential)
    {
        using var iaBaseFactory = new FarmBoviApiFactory();
        using var iaFactory = ConfigureFactory(iaBaseFactory, useBoviScaleIaContract: true);
        await SeedDomainAsync(iaFactory);
        iaFactory.Services.GetRequiredService<IOptions<BoviScalePythonOptions>>().Value.ApiKey = credential;
        var requestId = Guid.NewGuid();
        using var client = Client(_userA, iaFactory);
        using var response = await client.PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId, idAnimal = _animalA1, idArchivo = _mediaA1
        });

        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("BOVISCALE_PROVIDER_NOT_CONFIGURED", problem.GetProperty("errorCode").GetString());
        Assert.Equal(0, _pythonHandler.CallCount);
        await using var scope = iaFactory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        Assert.False(await db.Pesajes.AnyAsync(p => p.IdSolicitud == requestId));
    }

    [Fact]
    public async Task ErrorDeConexionConPython_Retorna503YNoRegistraPesaje()
    {
        _pythonHandler.Reset();
        var requestId = Guid.NewGuid();
        _pythonHandler.Handler = (_, _) => throw new HttpRequestException("Connection refused");

        var res = await Client(_userA).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        });

        Assert.Equal(HttpStatusCode.ServiceUnavailable, res.StatusCode);
        var body = await res.Content.ReadAsStringAsync();
        Assert.DoesNotContain(InternalPythonUrl, body, StringComparison.OrdinalIgnoreCase);
        using var problem = JsonDocument.Parse(body);
        Assert.False(problem.RootElement.TryGetProperty("errorCode", out _));

        await AssertNoPesajeRecordedAsync(requestId);
    }

    [Fact]
    public async Task TiempoDeEsperaAgotado_Retorna504YNoRegistraPesaje()
    {
        _pythonHandler.Reset();
        var requestId = Guid.NewGuid();
        _pythonHandler.Handler = async (_, ct) =>
        {
            await Task.Delay(TimeSpan.FromSeconds(10), ct);
            return JsonResponse(HttpStatusCode.OK, new { });
        };

        var res = await Client(_userA).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        });

        Assert.Equal(HttpStatusCode.GatewayTimeout, res.StatusCode);
        await AssertNoPesajeRecordedAsync(requestId);
    }

    [Fact]
    public async Task JsonInvalido_ORespuestaCorrupta_Retorna502YNoRegistraPesaje()
    {
        _pythonHandler.Reset();
        var requestId = Guid.NewGuid();
        _pythonHandler.Handler = (_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{json_malformado_sin_cierre", Encoding.UTF8, "application/json")
        });

        var res = await Client(_userA).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        });

        Assert.Equal(HttpStatusCode.BadGateway, res.StatusCode);
        await AssertNoPesajeRecordedAsync(requestId);
    }

    [Theory]
    [InlineData("text/plain", 30, HttpStatusCode.OK)]
    [InlineData("application/json", 65_537, HttpStatusCode.OK)]
    [InlineData("application/json", 65_537, HttpStatusCode.Unauthorized)]
    public async Task RespuestaNoAceptableNoRegistraPesajeNiMuestraContenidoDelProveedor(
        string mediaType, int bodyLength, HttpStatusCode providerStatus)
    {
        var requestId = Guid.NewGuid();
        var rawBody = InternalPythonApiKey.PadRight(bodyLength);
        _pythonHandler.Handler = (_, _) => Task.FromResult(new HttpResponseMessage(providerStatus)
        {
            Content = new StringContent(rawBody, Encoding.UTF8, mediaType)
        });

        using var client = Client(_userA);
        using var response = await client.PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId, idAnimal = _animalA1, idArchivo = _mediaA1
        });

        Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode);
        var detail = await response.Content.ReadAsStringAsync();
        Assert.DoesNotContain(InternalPythonApiKey, detail);
        if (providerStatus == HttpStatusCode.OK && bodyLength > 65_536)
            Assert.Contains("excedió el tamaño", detail);
        Assert.DoesNotContain(_loggerProvider.Messages, entry => entry.Contains(InternalPythonApiKey));
        await AssertNoPesajeRecordedAsync(requestId);
        using var photo = await client.GetAsync($"/api/media/archivos/{_mediaA1}/contenido");
        Assert.Equal(ValidPngBytes, await photo.Content.ReadAsByteArrayAsync());
    }

    [Theory]
    [InlineData("", "base64")]
    [InlineData(InternalPythonUrl, "url")]
    public async Task AdaptadorSinConfiguracionCompatibleNoEnviaFoto(string baseUrl, string imageFormat)
    {
        var options = _factory.Services.GetRequiredService<IOptions<BoviScalePythonOptions>>().Value;
        options.BaseUrl = baseUrl;
        options.ImageTransportFormat = imageFormat;
        var requestId = Guid.NewGuid();
        using var client = Client(_userA);
        using var response = await client.PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId, idAnimal = _animalA1, idArchivo = _mediaA1
        });

        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
        Assert.Contains("no está configurado", await response.Content.ReadAsStringAsync());
        Assert.Equal(0, _pythonHandler.CallCount);
        await AssertNoPesajeRecordedAsync(requestId);
    }

    [Fact]
    public async Task CancelarUnaEsperaNoLiberaElBloqueoDeOtraSolicitud()
    {
        var coordinator = new BoviScaleIdempotencyCoordinator();
        var requestId = Guid.NewGuid();
        using var first = await coordinator.AcquireAsync(requestId, CancellationToken.None);
        using var cancellation = new CancellationTokenSource();
        var cancelled = coordinator.AcquireAsync(requestId, cancellation.Token);
        var remaining = coordinator.AcquireAsync(requestId, CancellationToken.None);

        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => cancelled);
        Assert.False(remaining.IsCompleted);
        first.Dispose();
        using var second = await remaining.WaitAsync(TimeSpan.FromSeconds(5));
        var last = coordinator.AcquireAsync(requestId, CancellationToken.None);
        Assert.False(last.IsCompleted);
        second.Dispose();
        using var third = await last.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [MySqlIntegrationFact]
    public async Task EstimacionRelacionalRespetaLaBajaDeFotoYConservaLaSeparacionDePesos()
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("fb_boviscale");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.Database.MigrateAsync();
            using var baseFactory = new FarmBoviApiFactory(connection);
            using var factory = ConfigureFactory(baseFactory);
            await SeedDomainAsync(factory);
            using var client = Client(_userA, factory);

            var requestId = Guid.NewGuid();
            _pythonHandler.Handler = (_, _) => Task.FromResult(JsonResponse(HttpStatusCode.OK, new
            {
                request_id = requestId, animal_id = _animalA1,
                status = "completed", estimated_weight = 512.4m, weight_unit = "kg"
            }));
            using var success = await client.PostAsJsonAsync("/api/boviscale/estimaciones", new
            {
                idSolicitud = requestId, idAnimal = _animalA1, idArchivo = _mediaA1
            });
            Assert.Equal(HttpStatusCode.Created, success.StatusCode);
            var saved = await db.Pesajes.AsNoTracking().SingleAsync(row => row.IdSolicitud == requestId);
            Assert.Equal(512.4m, saved.PesoEstimadoKg);
            Assert.Null(saved.PesoRealKg);
            Assert.Equal(_mediaA1, saved.IdArchivoMultimedia);

            var pendingRequest = Guid.NewGuid();
            var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _pythonHandler.Handler = async (_, ct) =>
            {
                started.TrySetResult();
                await finish.Task.WaitAsync(ct);
                return JsonResponse(HttpStatusCode.OK, new
                {
                    request_id = pendingRequest, animal_id = _animalA1,
                    status = "completed", estimated_weight = 515.2m, weight_unit = "kg"
                });
            };
            var inference = client.PostAsJsonAsync("/api/boviscale/estimaciones", new
            {
                idSolicitud = pendingRequest, idAnimal = _animalA1, idArchivo = _mediaA1
            });
            try
            {
                await started.Task.WaitAsync(TimeSpan.FromSeconds(10));
                using var removed = await client.DeleteAsync($"/api/media/archivos/{_mediaA1}");
                Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
            }
            finally
            {
                finish.TrySetResult();
            }
            using var rejected = await inference;
            Assert.Equal(HttpStatusCode.Forbidden, rejected.StatusCode);
            Assert.False(await db.Pesajes.AsNoTracking().AnyAsync(row => row.IdSolicitud == pendingRequest));
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    [Theory]
    [InlineData(-45.5, "kg")]
    [InlineData(0, "kg")]
    [InlineData(5.0, "kg")]      // < MinValidWeightKg (15)
    [InlineData(3500.0, "kg")]   // > MaxValidWeightKg (2000)
    [InlineData(450.0, "lb")]    // unidad distinta a "kg"
    [InlineData(450.0, "")]      // unidad faltante
    public async Task PesoInvalidoOFueraDeLimitesOUnidadIncorrecta_Retorna502YNoRegistraPesaje(
        double rawWeight,
        string unit)
    {
        _pythonHandler.Reset();
        var requestId = Guid.NewGuid();
        _pythonHandler.Handler = (_, _) => Task.FromResult(JsonResponse(HttpStatusCode.OK, new
        {
            request_id = requestId,
            animal_id = _animalA1,
            status = "completed",
            estimated_weight = rawWeight,
            weight_unit = unit,
            confidence = 0.85,
            model_version = "boviscale-v1.0.0"
        }));

        var res = await Client(_userA).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        });

        Assert.Equal(HttpStatusCode.BadGateway, res.StatusCode);
        await AssertNoPesajeRecordedAsync(requestId);
    }

    [Fact]
    public async Task ErrorDelModelo422YRateLimit429_NoConviertenErroresEnPesajes()
    {
        _pythonHandler.Reset();

        // 422 del modelo (imagen rechazada)
        var req422 = Guid.NewGuid();
        _pythonHandler.Handler = (_, _) => Task.FromResult(JsonResponse(HttpStatusCode.UnprocessableEntity, new
        {
            request_id = req422,
            status = "rejected_image",
            error = new { code = "ANIMAL_NOT_DETECTED", message = "No se detectó un bovino.", retryable = false }
        }));

        var res422 = await Client(_userA).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = req422,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        });
        Assert.Equal(HttpStatusCode.UnprocessableEntity, res422.StatusCode);
        await AssertNoPesajeRecordedAsync(req422);

        // 429 con Retry-After propagado
        var req429 = Guid.NewGuid();
        _pythonHandler.Handler = (_, _) =>
        {
            var resp = JsonResponse(HttpStatusCode.TooManyRequests, new { code = "RATE_LIMITED" });
            resp.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(45));
            return Task.FromResult(resp);
        };

        var res429 = await Client(_userA).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = req429,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        });
        Assert.Equal(HttpStatusCode.TooManyRequests, res429.StatusCode);
        Assert.Equal("45", res429.Headers.RetryAfter?.Delta?.TotalSeconds.ToString("0"));
        await AssertNoPesajeRecordedAsync(req429);
    }

    [Fact]
    public async Task AnimalInexistente_Retorna404SinInvocarAPython()
    {
        _pythonHandler.Reset();
        var requestId = Guid.NewGuid();

        var res = await Client(_userA).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = Guid.NewGuid(),
            idArchivo = _mediaA1
        });

        Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
        Assert.Equal(0, _pythonHandler.CallCount);
        await AssertNoPesajeRecordedAsync(requestId);
    }

    [Fact]
    public async Task UsuarioSinAutorizacionYAnimalDeOtroRancho_BloqueaSinInvocarAPython()
    {
        _pythonHandler.Reset();
        var requestId = Guid.NewGuid();

        // 1. Anónimo -> 401
        var anonRes = await Client().PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        });
        Assert.Equal(HttpStatusCode.Unauthorized, anonRes.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await Client().GetAsync($"/api/boviscale/estimaciones/{requestId}")).StatusCode);

        // 2. Usuario inactivo -> 401 antes de consultar el animal o llamar a Python
        var inactiveRes = await Client(_userInactive).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        });
        Assert.Equal(HttpStatusCode.Unauthorized, inactiveRes.StatusCode);
        using var inactiveProblem = JsonDocument.Parse(await inactiveRes.Content.ReadAsStringAsync());
        Assert.Equal("AUTH_ACCOUNT_INACTIVE", inactiveProblem.RootElement.GetProperty("errorCode").GetString());

        // 3. Usuario de Rancho B intentando estimar animal de Rancho A -> 404
        var crossRanchRes = await Client(_userB).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        });
        Assert.Equal(HttpStatusCode.NotFound, crossRanchRes.StatusCode);

        // 4. Usuario de Rancho B intentando usar foto de Rancho B para animal de Rancho A -> 404
        var crossPhotoRes = await Client(_userB).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = _mediaB1
        });
        Assert.Equal(HttpStatusCode.NotFound, crossPhotoRes.StatusCode);

        Assert.Equal(0, _pythonHandler.CallCount);
        await AssertNoPesajeRecordedAsync(requestId);
    }

    [Fact]
    public async Task SolicitudDuplicada_SecuencialYConcurrente_EvitaInvocarDosVecesYEvitaPesajesDuplicados()
    {
        _pythonHandler.Reset();
        var requestId = Guid.NewGuid();

        _pythonHandler.Handler = async (_, ct) =>
        {
            await Task.Delay(120, ct);
            return JsonResponse(HttpStatusCode.OK, new
            {
                request_id = requestId,
                animal_id = _animalA1,
                status = "completed",
                estimated_weight = 510.25,
                weight_unit = "kg",
                confidence = 0.91,
                model_version = "boviscale-v1.3.0"
            });
        };

        var payload = new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        };

        // 1. Dos solicitudes concurrentes con el mismo IdSolicitud
        var client1 = Client(_userA);
        var client2 = Client(_userA);
        var responses = await Task.WhenAll(
            client1.PostAsJsonAsync("/api/boviscale/estimaciones", payload),
            client2.PostAsJsonAsync("/api/boviscale/estimaciones", payload));

        var statusCodes = responses.Select(r => r.StatusCode).OrderBy(s => (int)s).ToList();
        Assert.Equal([HttpStatusCode.OK, HttpStatusCode.Created], statusCodes);
        Assert.Equal(1, _pythonHandler.CallCount);

        var dto1 = (await responses[0].Content.ReadFromJsonAsync<EstimacionPesoBoviScaleResponseDto>())!;
        var dto2 = (await responses[1].Content.ReadFromJsonAsync<EstimacionPesoBoviScaleResponseDto>())!;
        Assert.Equal(dto1.IdPesaje, dto2.IdPesaje);
        Assert.True(dto1.DuplicadoIgnorado ^ dto2.DuplicadoIgnorado);

        // 2. Tercer reintento secuencial -> 200 OK con DuplicadoIgnorado=true y sin llamar a Python
        var retryRes = await Client(_userA).PostAsJsonAsync("/api/boviscale/estimaciones", payload);
        Assert.Equal(HttpStatusCode.OK, retryRes.StatusCode);
        var dto3 = (await retryRes.Content.ReadFromJsonAsync<EstimacionPesoBoviScaleResponseDto>())!;
        Assert.Equal(dto1.IdPesaje, dto3.IdPesaje);
        Assert.True(dto3.DuplicadoIgnorado);
        Assert.Equal(1, _pythonHandler.CallCount);

        // 3. Reutilizar el mismo IdSolicitud con otro animal -> 409 Conflict
        var conflictRes = await Client(_userA).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA2,
            idArchivo = _mediaA1
        });
        Assert.Equal(HttpStatusCode.Conflict, conflictRes.StatusCode);
        Assert.Equal(1, _pythonHandler.CallCount);

        // 4. Colisión de solicitud: conflicto genérico. Lectura fuera de alcance: 404
        Assert.Equal(HttpStatusCode.Conflict, (await Client(_userB).PostAsJsonAsync("/api/boviscale/estimaciones", payload)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await Client(_userB).GetAsync($"/api/boviscale/estimaciones/{requestId}")).StatusCode);

        // Confirmar exactamente 1 registro en Pesaje
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        var count = await db.Pesajes.AsNoTracking().CountAsync(p => p.IdSolicitud == requestId);
        Assert.Equal(1, count);
    }

    [Fact]
    public async Task FotografiaInvalidaODemasiadoGrandeOEliminada_RechazaAntesDeInvocarAPython()
    {
        _pythonHandler.Reset();
        var clientA = Client(_userA);

        // 1. Escenario 2: Fotografía inválida (archivo ejecutable disfrazado de PNG) -> 400 BadRequest
        var fakeExe = new byte[] { (byte)'M', (byte)'Z', 0x90, 0x00, 0x03, 0x00, 0x00, 0x00 };
        using (var form = new MultipartFormDataContent())
        {
            var file = new ByteArrayContent(fakeExe);
            file.Headers.ContentType = new MediaTypeHeaderValue("image/png");
            form.Add(file, "archivo", "invalida.png");
            form.Add(new StringContent(_ranchA.ToString()), "idRancho");
            form.Add(new StringContent(_animalA1.ToString()), "idAnimal");
            form.Add(new StringContent("BoviScaleVision"), "tipo");
            Assert.Equal(HttpStatusCode.BadRequest, (await clientA.PostAsync("/api/media/archivos", form)).StatusCode);
        }

        // 2. Escenario 3: Fotografía demasiado grande (> 10 MB) -> 413 PayloadTooLarge
        var oversized = new byte[10 * 1024 * 1024 + 256];
        Array.Copy(ValidPngBytes, oversized, ValidPngBytes.Length);
        using (var form = new MultipartFormDataContent())
        {
            var file = new ByteArrayContent(oversized);
            file.Headers.ContentType = new MediaTypeHeaderValue("image/png");
            form.Add(file, "archivo", "enorme.png");
            form.Add(new StringContent(_ranchA.ToString()), "idRancho");
            form.Add(new StringContent(_animalA1.ToString()), "idAnimal");
            form.Add(new StringContent("BoviScaleVision"), "tipo");
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await clientA.PostAsync("/api/media/archivos", form)).StatusCode);
        }

        // 3. Fotografía eliminada referenciada en BoviScale -> 400 BadRequest sin invocar a Python
        var deletedPhotoId = await UploadAnimalPhotoAsync(_userA, _ranchA, _animalA1);
        Assert.Equal(HttpStatusCode.NoContent, (await clientA.DeleteAsync($"/api/media/archivos/{deletedPhotoId}")).StatusCode);

        var reqId = Guid.NewGuid();
        var estRes = await clientA.PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = reqId,
            idAnimal = _animalA1,
            idArchivo = deletedPhotoId
        });
        Assert.Equal(HttpStatusCode.BadRequest, estRes.StatusCode);
        Assert.Equal(0, _pythonHandler.CallCount);
        await AssertNoPesajeRecordedAsync(reqId);
    }

    [Theory]
    [InlineData("{\"request_id\": \"00000000-0000-0000-0000-000000000000\", \"status\": \"completed\"}")]
    [InlineData("{\"status\": \"completed\", \"weight_unit\": \"kg\"}")]
    [InlineData("{\"estimated_weight\": 450.0, \"weight_unit\": \"kg\"}")]
    [InlineData("{}")]
    public async Task RespuestaJsonIncompleta_Retorna502YNoRegistraPesaje(string incompleteJson)
    {
        _pythonHandler.Reset();
        var requestId = Guid.NewGuid();
        _pythonHandler.Handler = (_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(incompleteJson, Encoding.UTF8, "application/json")
        });

        var res = await Client(_userA).PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = _mediaA1
        });

        Assert.Equal(HttpStatusCode.BadGateway, res.StatusCode);
        await AssertNoPesajeRecordedAsync(requestId);
    }

    [Fact]
    public async Task ReintentoDeSolicitudTrasFalloEnPython_RegistraPesajeEnSegundoIntentoConMismoIdSolicitud()
    {
        _pythonHandler.Reset();
        var requestId = Guid.NewGuid();
        var attempt = 0;

        _pythonHandler.Handler = (_, _) =>
        {
            attempt++;
            if (attempt == 1)
            {
                return Task.FromResult(JsonResponse(HttpStatusCode.ServiceUnavailable, new
                {
                    code = "INFERENCE_OVERLOAD",
                    message = "Worker Python saturado"
                }));
            }

            return Task.FromResult(JsonResponse(HttpStatusCode.OK, new
            {
                request_id = requestId,
                animal_id = _animalA1,
                status = "completed",
                estimated_weight = 490.75,
                weight_unit = "kg",
                confidence = 0.88,
                model_version = "boviscale-v1.3.0"
            }));
        };

        var payload = new { idSolicitud = requestId, idAnimal = _animalA1, idArchivo = _mediaA1 };
        var clientA = Client(_userA);

        // Intento 1: fallo 503 -> no persiste pesaje
        var res1 = await clientA.PostAsJsonAsync("/api/boviscale/estimaciones", payload);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, res1.StatusCode);
        var transientFailure = await res1.Content.ReadFromJsonAsync<JsonElement>();
        Assert.False(transientFailure.TryGetProperty("errorCode", out _));
        await AssertNoPesajeRecordedAsync(requestId);

        // Intento 2: reintento con el mismo IdSolicitud -> 201 Created y 1 pesaje registrado
        var res2 = await clientA.PostAsJsonAsync("/api/boviscale/estimaciones", payload);
        Assert.Equal(HttpStatusCode.Created, res2.StatusCode);
        var dto = (await res2.Content.ReadFromJsonAsync<EstimacionPesoBoviScaleResponseDto>())!;
        Assert.Equal(490.75m, dto.PesoEstimadoKg);
        Assert.False(dto.DuplicadoIgnorado);
        Assert.Equal(2, _pythonHandler.CallCount);

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        Assert.Equal(1, await db.Pesajes.AsNoTracking().CountAsync(p => p.IdSolicitud == requestId));
    }

    [Fact]
    public async Task ErrorDePersistenciaEnMySql_Retorna500SeguroSinFiltrarCredencialesYNoDejaPesajePersistido()
    {
        var failingInterceptor = new FailingPesajeSaveInterceptor();
        var pythonStub = new StubPythonHttpHandler();
        var dbName = "boviscale-db-fail-" + Guid.NewGuid().ToString("N");

        using var dbFailFactory = _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("BoviScale:BaseUrl", InternalPythonUrl);
            builder.UseSetting("BoviScale:AnalyzeEndpoint", "/api/v1/estimate-weight");
            builder.UseSetting("BoviScale:ApiKey", InternalPythonApiKey);
            builder.UseSetting("BoviScale:TimeoutSeconds", "5");

            builder.ConfigureTestServices(services =>
            {
                var dbDescriptors = services.Where(d =>
                    d.ServiceType == typeof(DbContextOptions<FarmDbContext>) ||
                    d.ServiceType == typeof(DbContextOptions) ||
                    d.ServiceType == typeof(FarmDbContext)).ToList();
                foreach (var d in dbDescriptors) services.Remove(d);

                services.AddDbContext<FarmDbContext>(options => options
                    .UseInMemoryDatabase(dbName)
                    .AddInterceptors(failingInterceptor)
                    .ConfigureWarnings(w => w.Ignore(InMemoryEventId.TransactionIgnoredWarning)));

                services.AddHttpClient<IBoviScalePythonClient, BoviScalePythonClient>(client =>
                {
                    client.Timeout = Timeout.InfiniteTimeSpan;
                }).ConfigurePrimaryHttpMessageHandler(() => pythonStub);
            });
        });

        // Sembrar usuario, rancho y animal (interceptor solo falla al guardar Pesaje)
        await using (var scope = dbFailFactory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
            db.Usuarios.Add(NewUser(_userA, "Ganadero Fail", "fail@farmbovi.test", "Activo"));
            db.Ranchos.Add(new Rancho { IdRancho = _ranchA, Nombre = "Rancho Fail", UbicacionGeneral = "Norte", Estado = "Activo", IdAutor = _userA });
            db.UsuarioRanchos.Add(new UsuarioRancho { IdUsuario = _userA, IdRancho = _ranchA, Rol = "Administrador", Estado = "Activo" });
            db.Animales.Add(new Animal
            {
                IdAnimal = _animalA1,
                IdRancho = _ranchA,
                Arete = "FAIL-01",
                Raza = "Holstein",
                Sexo = "Hembra",
                FechaIngreso = DateTime.UtcNow.Date,
                Procedencia = "Propio",
                Estado = "Activo",
                IdAutor = _userA
            });
            await db.SaveChangesAsync();
        }

        var client = dbFailFactory.CreateClient();
        client.DefaultRequestHeaders.Authorization =
            new AuthenticationHeaderValue("Bearer", FarmBoviApiFactory.CreateToken(_userA));

        // Subir fotografía válida
        var photoId = Guid.NewGuid();
        using (var form = new MultipartFormDataContent())
        {
            var file = new ByteArrayContent(ValidPngBytes);
            file.Headers.ContentType = new MediaTypeHeaderValue("image/png");
            form.Add(file, "archivo", "dbfail.png");
            form.Add(new StringContent(photoId.ToString()), "idArchivo");
            form.Add(new StringContent(_ranchA.ToString()), "idRancho");
            form.Add(new StringContent(_animalA1.ToString()), "idAnimal");
            form.Add(new StringContent("BoviScaleVision"), "tipo");
            Assert.Equal(HttpStatusCode.Created, (await client.PostAsync("/api/media/archivos", form)).StatusCode);
        }

        // Python responde OK, pero MySQL falla al guardar el Pesaje
        var requestId = Guid.NewGuid();
        pythonStub.Handler = (_, _) => Task.FromResult(JsonResponse(HttpStatusCode.OK, new
        {
            request_id = requestId,
            animal_id = _animalA1,
            status = "completed",
            estimated_weight = 470.0,
            weight_unit = "kg",
            confidence = 0.9,
            model_version = "boviscale-v1.0.0"
        }));

        failingInterceptor.FailNextPesajeSave = true;

        var res = await client.PostAsJsonAsync("/api/boviscale/estimaciones", new
        {
            idSolicitud = requestId,
            idAnimal = _animalA1,
            idArchivo = photoId
        });

        Assert.Equal(HttpStatusCode.InternalServerError, res.StatusCode);
        var body = await res.Content.ReadAsStringAsync();
        Assert.DoesNotContain("Password=", body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(InternalPythonApiKey, body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(InternalPythonUrl, body, StringComparison.OrdinalIgnoreCase);

        await using (var scope = dbFailFactory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
            Assert.False(await db.Pesajes.AsNoTracking().AnyAsync(p => p.IdSolicitud == requestId));
        }
    }

    private sealed class FailingPesajeSaveInterceptor : SaveChangesInterceptor
    {
        public bool FailNextPesajeSave { get; set; }

        public override ValueTask<InterceptionResult<int>> SavingChangesAsync(
            DbContextEventData eventData,
            InterceptionResult<int> result,
            CancellationToken cancellationToken = default)
        {
            if (FailNextPesajeSave &&
                eventData.Context is not null &&
                eventData.Context.ChangeTracker.Entries<Pesaje>().Any(e => e.State == EntityState.Added))
            {
                FailNextPesajeSave = false;
                throw new DbUpdateException(
                    "Simulated MySQL error (Server=localhost;Password=159753;): Lost connection to MySQL server during query");
            }

            return base.SavingChangesAsync(eventData, result, cancellationToken);
        }
    }

    private async Task AssertNoPesajeRecordedAsync(Guid requestId)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        Assert.False(await db.Pesajes.AsNoTracking().AnyAsync(p => p.IdSolicitud == requestId));
    }

    private sealed class StubPythonHttpHandler : HttpMessageHandler
    {
        private int _callCount;
        public int CallCount => Volatile.Read(ref _callCount);
        public Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>>? Handler { get; set; }

        public void Reset()
        {
            Interlocked.Exchange(ref _callCount, 0);
            Handler = null;
        }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Interlocked.Increment(ref _callCount);
            if (Handler is null)
                throw new InvalidOperationException("StubPythonHttpHandler no configurado para la prueba.");
            return Handler(request, cancellationToken);
        }
    }

    private sealed class CapturingLoggerProvider : ILoggerProvider
    {
        public ConcurrentQueue<string> Messages { get; } = new();

        public void Clear()
        {
            while (Messages.TryDequeue(out _)) { }
        }

        public ILogger CreateLogger(string categoryName) => new CapturingLogger(Messages);
        public void Dispose() { }

        private sealed class CapturingLogger(ConcurrentQueue<string> messages) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel logLevel) => true;

            public void Log<TState>(
                LogLevel logLevel,
                EventId eventId,
                TState state,
                Exception? exception,
                Func<TState, Exception?, string> formatter)
            {
                messages.Enqueue(formatter(state, exception));
            }
        }
    }
}
