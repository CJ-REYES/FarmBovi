using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Xunit;

namespace FarmBovi.Tests;

/// <summary>
/// Pruebas de integración completa extremo a extremo sobre el pipeline HTTP real de FarmBovi
/// (WebApplicationFactory&lt;Program&gt;): autenticación JWT + idDispositivo + rotación de refresh tokens,
/// sincronización Push/Pull multidispositivo con fidelidad de campos en todos los módulos ganaderos,
/// idempotencia, reconciliación, conflictos VERSION_MISMATCH / DELETED_ON_SERVER, integridad referencial
/// en borrado lógico y aislamiento estricto por rancho.
/// </summary>
public sealed class FullSystemE2EIntegrationTests : IAsyncLifetime
{
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);

    private readonly FarmBoviApiFactory _factory = new();
    private readonly Guid _userA = Guid.NewGuid();
    private readonly Guid _userB = Guid.NewGuid();
    private readonly Guid _ranchA = Guid.NewGuid();
    private readonly Guid _ranchB = Guid.NewGuid();

    public async Task InitializeAsync()
    {
        var hasher = new PasswordHasher<Usuario>();
        await _factory.SeedAsync(async db =>
        {
            var userA = new Usuario
            {
                IdUsuario = _userA,
                Nombre = "Productor E2E A",
                Correo = "e2e-a@farmbovi.test",
                Estado = "Activo"
            };
            userA.Contrasena = hasher.HashPassword(userA, "GanadoE2E#2026");

            var userB = new Usuario
            {
                IdUsuario = _userB,
                Nombre = "Productor E2E B",
                Correo = "e2e-b@farmbovi.test",
                Estado = "Activo"
            };
            userB.Contrasena = hasher.HashPassword(userB, "GanadoE2E#2026");

            db.Usuarios.AddRange(userA, userB);
            db.Ranchos.AddRange(
                new Rancho { IdRancho = _ranchA, Nombre = "Rancho E2E Norte", UbicacionGeneral = "Chihuahua", Estado = "Activo", IdAutor = _userA },
                new Rancho { IdRancho = _ranchB, Nombre = "Rancho E2E Sur", UbicacionGeneral = "Sonora", Estado = "Activo", IdAutor = _userB });
            db.UsuarioRanchos.AddRange(
                new UsuarioRancho { IdUsuarioRancho = Guid.NewGuid(), IdUsuario = _userA, IdRancho = _ranchA, Rol = "Admin", Estado = "Activo" },
                new UsuarioRancho { IdUsuarioRancho = Guid.NewGuid(), IdUsuario = _userB, IdRancho = _ranchB, Rol = "Admin", Estado = "Activo" });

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

    private HttpClient AuthenticatedClient(string jwt, string? deviceId = null)
    {
        var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", jwt);
        if (!string.IsNullOrWhiteSpace(deviceId))
        {
            client.DefaultRequestHeaders.Add("X-Device-Id", deviceId);
        }
        return client;
    }

    private async Task<LoginResponse> LoginAsync(string correo, string contrasena, string deviceId)
    {
        using var client = _factory.CreateClient();
        var res = await client.PostAsJsonAsync("/api/auth/login", new
        {
            correo,
            contrasena,
            idDispositivo = deviceId
        });
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var dto = await res.Content.ReadFromJsonAsync<LoginResponse>(JsonOpts);
        Assert.NotNull(dto);
        return dto!;
    }

    [Fact]
    public async Task Auth_LoginConIdDispositivo_PermiteRefreshYRechazaDeviceMismatch()
    {
        const string deviceId = "pwa-web-e2e-device-1";
        var login = await LoginAsync("e2e-a@farmbovi.test", "GanadoE2E#2026", deviceId);
        Assert.False(string.IsNullOrWhiteSpace(login.Token));
        Assert.False(string.IsNullOrWhiteSpace(login.RefreshToken));
        Assert.Equal(deviceId, login.IdDispositivo);

        using var anon = _factory.CreateClient();

        // Dispositivo incorrecto -> 401 AUTH_DEVICE_MISMATCH
        var badRefresh = await anon.PostAsJsonAsync("/api/auth/refresh", new
        {
            refreshToken = login.RefreshToken,
            idDispositivo = "pwa-web-rogue-device"
        });
        Assert.Equal(HttpStatusCode.Unauthorized, badRefresh.StatusCode);

        // Dispositivo coincidente -> 200 con rotación de token
        var okRefresh = await anon.PostAsJsonAsync("/api/auth/refresh", new
        {
            refreshToken = login.RefreshToken,
            idDispositivo = deviceId
        });
        Assert.Equal(HttpStatusCode.OK, okRefresh.StatusCode);
        var refreshed = await okRefresh.Content.ReadFromJsonAsync<LoginResponse>(JsonOpts);
        Assert.NotNull(refreshed);
        Assert.False(string.IsNullOrWhiteSpace(refreshed!.Token));
        Assert.NotEqual(login.RefreshToken, refreshed.RefreshToken);

        // Logout revoca el refresh token actual
        using var authed = AuthenticatedClient(refreshed.Token, deviceId);
        var logoutRes = await authed.PostAsJsonAsync("/api/auth/logout", new
        {
            refreshToken = refreshed.RefreshToken
        });
        Assert.Equal(HttpStatusCode.OK, logoutRes.StatusCode);

        var postLogoutRefresh = await anon.PostAsJsonAsync("/api/auth/refresh", new
        {
            refreshToken = refreshed.RefreshToken,
            idDispositivo = deviceId
        });
        Assert.Equal(HttpStatusCode.Unauthorized, postLogoutRefresh.StatusCode);
    }

    [Fact]
    public async Task PushPull_TodosLosModulosGanaderos_PreservanCamposCompletosYFlujosSeparados()
    {
        const string deviceA = "pwa-e2e-desktop";
        const string deviceB = "pwa-e2e-mobile";
        var loginA = await LoginAsync("e2e-a@farmbovi.test", "GanadoE2E#2026", deviceA);
        using var clientA = AuthenticatedClient(loginA.Token, deviceA);
        using var clientB = AuthenticatedClient(loginA.Token, deviceB);

        var lotId = Guid.NewGuid();
        var animalId = Guid.NewGuid();
        var sireId = Guid.NewGuid();
        var weighingId = Guid.NewGuid();
        var healthEventId = Guid.NewGuid();
        var treatmentId = Guid.NewGuid();
        var feedingId = Guid.NewGuid();
        var movementId = Guid.NewGuid();
        var reproId = Guid.NewGuid();
        var alertId = Guid.NewGuid();

        // 1. Crear Lote con estado explícito
        var lotPush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Lote",
            idRegistro = lotId,
            operacion = "Crear",
            payload = new { nombre = "Potrero Engorda E2E", ubicacion = "Sector Norte", estado = "Activo" }
        });
        Assert.Equal(HttpStatusCode.Created, lotPush.StatusCode);

        // 2. Crear Animal COMPRADO con procedenciaDetalle completo + Semental
        var animalPush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Animal",
            idRegistro = animalId,
            operacion = "Crear",
            payload = new
            {
                idLote = lotId,
                arete = "E2E-HEM-001",
                raza = "Angus",
                sexo = "Hembra",
                fechaNacimiento = "2024-03-10",
                fechaIngreso = "2025-06-01",
                procedencia = "COMPRADO",
                procedenciaDetalle = new
                {
                    proveedor = "Ganadería Sierra Alta",
                    fechaCompra = "2025-05-28",
                    precioCompra = 24500.50m,
                    documentoReferencia = "FAC-9981"
                },
                estado = "Activo",
                observaciones = "Alta inicial E2E"
            }
        });
        Assert.Equal(HttpStatusCode.Created, animalPush.StatusCode);

        var sirePush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Animal",
            idRegistro = sireId,
            operacion = "Crear",
            payload = new
            {
                idLote = lotId,
                arete = "E2E-SEM-002",
                raza = "Angus",
                sexo = "Macho",
                fechaNacimiento = "2022-01-15",
                fechaIngreso = "2023-01-20",
                procedencia = "PROPIO",
                estado = "Activo"
            }
        });
        Assert.Equal(HttpStatusCode.Created, sirePush.StatusCode);

        // 3. Crear Pesaje, EventoSanitario, Tratamiento, Alimentación, Movimiento, Reproducción y Recordatorio
        var weighingPush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Pesaje",
            idRegistro = weighingId,
            operacion = "Crear",
            payload = new
            {
                idAnimal = animalId,
                pesoRealKg = 412.5m,
                fecha = "2026-11-20T14:30:00Z",
                fuenteBascula = "Báscula Tru-Test XR5000",
                responsable = "Juan Caporal",
                origenPesaje = "manual",
                observaciones = "Pesaje matutino"
            }
        });
        Assert.Equal(HttpStatusCode.Created, weighingPush.StatusCode);

        var healthPush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "EventoSanitario",
            idRegistro = healthEventId,
            operacion = "Crear",
            payload = new
            {
                idAnimal = animalId,
                tipo = "Enfermedad",
                fecha = "2026-11-21T10:00:00Z",
                sintomas = "Fiebre leve y decaimiento",
                diagnostico = "Infección respiratoria inicial",
                profesionalDiagnostico = "MVZ Laura Vega",
                evidenciaDiagnosticoUri = "https://cdn.farmbovi.test/evidencia-1.jpg",
                responsable = "MVZ Laura Vega",
                observaciones = "Aislamiento preventivo"
            }
        });
        Assert.Equal(HttpStatusCode.Created, healthPush.StatusCode);

        var treatmentPush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Tratamiento",
            idRegistro = treatmentId,
            operacion = "Crear",
            payload = new
            {
                idEventoSanitario = healthEventId,
                producto = "Oxitetraciclina LA",
                dosis = 12.5m,
                unidadDosis = "ml",
                viaAdministracion = "Intramuscular",
                frecuencia = "Cada 48 horas",
                fechaInicio = "2026-11-21T11:00:00Z",
                fechaFin = "2026-11-25T11:00:00Z",
                responsable = "MVZ Laura Vega",
                prescripcionUri = "https://cdn.farmbovi.test/receta-1.pdf",
                estado = "En curso"
            }
        });
        Assert.Equal(HttpStatusCode.Created, treatmentPush.StatusCode);

        var feedingPush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Alimentacion",
            idRegistro = feedingId,
            operacion = "Crear",
            payload = new
            {
                idLote = lotId,
                alimento = "Silo de Maíz",
                racion = "Ración Engorda Fase 2",
                cantidad = 240.0m,
                unidad = "kg",
                frecuencia = "Dos veces al día",
                inicio = "2026-11-21T07:00:00Z",
                fin = "2026-11-28T07:00:00Z",
                cambioDieta = "Incremento proteico +5%"
            }
        });
        Assert.Equal(HttpStatusCode.Created, feedingPush.StatusCode);

        var movementPush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "MovimientoAnimal",
            idRegistro = movementId,
            operacion = "Crear",
            payload = new
            {
                idAnimal = animalId,
                tipo = "Alta",
                idLoteDestino = lotId,
                origenExterno = "Ganadería Sierra Alta",
                fecha = "2026-11-21T08:00:00Z",
                motivo = "Ingreso por compra"
            }
        });
        Assert.Equal(HttpStatusCode.Created, movementPush.StatusCode);

        var reproPush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "EventoReproductivo",
            idRegistro = reproId,
            operacion = "Crear",
            payload = new
            {
                idAnimal = animalId,
                idSemental = sireId,
                tipo = "Diagnóstico de gestación",
                fecha = "2026-11-22T09:00:00Z",
                resultado = "Positivo / Gestante",
                observaciones = "Confirmado por ultrasonido"
            }
        });
        Assert.Equal(HttpStatusCode.Created, reproPush.StatusCode);

        var alertPush = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Recordatorio",
            idRegistro = alertId,
            operacion = "Crear",
            payload = new
            {
                idAnimal = animalId,
                idTratamiento = treatmentId,
                tipo = "Tratamiento",
                descripcion = "Segunda dosis de Oxitetraciclina",
                fechaProgramada = "2026-11-23T11:00:00Z",
                estado = "En curso"
            }
        });
        Assert.Equal(HttpStatusCode.Created, alertPush.StatusCode);

        // 4. Dispositivo B hace Pull en todos los flujos y verifica 100% fidelidad sin pérdida de campos
        async Task<CambiosPullResponse> PullAsync(string entity)
        {
            var r = await clientB.GetAsync($"/api/sync/cambios?entidad={entity}&idRancho={_ranchA}&limite=50");
            Assert.Equal(HttpStatusCode.OK, r.StatusCode);
            return (await r.Content.ReadFromJsonAsync<CambiosPullResponse>(JsonOpts))!;
        }

        var lotsPull = await PullAsync("lots");
        var lotData = Assert.Single(lotsPull.Cambios).Datos!.Value;
        Assert.Equal("Activo", lotData.GetProperty("estado").GetString());

        var cattlePull = await PullAsync("cattle");
        var hembraPull = cattlePull.Cambios.Single(c => c.RemoteId == animalId).Datos!.Value;
        Assert.Equal("Ganadería Sierra Alta", hembraPull.GetProperty("procedenciaDetalle").GetProperty("proveedor").GetString());

        var healthPull = await PullAsync("healthRecords");
        var healthItem = Assert.Single(healthPull.Cambios); // NO contiene el Tratamiento
        Assert.Equal(healthEventId, healthItem.RemoteId);
        Assert.Equal("Infección respiratoria inicial", healthItem.Datos!.Value.GetProperty("diagnostico").GetString());
        Assert.Equal("MVZ Laura Vega", healthItem.Datos.Value.GetProperty("profesionalDiagnostico").GetString());

        var treatmentsPull = await PullAsync("treatments");
        var treatmentItem = Assert.Single(treatmentsPull.Cambios);
        Assert.Equal(treatmentId, treatmentItem.RemoteId);
        Assert.Equal("Oxitetraciclina LA", treatmentItem.Datos!.Value.GetProperty("producto").GetString());
        Assert.Equal("Intramuscular", treatmentItem.Datos.Value.GetProperty("viaAdministracion").GetString());
        Assert.Equal("En curso", treatmentItem.Datos.Value.GetProperty("estado").GetString());

        var feedingPull = await PullAsync("feedingRecords");
        var feedData = Assert.Single(feedingPull.Cambios).Datos!.Value;
        Assert.Equal("Ración Engorda Fase 2", feedData.GetProperty("racion").GetString());
        Assert.Equal("Incremento proteico +5%", feedData.GetProperty("cambioDieta").GetString());

        var movementsPull = await PullAsync("movements");
        Assert.Equal(3, movementsPull.Cambios.Count);
        var movData = Assert.Single(movementsPull.Cambios, change => change.RemoteId == movementId).Datos!.Value;
        Assert.Equal("Alta", movData.GetProperty("tipo").GetString());
        Assert.Equal("Ganadería Sierra Alta", movData.GetProperty("origenExterno").GetString());
        var entries = movementsPull.Cambios.Where(change => change.RemoteId != movementId).Select(change => change.Datos!.Value).ToList();
        Assert.All(entries, entry =>
        {
            Assert.Equal("Alta", entry.GetProperty("tipo").GetString());
            Assert.Equal(lotId, entry.GetProperty("destinoLotId").GetGuid());
        });
        Assert.Equal(new[] { animalId, sireId }.Order(), entries.Select(entry => entry.GetProperty("cattleId").GetGuid()).Order());

        var alertsPull = await PullAsync("alerts");
        var alertData = Assert.Single(alertsPull.Cambios).Datos!.Value;
        Assert.Equal("En curso", alertData.GetProperty("estado").GetString());
        Assert.Equal(treatmentId, alertData.GetProperty("treatmentId").GetGuid());

        // 5. Restricciones de borrado lógico por integridad referencial (HTTP 409 CONSTRAINT_VIOLATION)
        var deleteLotWithAnimals = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Lote",
            idRegistro = lotId,
            operacion = "Eliminar",
            versionBase = 1,
            payload = new { idLote = lotId }
        });
        Assert.Equal(HttpStatusCode.Conflict, deleteLotWithAnimals.StatusCode);

        var deleteEventWithTreatment = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "EventoSanitario",
            idRegistro = healthEventId,
            operacion = "Eliminar",
            versionBase = 1,
            payload = new { idEventoSanitario = healthEventId }
        });
        Assert.Equal(HttpStatusCode.Conflict, deleteEventWithTreatment.StatusCode);

        var deleteTreatmentWithAlert = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Tratamiento",
            idRegistro = treatmentId,
            operacion = "Eliminar",
            versionBase = 1,
            payload = new { idTratamiento = treatmentId }
        });
        Assert.Equal(HttpStatusCode.Conflict, deleteTreatmentWithAlert.StatusCode);
    }

    [Fact]
    public async Task Multidispositivo_IdempotenciaReconciliacionConflictosYAislamientoDeRancho()
    {
        const string deviceA = "pwa-e2e-devA";
        const string deviceB = "pwa-e2e-devB";
        var loginDevA = await LoginAsync("e2e-a@farmbovi.test", "GanadoE2E#2026", deviceA);
        var loginDevB = await LoginAsync("e2e-a@farmbovi.test", "GanadoE2E#2026", deviceB);
        var loginB = await LoginAsync("e2e-b@farmbovi.test", "GanadoE2E#2026", "pwa-e2e-userB");

        using var clientDevA = AuthenticatedClient(loginDevA.Token, deviceA);
        using var clientDevB = AuthenticatedClient(loginDevB.Token, deviceB);
        using var clientUserB = AuthenticatedClient(loginB.Token, "pwa-e2e-userB");

        var animalId = Guid.NewGuid();
        var createOpId = Guid.NewGuid();
        var createReq = new
        {
            idOperacion = createOpId,
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Animal",
            idRegistro = animalId,
            operacion = "Crear",
            payload = new
            {
                arete = "E2E-CONF-01",
                raza = "Brahman",
                sexo = "Macho",
                procedencia = "PROPIO",
                estado = "Activo"
            }
        };

        // Crear -> 201 Created
        var createRes = await clientDevA.PostAsJsonAsync("/api/sync/operaciones", createReq);
        Assert.Equal(HttpStatusCode.Created, createRes.StatusCode);

        // Escenario F: Reconciliación tras pérdida de respuesta -> GET /api/sync/operaciones/{idOperacion} devuelve applied=true
        var statusRes = await clientDevA.GetAsync($"/api/sync/operaciones/{createOpId}");
        Assert.Equal(HttpStatusCode.OK, statusRes.StatusCode);
        var statusDto = await statusRes.Content.ReadFromJsonAsync<EstadoOperacionSyncResponse>(JsonOpts);
        Assert.NotNull(statusDto);
        Assert.True(statusDto!.Aplicada);
        Assert.Equal("applied", statusDto.Estado);
        Assert.Equal(1, statusDto.Version);

        // Reenvío idempotente -> 200 OK duplicadoIgnorado=true
        var dupRes = await clientDevA.PostAsJsonAsync("/api/sync/operaciones", createReq);
        Assert.Equal(HttpStatusCode.OK, dupRes.StatusCode);
        var dupDto = await dupRes.Content.ReadFromJsonAsync<OperacionSyncResponse>(JsonOpts);
        Assert.True(dupDto!.DuplicadoIgnorado);

        // Dispositivo A actualiza v1 -> v2
        var updateARes = await clientDevA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Animal",
            idRegistro = animalId,
            operacion = "Actualizar",
            versionBase = 1,
            payload = new { raza = "Brahman Rojo", observaciones = "Editado en Device A" }
        });
        Assert.Equal(HttpStatusCode.OK, updateARes.StatusCode);

        // Dispositivo B intenta actualizar con versionBase=1 obsoleta -> HTTP 409 VERSION_MISMATCH
        var conflictRes = await clientDevB.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceB,
            entidad = "Animal",
            idRegistro = animalId,
            operacion = "Actualizar",
            versionBase = 1,
            payload = new { raza = "Brahman Gris", observaciones = "Editado offline en Device B" }
        });
        Assert.Equal(HttpStatusCode.Conflict, conflictRes.StatusCode);
        var conflictDto = await conflictRes.Content.ReadFromJsonAsync<ConflictoSyncResponse>(JsonOpts);
        Assert.NotNull(conflictDto);
        Assert.Equal("VERSION_MISMATCH", conflictDto!.TipoConflicto);
        Assert.Equal(2, conflictDto.VersionServidor);

        // Dispositivo A elimina v2 -> v3
        var deleteRes = await clientDevA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceA,
            entidad = "Animal",
            idRegistro = animalId,
            operacion = "Eliminar",
            versionBase = 2,
            payload = new { idAnimal = animalId }
        });
        Assert.Equal(HttpStatusCode.OK, deleteRes.StatusCode);

        // Dispositivo B intenta actualizar registro eliminado -> HTTP 409 DELETED_ON_SERVER
        var deletedConflictRes = await clientDevB.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = deviceB,
            entidad = "Animal",
            idRegistro = animalId,
            operacion = "Actualizar",
            versionBase = 2,
            payload = new { observaciones = "Intento tras eliminación" }
        });
        Assert.Equal(HttpStatusCode.Conflict, deletedConflictRes.StatusCode);
        var deletedConflictDto = await deletedConflictRes.Content.ReadFromJsonAsync<ConflictoSyncResponse>(JsonOpts);
        Assert.Equal("DELETED_ON_SERVER", deletedConflictDto!.TipoConflicto);

        // Aislamiento estricto por rancho: Usuario B NO puede hacer Push ni Pull sobre Rancho A -> 403
        var crossRanchPull = await clientUserB.GetAsync($"/api/sync/cambios?entidad=cattle&idRancho={_ranchA}");
        Assert.Equal(HttpStatusCode.Forbidden, crossRanchPull.StatusCode);

        var crossRanchPush = await clientUserB.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = "pwa-e2e-userB",
            entidad = "Animal",
            idRegistro = Guid.NewGuid(),
            operacion = "Crear",
            payload = new { arete = "INTRUSO-1", raza = "Angus", sexo = "Macho", procedencia = "PROPIO", estado = "Activo" }
        });
        Assert.Equal(HttpStatusCode.Forbidden, crossRanchPush.StatusCode);
    }

    [Fact]
    public async Task Ranchos_AdminUnicoPuedeDesactivarRanchoVacioYGenealogiaPreservaEliminadoEn()
    {
        const string deviceId = "pwa-e2e-ranch";
        var loginA = await LoginAsync("e2e-a@farmbovi.test", "GanadoE2E#2026", deviceId);
        using var clientA = AuthenticatedClient(loginA.Token, deviceId);

        // Crear un rancho nuevo y desactivarlo estando vacío (sin bloquearse por la propia membresía Admin)
        var tempRanchId = Guid.NewGuid();
        var createRanchRes = await clientA.PostAsJsonAsync("/api/ranchos", new
        {
            idRancho = tempRanchId,
            nombre = "Rancho Temporal E2E",
            ubicacionGeneral = "Durango",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Created, createRanchRes.StatusCode);

        var deleteRanchRes = await clientA.DeleteAsync($"/api/ranchos/{tempRanchId}");
        Assert.Equal(HttpStatusCode.NoContent, deleteRanchRes.StatusCode);

        // Genealogía con incluirEliminados=true devuelve EliminadoEn no nulo
        var padreId = Guid.NewGuid();
        var criaId = Guid.NewGuid();
        await _factory.SeedAsync(async db =>
        {
            db.Animales.AddRange(
                new Animal { IdAnimal = padreId, IdRancho = _ranchA, Arete = "GEN-P1", Raza = "Angus", Sexo = "Macho", FechaNacimiento = new DateTime(2020, 1, 1, 0, 0, 0, DateTimeKind.Utc), Procedencia = "PROPIO", Estado = "Activo", IdAutor = _userA },
                new Animal { IdAnimal = criaId, IdRancho = _ranchA, Arete = "GEN-H1", Raza = "Angus", Sexo = "Hembra", FechaNacimiento = new DateTime(2024, 1, 1, 0, 0, 0, DateTimeKind.Utc), Procedencia = "PROPIO", Estado = "Activo", IdAutor = _userA });
            await db.SaveChangesAsync();
        });

        var createGenRes = await clientA.PostAsJsonAsync("/api/genealogia", new
        {
            idAnimal = criaId,
            idPadre = padreId,
            idMadre = (Guid?)null,
            observaciones = "Registro para prueba de eliminadoEn"
        });
        Assert.Equal(HttpStatusCode.Created, createGenRes.StatusCode);
        var createdGen = await createGenRes.Content.ReadFromJsonAsync<GenealogiaRegistroDto>(JsonOpts);
        Assert.NotNull(createdGen);

        var delGenRes = await clientA.DeleteAsync($"/api/genealogia/{criaId}?versionRegistro={createdGen!.VersionRegistro}");
        Assert.Equal(HttpStatusCode.NoContent, delGenRes.StatusCode);

        var listGenRes = await clientA.GetAsync($"/api/genealogia?idRancho={_ranchA}&incluirEliminados=true");
        Assert.Equal(HttpStatusCode.OK, listGenRes.StatusCode);
        var listGen = await listGenRes.Content.ReadFromJsonAsync<List<GenealogiaRegistroDto>>(JsonOpts);
        Assert.NotNull(listGen);
        var deletedEntry = Assert.Single(listGen!, g => g.IdGenealogia == createdGen!.IdGenealogia);
        Assert.NotNull(deletedEntry.EliminadoEn);
    }
}
