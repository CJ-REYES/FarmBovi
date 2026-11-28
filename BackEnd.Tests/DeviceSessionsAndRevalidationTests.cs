using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace FarmBovi.Tests;

public sealed class DeviceSessionsAndRevalidationTests : IDisposable
{
    private readonly FarmBoviApiFactory _factory = new();
    private readonly Guid _adminId = Guid.NewGuid();
    private readonly Guid _workerId = Guid.NewGuid();
    private readonly Guid _otherUserId = Guid.NewGuid();
    private readonly Guid _ranchAId = Guid.NewGuid();
    private readonly Guid _ranchBId = Guid.NewGuid();
    private readonly Guid _workerMembershipId = Guid.NewGuid();
    private const string AdminEmail = "admin-sessions@farmbovi.mx";
    private const string WorkerEmail = "worker-sessions@farmbovi.mx";
    private const string OtherEmail = "other-sessions@farmbovi.mx";
    private const string InitialPassword = "ClaveInicial#2026";

    public DeviceSessionsAndRevalidationTests()
    {
        using var scope = _factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        var hasher = new PasswordHasher<Usuario>();
        var now = DateTime.UtcNow;

        var admin = new Usuario
        {
            IdUsuario = _adminId,
            Nombre = "Admin MultiDispositivo",
            Correo = AdminEmail,
            Estado = "Activo",
            CreadoEn = now
        };
        admin.Contrasena = hasher.HashPassword(admin, InitialPassword);

        var worker = new Usuario
        {
            IdUsuario = _workerId,
            Nombre = "Operador Campo",
            Correo = WorkerEmail,
            Estado = "Activo",
            CreadoEn = now
        };
        worker.Contrasena = hasher.HashPassword(worker, InitialPassword);

        var other = new Usuario
        {
            IdUsuario = _otherUserId,
            Nombre = "Otro Productor",
            Correo = OtherEmail,
            Estado = "Activo",
            CreadoEn = now
        };
        other.Contrasena = hasher.HashPassword(other, InitialPassword);

        var ranchA = new Rancho
        {
            IdRancho = _ranchAId,
            Nombre = "Rancho Alfa",
            UbicacionGeneral = "Norte",
            Estado = "Activo",
            CreadoEn = now
        };
        var ranchB = new Rancho
        {
            IdRancho = _ranchBId,
            Nombre = "Rancho Beta",
            UbicacionGeneral = "Sur",
            Estado = "Activo",
            CreadoEn = now
        };

        db.Usuarios.AddRange(admin, worker, other);
        db.Ranchos.AddRange(ranchA, ranchB);
        db.UsuarioRanchos.AddRange(
            new UsuarioRancho
            {
                IdUsuarioRancho = Guid.NewGuid(),
                IdUsuario = _adminId,
                IdRancho = _ranchAId,
                Rol = "Admin",
                Estado = "Activo",
                FechaAlta = now
            },
            new UsuarioRancho
            {
                IdUsuarioRancho = _workerMembershipId,
                IdUsuario = _workerId,
                IdRancho = _ranchAId,
                Rol = "Operador",
                Estado = "Activo",
                FechaAlta = now
            },
            new UsuarioRancho
            {
                IdUsuarioRancho = Guid.NewGuid(),
                IdUsuario = _otherUserId,
                IdRancho = _ranchBId,
                Rol = "Admin",
                Estado = "Activo",
                FechaAlta = now
            });
        db.SaveChanges();
    }

    public void Dispose() => _factory.Dispose();

    private HttpClient CreateClient(string? bearerToken = null, string? deviceIdHeader = null)
    {
        var client = _factory.CreateClient(new Microsoft.AspNetCore.Mvc.Testing.WebApplicationFactoryClientOptions
        {
            HandleCookies = false
        });
        if (!string.IsNullOrWhiteSpace(bearerToken))
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", bearerToken);
        if (!string.IsNullOrWhiteSpace(deviceIdHeader))
            client.DefaultRequestHeaders.Add("X-Device-Id", deviceIdHeader);
        return client;
    }

    private async Task<LoginResponse> LoginDeviceAsync(
        string email,
        string password,
        string deviceId,
        string deviceName,
        string platform)
    {
        using var client = CreateClient();
        var res = await client.PostAsJsonAsync("/api/auth/login", new LoginRequest(
            Correo: email,
            Contrasena: password,
            IdDispositivo: deviceId,
            NombreDispositivo: deviceName,
            Plataforma: platform,
            VersionApp: "0.1.0"));
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        return (await res.Content.ReadFromJsonAsync<LoginResponse>())!;
    }

    private static async Task<string?> ReadErrorCodeAsync(HttpResponseMessage response)
    {
        var raw = await response.Content.ReadAsStringAsync();
        if (string.IsNullOrWhiteSpace(raw)) return null;
        using var doc = JsonDocument.Parse(raw);
        return doc.RootElement.TryGetProperty("errorCode", out var prop) ? prop.GetString() : null;
    }

    [Fact]
    public async Task MultiplesDispositivos_RegistraSesionesIndependientes_AlmacenaSoloHashesYListaEstado()
    {
        var devA = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-native-android-1", "Pixel 8 Campo", "android");
        var devB = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-native-linux-2", "Laptop Oficina", "linux");

        Assert.NotNull(devA.IdSesion);
        Assert.NotNull(devB.IdSesion);
        Assert.NotEqual(devA.IdSesion, devB.IdSesion);
        Assert.False(string.IsNullOrWhiteSpace(devA.RefreshToken));
        Assert.False(string.IsNullOrWhiteSpace(devB.RefreshToken));
        Assert.NotEqual(devA.RefreshToken, devB.RefreshToken);

        // Verificar que la BD jamás almacena el refresh token original, únicamente su hash SHA-256 (64 hex)
        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
            var sesionA = await db.SesionesDispositivo.FindAsync(devA.IdSesion!.Value);
            Assert.NotNull(sesionA);
            Assert.NotEqual(devA.RefreshToken, sesionA!.RefreshTokenHash);
            Assert.Equal(64, sesionA.RefreshTokenHash.Length);
            Assert.Equal(DeviceSessionService.ComputeTokenHash(devA.RefreshToken!), sesionA.RefreshTokenHash);
        }

        // Consultar listado de sesiones desde Dispositivo A
        using var clientA = CreateClient(devA.Token);
        var listRes = await clientA.GetAsync("/api/auth/sessions");
        Assert.Equal(HttpStatusCode.OK, listRes.StatusCode);
        var sessions = (await listRes.Content.ReadFromJsonAsync<List<DeviceSessionSummaryResponse>>())!;
        Assert.Equal(2, sessions.Count);
        Assert.Single(sessions, s => s.IdSesion == devA.IdSesion && s.EsSesionActual);
        Assert.Single(sessions, s => s.IdSesion == devB.IdSesion && !s.EsSesionActual);

        // Registrar / actualizar metadatos del dispositivo autenticado
        var regRes = await clientA.PostAsJsonAsync("/api/auth/devices/register", new RegisterDeviceRequest(
            IdDispositivo: "farmbovi-native-android-1",
            NombreDispositivo: "Pixel 8 Corral Norte",
            Plataforma: "android",
            VersionApp: "0.2.0"));
        Assert.Equal(HttpStatusCode.OK, regRes.StatusCode);
        var regDto = (await regRes.Content.ReadFromJsonAsync<DeviceSummaryResponse>())!;
        Assert.Equal("Pixel 8 Corral Norte", regDto.NombreDispositivo);
        Assert.Equal("0.2.0", regDto.VersionApp);
    }

    [Fact]
    public async Task RotacionRefreshToken_YDeteccionDeReutilizacionRevocaTodaLaFamilia()
    {
        var login = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-native-rot-1", "Tablet Corral", "android");
        var refresh1 = login.RefreshToken!;

        // 1. Rotación válida: refresh1 -> refresh2
        using var anon = CreateClient();
        var rotRes = await anon.PostAsJsonAsync("/api/auth/refresh", new RefreshSessionRequest(
            RefreshToken: refresh1,
            IdDispositivo: "farmbovi-native-rot-1"));
        Assert.Equal(HttpStatusCode.OK, rotRes.StatusCode);
        var rotated = (await rotRes.Content.ReadFromJsonAsync<LoginResponse>())!;
        var refresh2 = rotated.RefreshToken!;
        Assert.NotEqual(refresh1, refresh2);
        Assert.Equal(login.IdSesion, rotated.IdSesion);

        // 2. Reutilización maliciosa del token ya rotado (refresh1) -> 401 AUTH_REFRESH_TOKEN_REUSE
        var reuseRes = await anon.PostAsJsonAsync("/api/auth/refresh", new RefreshSessionRequest(
            RefreshToken: refresh1,
            IdDispositivo: "farmbovi-native-rot-1"));
        Assert.Equal(HttpStatusCode.Unauthorized, reuseRes.StatusCode);
        Assert.Equal("AUTH_REFRESH_TOKEN_REUSE", await ReadErrorCodeAsync(reuseRes));

        // 3. Toda la familia de la sesión debe haber sido revocada: ni refresh2 ni el access JWT funcionan ya
        var refresh2AfterReuse = await anon.PostAsJsonAsync("/api/auth/refresh", new RefreshSessionRequest(
            RefreshToken: refresh2,
            IdDispositivo: "farmbovi-native-rot-1"));
        Assert.Equal(HttpStatusCode.Unauthorized, refresh2AfterReuse.StatusCode);

        using var rotatedClient = CreateClient(rotated.Token);
        var sessionCheck = await rotatedClient.GetAsync("/api/auth/session");
        Assert.Equal(HttpStatusCode.Unauthorized, sessionCheck.StatusCode);
        Assert.Equal("AUTH_SESSION_REVOKED", await ReadErrorCodeAsync(sessionCheck));

        // 4. Evento de seguridad registrado en BD
        using var scope = _factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        Assert.True(await db.EventosSeguridadSesion.AnyAsync(e =>
            e.IdUsuario == _adminId && e.TipoEvento == "REFRESH_TOKEN_REUSE_DETECTED"));
    }

    [Fact]
    public async Task RevocacionIndividual_ImpideSincronizarPushYPull_SinAfectarOtroDispositivo()
    {
        var devA = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-sync-dev-A", "Teléfono A", "android");
        var devB = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-sync-dev-B", "Laptop B", "linux");

        // Revocar sesión A desde dispositivo B
        using var clientB = CreateClient(devB.Token, "farmbovi-sync-dev-B");
        var revokeRes = await clientB.PostAsync($"/api/auth/sessions/{devA.IdSesion}/revoke", content: null);
        Assert.Equal(HttpStatusCode.OK, revokeRes.StatusCode);

        // Dispositivo A queda bloqueado en GET /api/auth/session, Sync Pull y Sync Push
        using var clientA = CreateClient(devA.Token, "farmbovi-sync-dev-A");
        var sessionA = await clientA.GetAsync("/api/auth/session");
        Assert.Equal(HttpStatusCode.Unauthorized, sessionA.StatusCode);
        Assert.Equal("AUTH_SESSION_REVOKED", await ReadErrorCodeAsync(sessionA));

        var pullA = await clientA.GetAsync($"/api/sync/cambios?entidad=lots&idRancho={_ranchAId}");
        Assert.Equal(HttpStatusCode.Unauthorized, pullA.StatusCode);

        var pushA = await clientA.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            entidad = "Lote",
            operacion = "Crear",
            idRegistro = Guid.NewGuid(),
            idRancho = _ranchAId,
            idDispositivo = "farmbovi-sync-dev-A",
            payload = new { nombre = "Lote No Autorizado", estado = "Activo" }
        });
        Assert.Equal(HttpStatusCode.Unauthorized, pushA.StatusCode);

        // Dispositivo B continúa operando y sincronizando con normalidad
        var pullB = await clientB.GetAsync($"/api/sync/cambios?entidad=lots&idRancho={_ranchAId}");
        Assert.Equal(HttpStatusCode.OK, pullB.StatusCode);

        var pushB = await clientB.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            entidad = "Lote",
            operacion = "Crear",
            idRegistro = Guid.NewGuid(),
            idRancho = _ranchAId,
            idDispositivo = "farmbovi-sync-dev-B",
            payload = new { nombre = "Lote Válido B", estado = "Activo" }
        });
        Assert.Equal(HttpStatusCode.Created, pushB.StatusCode);
    }

    [Fact]
    public async Task ConcurrenciaEnRotacionRefresh_SoloUnaSolicitudTieneExito_YDetectaReuso()
    {
        var login = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-race-dev", "Móvil Race", "ios");
        var sharedRefresh = login.RefreshToken!;

        var tasks = Enumerable.Range(0, 5).Select(async _ =>
        {
            using var client = CreateClient();
            return await client.PostAsJsonAsync("/api/auth/refresh", new RefreshSessionRequest(
                RefreshToken: sharedRefresh,
                IdDispositivo: "farmbovi-race-dev"));
        }).ToArray();

        var responses = await Task.WhenAll(tasks);

        var okCount = responses.Count(r => r.StatusCode == HttpStatusCode.OK);
        var unauthorizedCount = responses.Count(r => r.StatusCode == HttpStatusCode.Unauthorized);

        Assert.Equal(1, okCount);
        Assert.Equal(4, unauthorizedCount);

        using var scope = _factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        Assert.True(await db.EventosSeguridadSesion.AnyAsync(e =>
            e.IdUsuario == _adminId && e.TipoEvento == "REFRESH_TOKEN_REUSE_DETECTED"));
    }

    [Fact]
    public async Task ExpiracionDeSesion_BloqueaAccesoYRenovacion()
    {
        var login = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-exp-dev", "Dispositivo Expirado", "windows");

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
            var session = await db.SesionesDispositivo.FindAsync(login.IdSesion!.Value);
            Assert.NotNull(session);
            session!.ExpiraEnUtc = DateTime.UtcNow.AddMinutes(-5);
            await db.SaveChangesAsync();
        }

        using var client = CreateClient(login.Token);
        var sessionRes = await client.GetAsync("/api/auth/session");
        Assert.Equal(HttpStatusCode.Unauthorized, sessionRes.StatusCode);
        Assert.Equal("AUTH_SESSION_EXPIRED", await ReadErrorCodeAsync(sessionRes));

        using var anon = CreateClient();
        var refreshRes = await anon.PostAsJsonAsync("/api/auth/refresh", new RefreshSessionRequest(
            RefreshToken: login.RefreshToken!,
            IdDispositivo: "farmbovi-exp-dev"));
        Assert.Equal(HttpStatusCode.Unauthorized, refreshRes.StatusCode);
        Assert.Equal("AUTH_SESSION_EXPIRED", await ReadErrorCodeAsync(refreshRes));
    }

    [Fact]
    public async Task CambioDeContrasena_RevocaOtrasSesionesActivasYMantieneSesionActual()
    {
        var devA = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-pwd-A", "Equipo Principal", "macos");
        var devB = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-pwd-B", "Equipo Perdido", "android");

        using var clientA = CreateClient(devA.Token);
        var changeRes = await clientA.PutAsJsonAsync("/api/usuarios/me/contrasena", new ChangePasswordRequest(
            ContrasenaActual: InitialPassword,
            NuevaContrasena: "NuevaClaveSegura#2026"));
        Assert.Equal(HttpStatusCode.OK, changeRes.StatusCode);

        // Dispositivo B queda inmediatamente revocado (acceso, sync y refresh)
        using var clientB = CreateClient(devB.Token);
        Assert.Equal(HttpStatusCode.Unauthorized, (await clientB.GetAsync("/api/auth/session")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await clientB.GetAsync($"/api/sync/cambios?entidad=lots&idRancho={_ranchAId}")).StatusCode);

        using var anon = CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PostAsJsonAsync("/api/auth/refresh", new RefreshSessionRequest(
            RefreshToken: devB.RefreshToken!,
            IdDispositivo: "farmbovi-pwd-B"))).StatusCode);

        // Dispositivo A que efectuó el cambio sigue vigente
        Assert.Equal(HttpStatusCode.OK, (await clientA.GetAsync("/api/auth/session")).StatusCode);

        var eventsRes = await clientA.GetAsync("/api/auth/security-events");
        Assert.Equal(HttpStatusCode.OK, eventsRes.StatusCode);
        var events = (await eventsRes.Content.ReadFromJsonAsync<List<SecurityEventResponse>>())!;
        Assert.Contains(events, e => e.TipoEvento == "PASSWORD_CHANGED_SESSIONS_REVOKED");
    }

    [Fact]
    public async Task DesactivarCuentaORevocarPermisosDeRancho_InvalidaSesionesDelUsuarioAfectado()
    {
        var adminSession = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-admin-1", "Admin PC", "linux");
        var workerSession = await LoginDeviceAsync(WorkerEmail, InitialPassword, "farmbovi-worker-1", "Móvil Operador", "android");

        using var adminClient = CreateClient(adminSession.Token);
        using var workerClient = CreateClient(workerSession.Token);

        // Antes de revocar permisos, el operador puede consultar sesión y hacer Pull
        Assert.Equal(HttpStatusCode.OK, (await workerClient.GetAsync("/api/auth/session")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await workerClient.GetAsync($"/api/sync/cambios?entidad=lots&idRancho={_ranchAId}")).StatusCode);

        // 1. Admin revoca membresía del operador en Rancho A -> invalida sus sesiones inmediatamente
        var delMemberRes = await adminClient.DeleteAsync($"/api/usuario-ranchos/{_workerMembershipId}");
        Assert.Equal(HttpStatusCode.NoContent, delMemberRes.StatusCode);

        Assert.Equal(HttpStatusCode.Unauthorized, (await workerClient.GetAsync("/api/auth/session")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await workerClient.GetAsync($"/api/sync/cambios?entidad=lots&idRancho={_ranchAId}")).StatusCode);

        // 2. El operador inicia sesión de nuevo, luego el admin desactiva la cuenta completa -> revoca sesiones
        // Re-asignar temporalmente para que el admin pueda gestionarlo y luego desactivar cuenta
        var restoreRes = await adminClient.PostAsJsonAsync("/api/usuario-ranchos", new UsuarioRanchoCreateDto
        {
            IdUsuario = _workerId,
            IdRancho = _ranchAId,
            Rol = "Operador",
            Estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Created, restoreRes.StatusCode);

        var workerSession2 = await LoginDeviceAsync(WorkerEmail, InitialPassword, "farmbovi-worker-1", "Móvil Operador", "android");
        using var workerClient2 = CreateClient(workerSession2.Token);
        Assert.Equal(HttpStatusCode.OK, (await workerClient2.GetAsync("/api/auth/session")).StatusCode);

        var deactivateRes = await adminClient.PutAsJsonAsync($"/api/usuarios/{_workerId}", new UsuarioRequest(
            Nombre: "Operador Campo",
            Correo: WorkerEmail,
            Contrasena: null,
            Estado: "Inactivo"));
        Assert.Equal(HttpStatusCode.NoContent, deactivateRes.StatusCode);

        Assert.Equal(HttpStatusCode.Unauthorized, (await workerClient2.GetAsync("/api/auth/session")).StatusCode);
        using var anon = CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PostAsJsonAsync("/api/auth/refresh", new RefreshSessionRequest(
            RefreshToken: workerSession2.RefreshToken!))).StatusCode);
    }

    [Fact]
    public async Task RevalidacionPostOffline_VerificaRanchosRealesReportaRevocadosYRechazaDispositivoFalso()
    {
        var dev = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-offline-dev", "Tablet Campo", "android");
        using var client = CreateClient(dev.Token, "farmbovi-offline-dev");

        // Cliente envía un rancho real (_ranchAId) y un rancho ajeno/revocado (_ranchBId)
        var revalRes = await client.PostAsJsonAsync("/api/auth/revalidate", new RevalidateSessionRequest(
            RanchosConocidosCliente: [_ranchAId, _ranchBId],
            IdDispositivo: "farmbovi-offline-dev"));
        Assert.Equal(HttpStatusCode.OK, revalRes.StatusCode);

        var body = (await revalRes.Content.ReadFromJsonAsync<RevalidateSessionResponse>())!;
        Assert.True(body.Autorizado);
        Assert.True(body.PermitirSincronizacion);
        Assert.Single(body.Ranchos, r => r.IdRancho == _ranchAId);
        Assert.DoesNotContain(body.Ranchos, r => r.IdRancho == _ranchBId);
        Assert.Contains(_ranchBId, body.RanchosRevocados);

        // Si el cliente intenta suplantar otro IdDispositivo durante revalidación -> 401 AUTH_DEVICE_MISMATCH
        var mismatchRes = await client.PostAsJsonAsync("/api/auth/revalidate", new RevalidateSessionRequest(
            RanchosConocidosCliente: [_ranchAId],
            IdDispositivo: "dispositivo-suplantado-999"));
        Assert.Equal(HttpStatusCode.Unauthorized, mismatchRes.StatusCode);
        Assert.Equal("AUTH_DEVICE_MISMATCH", await ReadErrorCodeAsync(mismatchRes));
    }

    [Fact]
    public async Task RevocarTodasLasSesiones_LogoutYAislamientoEntreUsuarios()
    {
        var userA1 = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-a1", "Dev A1", "linux");
        var userA2 = await LoginDeviceAsync(AdminEmail, InitialPassword, "farmbovi-a2", "Dev A2", "android");
        var userB = await LoginDeviceAsync(OtherEmail, InitialPassword, "farmbovi-b1", "Dev B1", "ios");

        // Usuario B NO puede revocar sesión ni dispositivo de Usuario A
        using var clientB = CreateClient(userB.Token);
        Assert.Equal(HttpStatusCode.NotFound, (await clientB.PostAsync($"/api/auth/sessions/{userA1.IdSesion}/revoke", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await clientB.PostAsync($"/api/auth/devices/{userA1.IdDispositivoUsuario}/revoke", null)).StatusCode);

        // Logout en A2 cierra solo A2 y mantiene A1 activa
        using var clientA2 = CreateClient(userA2.Token);
        Assert.Equal(HttpStatusCode.OK, (await clientA2.PostAsJsonAsync("/api/auth/logout", new LogoutRequest(userA2.RefreshToken))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await clientA2.GetAsync("/api/auth/session")).StatusCode);

        using var clientA1 = CreateClient(userA1.Token);
        Assert.Equal(HttpStatusCode.OK, (await clientA1.GetAsync("/api/auth/session")).StatusCode);

        // Revocar todas las sesiones de A cierra también A1 sin afectar a B
        var revokeAllRes = await clientA1.PostAsJsonAsync("/api/auth/sessions/revoke-all", new RevokeAllSessionsRequest(IncluirActual: true));
        Assert.Equal(HttpStatusCode.OK, revokeAllRes.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await clientA1.GetAsync("/api/auth/session")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await clientB.GetAsync("/api/auth/session")).StatusCode);
    }
}
