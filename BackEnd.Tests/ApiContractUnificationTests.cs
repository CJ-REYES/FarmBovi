using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using Microsoft.AspNetCore.Identity;
using Xunit;

namespace FarmBovi.Tests;

/// <summary>
/// Pruebas de contrato unificado v1 entre Backend ASP.NET Core y Frontend PWA:
/// - Esquema OpenAPI (/swagger/v1/swagger.json) sin rutas duplicadas ni alias obsoletos.
/// - Encabezado X-Api-Contract-Version, serialización camelCase y fechas UTC.
/// - Estandarización RFC 7807 (application/problem+json) en errores de todos los módulos.
/// - Paginación unificada por cursor opaco (cursorOpaco) en Pull (/api/sync/cambios) y Auditoría (/api/sync/auditoria).
/// - Aislamiento estricto por rancho y contratos CRUD + Sync en los módulos principales.
/// </summary>
public sealed class ApiContractUnificationTests : IAsyncLifetime
{
    private readonly FarmBoviApiFactory _factory = new();
    private readonly Guid _adminA = Guid.NewGuid();
    private readonly Guid _adminB = Guid.NewGuid();
    private readonly Guid _ranchA = Guid.NewGuid();
    private readonly Guid _ranchB = Guid.NewGuid();
    private readonly Guid _loteA = Guid.NewGuid();
    private readonly Guid _animalA = Guid.NewGuid();

    public async Task InitializeAsync()
    {
        var hasher = new PasswordHasher<Usuario>();
        await _factory.SeedAsync(async db =>
        {
            var userA = new Usuario
            {
                IdUsuario = _adminA,
                Nombre = "Admin Contrato A",
                Correo = "contract-a@farmbovi.test",
                Estado = "Activo"
            };
            userA.Contrasena = hasher.HashPassword(userA, "ClaveSegura123!");

            var userB = new Usuario
            {
                IdUsuario = _adminB,
                Nombre = "Admin Contrato B",
                Correo = "contract-b@farmbovi.test",
                Estado = "Activo"
            };
            userB.Contrasena = hasher.HashPassword(userB, "ClaveSegura123!");

            db.Usuarios.AddRange(userA, userB);
            db.Ranchos.AddRange(
                new Rancho { IdRancho = _ranchA, Nombre = "Rancho Contrato A", Estado = "Activo", IdAutor = _adminA },
                new Rancho { IdRancho = _ranchB, Nombre = "Rancho Contrato B", Estado = "Activo", IdAutor = _adminB });
            db.UsuarioRanchos.AddRange(
                new UsuarioRancho { IdUsuarioRancho = Guid.NewGuid(), IdUsuario = _adminA, IdRancho = _ranchA, Rol = "Administrador", Estado = "Activo" },
                new UsuarioRancho { IdUsuarioRancho = Guid.NewGuid(), IdUsuario = _adminB, IdRancho = _ranchB, Rol = "Administrador", Estado = "Activo" });
            db.Lotes.Add(new Lote
            {
                IdLote = _loteA,
                IdRancho = _ranchA,
                Nombre = "Potrero Contrato 1",
                Ubicacion = "Norte",
                Estado = "Activo",
                IdAutor = _adminA
            });
            db.Animales.Add(new Animal
            {
                IdAnimal = _animalA,
                IdRancho = _ranchA,
                IdLote = _loteA,
                Arete = "CTR-001",
                Raza = "Angus",
                Sexo = "Hembra",
                Procedencia = "PROPIO",
                Estado = "Activo",
                FechaIngreso = new DateTime(2026, 1, 15, 0, 0, 0, DateTimeKind.Utc),
                IdAutor = _adminA
            });

            await db.SaveChangesAsync();
            db.CambiosServidor.RemoveRange(db.CambiosServidor);
            await db.SaveChangesAsync();
        });
    }

    public Task DisposeAsync()
    {
        _factory.Dispose();
        return Task.CompletedTask;
    }

    private HttpClient Client(Guid? userId = null)
    {
        var client = _factory.CreateClient();
        if (userId is { } id)
        {
            client.DefaultRequestHeaders.Authorization =
                new AuthenticationHeaderValue("Bearer", FarmBoviApiFactory.CreateToken(id));
        }
        return client;
    }

    private static async Task<JsonDocument> AssertProblemDetailsAsync(
        HttpResponseMessage response,
        HttpStatusCode expectedStatus,
        bool expectValidationErrors = false)
    {
        Assert.Equal(expectedStatus, response.StatusCode);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        Assert.True(response.Headers.TryGetValues("X-Api-Contract-Version", out var versions));
        Assert.Equal("1.0", Assert.Single(versions));

        var raw = await response.Content.ReadAsStringAsync();
        var doc = JsonDocument.Parse(raw);
        var root = doc.RootElement;

        Assert.Equal((int)expectedStatus, root.GetProperty("status").GetInt32());
        Assert.True(root.TryGetProperty("title", out var title) && !string.IsNullOrWhiteSpace(title.GetString()));
        Assert.False(root.TryGetProperty("mensaje", out _), $"No debe exponer campo ad-hoc 'mensaje': {raw}");

        if (expectValidationErrors)
        {
            Assert.True(root.TryGetProperty("errors", out var errors) && errors.ValueKind == JsonValueKind.Object);
        }

        return doc;
    }

    [Fact]
    public async Task SwaggerOpenApi_ExponeContratoOficialUnificadoSinRutasDuplicadasNiAliasObsoletos()
    {
        using var client = Client();
        var response = await client.GetAsync("/swagger/v1/swagger.json");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);

        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        var root = doc.RootElement;

        Assert.Equal("v1", root.GetProperty("info").GetProperty("version").GetString());

        var paths = root.GetProperty("paths");

        // 1. Verificar rutas oficiales de todos los módulos principales
        var expectedPaths = new[]
        {
            "/api/auth/login",
            "/api/auth/register",
            "/api/auth/session",
            "/api/auth/refresh",
            "/api/auth/revalidate",
            "/api/auth/sessions",
            "/api/auth/sessions/{idSesion}/revoke",
            "/api/auth/sessions/revoke-all",
            "/api/auth/devices/register",
            "/api/auth/devices/{idDispositivoUsuario}/revoke",
            "/api/auth/security-events",
            "/api/auth/logout",
            "/api/usuarios",
            "/api/usuarios/me",
            "/api/usuarios/me/contrasena",
            "/api/usuarios/me/configuracion",
            "/api/usuarios/me/foto",
            "/api/ranchos",
            "/api/usuario-ranchos",
            "/api/animales",
            "/api/lotes",
            "/api/movimientos-animales",
            "/api/alimentacion",
            "/api/eventos-sanitarios",
            "/api/tratamientos",
            "/api/recordatorios",
            "/api/eventos-reproductivos",
            "/api/genealogia",
            "/api/media/archivos",
            "/api/boviscale/estimaciones",
            "/api/sync/operaciones",
            "/api/sync/operaciones/{idOperacion}",
            "/api/sync/cambios",
            "/api/sync/auditoria"
        };

        foreach (var path in expectedPaths)
        {
            Assert.True(paths.TryGetProperty(path, out _), $"Falta la ruta oficial '{path}' en Swagger.");
        }

        // 2. Verificar eliminación de ruta duplicada DELETE /api/auth/sessions/{idSesion}
        Assert.False(
            paths.TryGetProperty("/api/auth/sessions/{idSesion}", out _),
            "La ruta duplicada DELETE /api/auth/sessions/{idSesion} debe estar eliminada.");

        // 3. Verificar parámetros oficiales de GET /api/sync/cambios (sin alias ranchId ni cursor)
        var pullParams = paths.GetProperty("/api/sync/cambios")
            .GetProperty("get")
            .GetProperty("parameters")
            .EnumerateArray()
            .Select(p => p.GetProperty("name").GetString())
            .ToHashSet(StringComparer.Ordinal);

        Assert.Contains("entidad", pullParams);
        Assert.Contains("idRancho", pullParams);
        Assert.Contains("cursorOpaco", pullParams);
        Assert.Contains("limite", pullParams);
        Assert.DoesNotContain("ranchId", pullParams);
        Assert.DoesNotContain("cursor", pullParams);

        // 4. Verificar parámetros oficiales de GET /api/sync/auditoria (paginación unificada por cursorOpaco)
        var auditParams = paths.GetProperty("/api/sync/auditoria")
            .GetProperty("get")
            .GetProperty("parameters")
            .EnumerateArray()
            .Select(p => p.GetProperty("name").GetString())
            .ToHashSet(StringComparer.Ordinal);

        Assert.Contains("idRancho", auditParams);
        Assert.Contains("entidad", auditParams);
        Assert.Contains("cursorOpaco", auditParams);
        Assert.Contains("limite", auditParams);

        // 5. Verificar esquemas DTO canónicos sin propiedades alias obsoletas
        var schemas = root.GetProperty("components").GetProperty("schemas");

        var opReqProps = schemas.GetProperty(nameof(OperacionSyncRequest)).GetProperty("properties");
        Assert.True(opReqProps.TryGetProperty("idOperacion", out _));
        Assert.True(opReqProps.TryGetProperty("idRancho", out _));
        Assert.True(opReqProps.TryGetProperty("idDispositivo", out _));
        Assert.True(opReqProps.TryGetProperty("entidad", out _));
        Assert.True(opReqProps.TryGetProperty("operacion", out _));
        Assert.True(opReqProps.TryGetProperty("payload", out _));
        Assert.False(opReqProps.TryGetProperty("accion", out _), "Alias obsoleto 'accion' no debe existir.");
        Assert.False(opReqProps.TryGetProperty("datos", out _), "Alias obsoleto 'datos' no debe existir.");
        Assert.False(opReqProps.TryGetProperty("idUsuario", out _), "Alias obsoleto 'idUsuario' no debe existir.");

        var opResProps = schemas.GetProperty(nameof(OperacionSyncResponse)).GetProperty("properties");
        Assert.True(opResProps.TryGetProperty("version", out _));
        Assert.True(opResProps.TryGetProperty("ocurrioEn", out _));
        Assert.True(opResProps.TryGetProperty("datos", out _));
        Assert.False(opResProps.TryGetProperty("versionResultante", out _));
        Assert.False(opResProps.TryGetProperty("aplicadoEn", out _));
        Assert.False(opResProps.TryGetProperty("estadoServidor", out _));

        var conflictProps = schemas.GetProperty(nameof(ConflictoSyncResponse)).GetProperty("properties");
        Assert.True(conflictProps.TryGetProperty("versionEnviada", out _));
        Assert.True(conflictProps.TryGetProperty("estadoServidor", out _));
        Assert.False(conflictProps.TryGetProperty("versionBase", out _));
        Assert.False(conflictProps.TryGetProperty("datosServidor", out _));

        var statusProps = schemas.GetProperty(nameof(EstadoOperacionSyncResponse)).GetProperty("properties");
        Assert.True(statusProps.TryGetProperty("version", out _));
        Assert.True(statusProps.TryGetProperty("aplicadoEn", out _));
        Assert.False(statusProps.TryGetProperty("versionResultante", out _));
        Assert.False(statusProps.TryGetProperty("ocurrioEn", out _));

        var auditResProps = schemas.GetProperty(nameof(AuditoriaSyncResponse)).GetProperty("properties");
        Assert.True(auditResProps.TryGetProperty("cambios", out _));
        Assert.True(auditResProps.TryGetProperty("siguienteCursorOpaco", out _));
        Assert.True(auditResProps.TryGetProperty("hayMasPaginas", out _));
        Assert.True(auditResProps.TryGetProperty("fechaServidor", out _));
        Assert.False(schemas.TryGetProperty(nameof(CambioServidor), out _), "La entidad EF CambioServidor no debe exponerse en OpenAPI.");
    }

    [Fact]
    public async Task AuthYUsuariosYMedia_ErroresCumplenRfc7807YNoExisteRutaDeleteSessions()
    {
        using var anon = Client();

        // 1. Login inválido -> 401 RFC 7807 ProblemDetails con errorCode
        var badLogin = await anon.PostAsJsonAsync("/api/auth/login", new
        {
            correo = "contract-a@farmbovi.test",
            contrasena = "Incorrecta123!"
        });
        using (var doc = await AssertProblemDetailsAsync(badLogin, HttpStatusCode.Unauthorized))
        {
            Assert.Equal("AUTH_INVALID_CREDENTIALS", doc.RootElement.GetProperty("errorCode").GetString());
        }

        // 2. Registro con correo duplicado -> 409 RFC 7807 ProblemDetails
        var dupRegister = await anon.PostAsJsonAsync("/api/auth/register", new
        {
            nombre = "Duplicado",
            correo = "contract-a@farmbovi.test",
            contrasena = "ClaveSegura123!"
        });
        using (await AssertProblemDetailsAsync(dupRegister, HttpStatusCode.Conflict)) { }

        // 3. Ruta eliminada DELETE /api/auth/sessions/{id} no debe responder 200
        using var adminA = Client(_adminA);
        var deletedRouteRes = await adminA.DeleteAsync($"/api/auth/sessions/{Guid.NewGuid()}");
        Assert.Equal(HttpStatusCode.NotFound, deletedRouteRes.StatusCode);

        // 4. Revocar sesión inexistente -> 404 RFC 7807 ProblemDetails
        var missingSession = await adminA.PostAsync($"/api/auth/sessions/{Guid.NewGuid()}/revoke", content: null);
        using (await AssertProblemDetailsAsync(missingSession, HttpStatusCode.NotFound)) { }

        // 5. Cambio de contraseña con actual incorrecta -> 400 RFC 7807 ValidationProblemDetails
        var badPwd = await adminA.PutAsJsonAsync("/api/usuarios/me/contrasena", new
        {
            contrasenaActual = "Incorrecta999!",
            nuevaContrasena = "NuevaClaveSegura123!"
        });
        using (await AssertProblemDetailsAsync(badPwd, HttpStatusCode.BadRequest, expectValidationErrors: true)) { }

        // 6. Consultar usuario de otro rancho -> 403 RFC 7807 ProblemDetails
        var forbiddenUser = await adminA.GetAsync($"/api/usuarios/{_adminB}");
        using (await AssertProblemDetailsAsync(forbiddenUser, HttpStatusCode.Forbidden)) { }

        // 7. Avatar inexistente en MediaController -> 404 RFC 7807 ProblemDetails
        var missingMedia = await anon.GetAsync("/api/media/public/imagenes/perfil-usuario/no-existe.jpg");
        using (await AssertProblemDetailsAsync(missingMedia, HttpStatusCode.NotFound)) { }
    }

    [Fact]
    public async Task SyncUnificado_PushReconciliacionPullYAuditoria_CumplenContratoOficialYPaginacionCursorOpaco()
    {
        using var clientA = Client(_adminA);
        using var clientB = Client(_adminB);

        // 1. Validación estricta de UUID vacío en Push -> 400 RFC 7807 ValidationProblemDetails
        var badPush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.Empty,
            idRancho = _ranchA,
            idDispositivo = "mobile-contract-01",
            entidad = "Animal",
            operacion = "Crear",
            payload = new { arete = "X" }
        });
        using (await AssertProblemDetailsAsync(badPush, HttpStatusCode.BadRequest, expectValidationErrors: true)) { }

        // 2. Aislamiento por rancho en Push, Pull y Auditoría -> 403 RFC 7807 ProblemDetails
        var crossPush = await clientB.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = "mobile-contract-b",
            entidad = "Lote",
            idRegistro = Guid.NewGuid(),
            operacion = "Crear",
            payload = new { idRancho = _ranchA, nombre = "Intruso", estado = "Activo" }
        });
        using (await AssertProblemDetailsAsync(crossPush, HttpStatusCode.Forbidden)) { }

        var crossPull = await clientB.GetAsync($"/api/sync/cambios?entidad=cattle&idRancho={_ranchA}");
        using (await AssertProblemDetailsAsync(crossPull, HttpStatusCode.Forbidden)) { }

        var crossAudit = await clientB.GetAsync($"/api/sync/auditoria?idRancho={_ranchA}");
        using (await AssertProblemDetailsAsync(crossAudit, HttpStatusCode.Forbidden)) { }

        // 3. Cursor malformado en Pull y Auditoría -> 400 RFC 7807 ValidationProblemDetails
        var badPullCursor = await clientA.GetAsync($"/api/sync/cambios?entidad=cattle&idRancho={_ranchA}&cursorOpaco=invalido");
        using (await AssertProblemDetailsAsync(badPullCursor, HttpStatusCode.BadRequest, expectValidationErrors: true)) { }

        var badAuditCursor = await clientA.GetAsync($"/api/sync/auditoria?idRancho={_ranchA}&cursorOpaco=invalido");
        using (await AssertProblemDetailsAsync(badAuditCursor, HttpStatusCode.BadRequest, expectValidationErrors: true)) { }

        // 4. Push canónico de 2 animales nuevos usando 'payload'
        var op1 = Guid.NewGuid();
        var animal1 = Guid.NewGuid();
        var push1 = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = op1,
            idRancho = _ranchA,
            idDispositivo = "mobile-contract-01",
            entidad = "Animal",
            idRegistro = animal1,
            operacion = "Crear",
            payload = new
            {
                idAnimal = animal1,
                idRancho = _ranchA,
                idLote = _loteA,
                arete = "CTR-SYNC-01",
                raza = "Brahman",
                sexo = "Macho",
                procedencia = "PROPIO",
                estado = "Activo"
            }
        });
        Assert.Equal(HttpStatusCode.Created, push1.StatusCode);
        using (var p1Doc = JsonDocument.Parse(await push1.Content.ReadAsStringAsync()))
        {
            var root = p1Doc.RootElement;
            Assert.Equal(op1, root.GetProperty("idOperacion").GetGuid());
            Assert.Equal(1L, root.GetProperty("version").GetInt64());
            Assert.EndsWith("Z", root.GetProperty("ocurrioEn").GetString());
            Assert.False(root.TryGetProperty("versionResultante", out _));
            Assert.False(root.TryGetProperty("aplicadoEn", out _));
            Assert.False(root.TryGetProperty("estadoServidor", out _));
        }

        var op2 = Guid.NewGuid();
        var animal2 = Guid.NewGuid();
        var push2 = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = op2,
            idRancho = _ranchA,
            idDispositivo = "mobile-contract-01",
            entidad = "Animal",
            idRegistro = animal2,
            operacion = "Crear",
            payload = new
            {
                idAnimal = animal2,
                idRancho = _ranchA,
                idLote = _loteA,
                arete = "CTR-SYNC-02",
                raza = "Holstein",
                sexo = "Hembra",
                procedencia = "PROPIO",
                estado = "Activo"
            }
        });
        Assert.Equal(HttpStatusCode.Created, push2.StatusCode);

        // 5. Reconciliación GET /api/sync/operaciones/{idOperacion} devuelve contrato canónico
        var reconcileRes = await clientA.GetAsync($"/api/sync/operaciones/{op1}");
        Assert.Equal(HttpStatusCode.OK, reconcileRes.StatusCode);
        using (var recDoc = JsonDocument.Parse(await reconcileRes.Content.ReadAsStringAsync()))
        {
            var root = recDoc.RootElement;
            Assert.Equal("applied", root.GetProperty("estado").GetString());
            Assert.True(root.GetProperty("aplicada").GetBoolean());
            Assert.Equal(1L, root.GetProperty("version").GetInt64());
            Assert.EndsWith("Z", root.GetProperty("aplicadoEn").GetString());
            Assert.False(root.TryGetProperty("versionResultante", out _));
            Assert.False(root.TryGetProperty("ocurrioEn", out _));
        }

        // 6. Pull paginado con cursorOpaco + idRancho
        var pullPage1 = await clientA.GetFromJsonAsync<CambiosPullResponse>(
            $"/api/sync/cambios?entidad=cattle&idRancho={_ranchA}&limite=1");
        Assert.NotNull(pullPage1);
        Assert.Single(pullPage1!.Cambios);
        Assert.True(pullPage1.HayMasPaginas);
        Assert.False(string.IsNullOrWhiteSpace(pullPage1.SiguienteCursorOpaco));

        var pullPage2 = await clientA.GetFromJsonAsync<CambiosPullResponse>(
            $"/api/sync/cambios?entidad=cattle&idRancho={_ranchA}&cursorOpaco={Uri.EscapeDataString(pullPage1.SiguienteCursorOpaco!)}&limite=1");
        Assert.NotNull(pullPage2);
        Assert.Single(pullPage2!.Cambios);
        Assert.False(pullPage2.HayMasPaginas);
        Assert.NotEqual(pullPage1.Cambios[0].RemoteId, pullPage2.Cambios[0].RemoteId);

        // 7. Auditoría paginada con el MISMO estándar cursorOpaco (AuditoriaSyncResponse)
        var auditPage1 = await clientA.GetFromJsonAsync<AuditoriaSyncResponse>(
            $"/api/sync/auditoria?idRancho={_ranchA}&entidad=Animal&limite=1");
        Assert.NotNull(auditPage1);
        Assert.Equal(_ranchA, auditPage1!.IdRancho);
        Assert.Equal("Animal", auditPage1.Entidad);
        Assert.Single(auditPage1.Cambios);
        Assert.True(auditPage1.HayMasPaginas);
        Assert.False(string.IsNullOrWhiteSpace(auditPage1.SiguienteCursorOpaco));

        var auditPage2 = await clientA.GetFromJsonAsync<AuditoriaSyncResponse>(
            $"/api/sync/auditoria?idRancho={_ranchA}&entidad=Animal&cursorOpaco={Uri.EscapeDataString(auditPage1.SiguienteCursorOpaco!)}&limite=1");
        Assert.NotNull(auditPage2);
        Assert.Single(auditPage2!.Cambios);
        Assert.False(auditPage2.HayMasPaginas);
        Assert.NotEqual(auditPage1.Cambios[0].IdCambio, auditPage2.Cambios[0].IdCambio);
    }

    [Fact]
    public async Task ModulosPrincipales_DevuelvenCamelCaseYHeaderVersionDeContrato()
    {
        using var clientA = Client(_adminA);

        var endpoints = new[]
        {
            "/api/usuarios/me",
            "/api/ranchos",
            "/api/animales",
            "/api/lotes",
            "/api/movimientos-animales",
            "/api/alimentacion",
            "/api/eventos-sanitarios",
            "/api/tratamientos",
            "/api/recordatorios",
            "/api/eventos-reproductivos",
            $"/api/genealogia?idRancho={_ranchA}",
            $"/api/media/archivos?idRancho={_ranchA}"
        };

        foreach (var endpoint in endpoints)
        {
            var res = await clientA.GetAsync(endpoint);
            Assert.True(
                res.StatusCode == HttpStatusCode.OK,
                $"Endpoint '{endpoint}' devolvió {(int)res.StatusCode} en lugar de 200 OK.");
            Assert.True(
                res.Headers.TryGetValues("X-Api-Contract-Version", out var versions) &&
                versions.Single() == "1.0",
                $"Endpoint '{endpoint}' debe incluir el encabezado X-Api-Contract-Version: 1.0.");
        }

        // BoviScale: GET por solicitud inexistente debe devolver 404 RFC 7807 y encabezado de versión
        var missingEstimation = await clientA.GetAsync($"/api/boviscale/estimaciones/{Guid.NewGuid()}");
        using (await AssertProblemDetailsAsync(missingEstimation, HttpStatusCode.NotFound)) { }
    }
}
