using System.Data.Common;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.Data;
using FarmBovi.Api.Models;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace FarmBovi.Tests;

[Collection("MySqlIntegration")]
public sealed class MembershipMutationIntegrationTests
{
    private const string Password = "PruebaMembresia123!";

    [MySqlIntegrationFact]
    public async Task MutacionesHttpConcurrentes_ConservanUnAdministradorEfectivo()
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("membership_race");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.Database.MigrateAsync();
            var firstAdmin = AddUser(db, "Administradora Uno");
            var secondAdmin = AddUser(db, "Administrador Dos");
            var ranch = AddRanch(db, firstAdmin, "Rancho compartido");
            var firstMembership = AddMembership(db, firstAdmin, ranch, "Admin");
            var secondMembership = AddMembership(db, secondAdmin, ranch, "Admin");
            await db.SaveChangesAsync();

            var requests = new RanchLockRequests();
            using var api = new FarmBoviApiFactory(connection);
            using var server = api.WithWebHostBuilder(host => host.ConfigureTestServices(services =>
                services.ConfigureDbContext<FarmDbContext>(options => options.AddInterceptors(requests))));
            using var first = await LoginAsync(server, firstAdmin, "race-admin-uno");
            using var second = await LoginAsync(server, secondAdmin, "race-admin-dos");

            using var accountUpdate = await first.PutAsJsonAsync($"/api/usuarios/{secondAdmin.IdUsuario}",
                new UsuarioRequest(secondAdmin.Nombre, secondAdmin.Correo, null, "Inactivo"));
            Assert.Equal(HttpStatusCode.Forbidden, accountUpdate.StatusCode);

            Task<HttpResponseMessage> firstMutation;
            Task<HttpResponseMessage> secondMutation;
            Task reached;
            await using (var blocker = await db.Database.BeginTransactionAsync())
            {
                await db.Database.SqlQuery<Guid>(
                    $"SELECT `IdRancho` AS `Value` FROM `Rancho` WHERE `IdRancho` = {ranch.IdRancho.ToString("D")} FOR UPDATE")
                    .ToListAsync();

                firstMutation = first.DeleteAsync($"/api/usuario-ranchos/{firstMembership.IdUsuarioRancho}");
                secondMutation = second.PutAsJsonAsync($"/api/usuario-ranchos/{secondMembership.IdUsuarioRancho}",
                    new { secondMembership.IdUsuario, secondMembership.IdRancho, Rol = "Consulta", Estado = "Activo" });
                reached = await Task.WhenAny(requests.BothStarted, Task.Delay(TimeSpan.FromSeconds(10)));
                await blocker.RollbackAsync();
            }

            await Task.WhenAll(firstMutation, secondMutation);
            using var firstResponse = await firstMutation;
            using var secondResponse = await secondMutation;
            Assert.Same(requests.BothStarted, reached);
            var statuses = new[] { firstResponse.StatusCode, secondResponse.StatusCode };
            Assert.Contains(HttpStatusCode.NoContent, statuses);
            Assert.Contains(HttpStatusCode.Conflict, statuses);

            var effectiveAdmins = await (from membership in db.UsuarioRanchos.AsNoTracking()
                                         join user in db.Usuarios.AsNoTracking() on membership.IdUsuario equals user.IdUsuario
                                         where membership.IdRancho == ranch.IdRancho && membership.Rol == "Admin" &&
                                               membership.Estado == "Activo" && membership.FechaBaja == null && user.Estado == "Activo"
                                         select membership.IdUsuario).ToListAsync();
            Assert.Single(effectiveAdmins);
            Assert.Equal(2, await db.SesionesDispositivo.CountAsync(s => s.Estado == "Activa"));
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    [MySqlIntegrationFact]
    public async Task BajaHttp_ConservaSesionYRanchoAjeno_YReactivacionEsCoherente()
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("membership_scope");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.Database.MigrateAsync();
            var eastAdmin = AddUser(db, "Administradora Este");
            var westAdmin = AddUser(db, "Administrador Oeste");
            var worker = AddUser(db, "Operadora Campo");
            var east = AddRanch(db, eastAdmin, "Rancho Este");
            var west = AddRanch(db, westAdmin, "Rancho Oeste");
            AddMembership(db, eastAdmin, east, "Admin");
            AddMembership(db, westAdmin, west, "Admin");
            var eastMembership = AddMembership(db, worker, east, "Operador");
            var westMembership = AddMembership(db, worker, west, "Operador");
            await db.SaveChangesAsync();

            using var api = new FarmBoviApiFactory(connection);
            using var eastClient = await LoginAsync(api, eastAdmin, "scope-admin-este");
            using var westClient = await LoginAsync(api, westAdmin, "scope-admin-oeste");
            using var workerClient = await LoginAsync(api, worker, "scope-operador");
            var eastMembershipUrl = $"/api/usuario-ranchos/{eastMembership.IdUsuarioRancho}";
            var eastPull = $"/api/sync/cambios?entidad=lots&idRancho={east.IdRancho}";
            var westPull = $"/api/sync/cambios?entidad=lots&idRancho={west.IdRancho}";

            Assert.Equal(HttpStatusCode.NoContent, (await eastClient.PutAsJsonAsync(eastMembershipUrl,
                new { eastMembership.IdUsuario, eastMembership.IdRancho, Rol = "Consulta", Estado = "Activo" })).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await workerClient.PostAsJsonAsync("/api/lotes",
                new { eastMembership.IdRancho, Nombre = "Potrero Este", Estado = "Activo" })).StatusCode);
            Assert.Equal(HttpStatusCode.Created, (await workerClient.PostAsJsonAsync("/api/lotes",
                new { westMembership.IdRancho, Nombre = "Potrero Oeste", Estado = "Activo" })).StatusCode);

            Assert.Equal(HttpStatusCode.NoContent, (await eastClient.DeleteAsync(eastMembershipUrl)).StatusCode);
            Assert.Equal(HttpStatusCode.NoContent, (await eastClient.DeleteAsync(eastMembershipUrl)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await workerClient.GetAsync(eastPull)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await workerClient.GetAsync(westPull)).StatusCode);
            var revalidation = await workerClient.PostAsJsonAsync("/api/auth/revalidate", new RevalidateSessionRequest(
                RanchosConocidosCliente: [east.IdRancho, west.IdRancho], IdDispositivo: "scope-operador"));
            Assert.Equal(HttpStatusCode.OK, revalidation.StatusCode);
            var session = await revalidation.Content.ReadFromJsonAsync<RevalidateSessionResponse>();
            Assert.NotNull(session);
            Assert.True(session.PermitirSincronizacion);
            Assert.Equal(west.IdRancho, Assert.Single(session.Ranchos).IdRancho);
            Assert.Equal(east.IdRancho, Assert.Single(session.RanchosRevocados));

            var reincorporation = new
            {
                eastMembership.IdUsuarioRancho, eastMembership.IdUsuario, eastMembership.IdRancho,
                Rol = "Operador", Estado = "Activo"
            };
            Assert.Equal(HttpStatusCode.Forbidden, (await eastClient.PostAsJsonAsync("/api/usuario-ranchos", reincorporation)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await eastClient.PutAsJsonAsync(eastMembershipUrl, reincorporation)).StatusCode);

            Assert.Equal(HttpStatusCode.NoContent, (await westClient.DeleteAsync($"/api/usuario-ranchos/{westMembership.IdUsuarioRancho}")).StatusCode);
            Assert.Equal(HttpStatusCode.Created, (await eastClient.PostAsJsonAsync("/api/usuario-ranchos", reincorporation)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await eastClient.PostAsJsonAsync("/api/usuario-ranchos", reincorporation)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await eastClient.PostAsJsonAsync("/api/usuario-ranchos",
                new { eastMembership.IdUsuario, eastMembership.IdRancho, Rol = "Operador", Estado = "Activo" })).StatusCode);
            Assert.Equal(HttpStatusCode.NoContent, (await eastClient.DeleteAsync(eastMembershipUrl)).StatusCode);
            Assert.Equal(HttpStatusCode.NoContent, (await eastClient.PutAsJsonAsync(eastMembershipUrl, reincorporation)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await workerClient.GetAsync(eastPull)).StatusCode);

            Assert.Equal(HttpStatusCode.Forbidden, (await eastClient.PutAsJsonAsync($"/api/usuarios/{worker.IdUsuario}",
                new UsuarioRequest(worker.Nombre, "cambio@farmbovi.test", "OtraClave123!", "Inactivo"))).StatusCode);
            var stored = await db.Usuarios.AsNoTracking().SingleAsync(u => u.IdUsuario == worker.IdUsuario);
            Assert.Equal(worker.Correo, stored.Correo);
            Assert.Equal("Activo", stored.Estado);
            Assert.Equal(worker.Contrasena, stored.Contrasena);
            Assert.Equal(1, await db.SesionesDispositivo.CountAsync(s => s.IdUsuario == worker.IdUsuario && s.Estado == "Activa"));
            Assert.Equal(3, await db.EventosSeguridadSesion.CountAsync(e => e.IdUsuario == worker.IdUsuario && e.TipoEvento == "RANCH_PERMISSION_REVOKED"));
            var retained = await db.UsuarioRanchos.AsNoTracking().SingleAsync(m => m.IdUsuario == worker.IdUsuario && m.IdRancho == east.IdRancho);
            Assert.Equal(eastMembership.IdUsuarioRancho, retained.IdUsuarioRancho);
            Assert.Equal("Activo", retained.Estado);
            Assert.Null(retained.FechaBaja);
            Assert.Equal(6, retained.VersionRegistro);
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    private static async Task<HttpClient> LoginAsync(Microsoft.AspNetCore.Mvc.Testing.WebApplicationFactory<Program> api,
        Usuario user, string deviceId)
    {
        var client = api.CreateClient();
        using var response = await client.PostAsJsonAsync("/api/auth/login",
            new { correo = user.Correo, contrasena = Password, idDispositivo = deviceId });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var login = await response.Content.ReadFromJsonAsync<LoginResponse>();
        Assert.NotNull(login);
        Assert.NotNull(login.IdSesion);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", login.Token);
        client.DefaultRequestHeaders.Add("X-Device-Id", deviceId);
        return client;
    }

    private static Usuario AddUser(FarmDbContext db, string name)
    {
        var user = new Usuario { Nombre = name, Correo = $"{Guid.NewGuid():N}@farmbovi.test", Estado = "Activo" };
        user.Contrasena = new PasswordHasher<Usuario>().HashPassword(user, Password);
        db.Usuarios.Add(user);
        return user;
    }

    private static Rancho AddRanch(FarmDbContext db, Usuario owner, string name)
    {
        var ranch = new Rancho { IdAutor = owner.IdUsuario, Nombre = name, Estado = "Activo" };
        db.Ranchos.Add(ranch);
        return ranch;
    }

    private static UsuarioRancho AddMembership(FarmDbContext db, Usuario user, Rancho ranch, string role)
    {
        var membership = new UsuarioRancho { IdUsuario = user.IdUsuario, IdRancho = ranch.IdRancho, Rol = role, Estado = "Activo" };
        db.UsuarioRanchos.Add(membership);
        return membership;
    }

    private sealed class RanchLockRequests : DbCommandInterceptor
    {
        private readonly TaskCompletionSource _bothStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _count;

        public Task BothStarted => _bothStarted.Task;

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(DbCommand command,
            CommandEventData eventData, InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
        {
            if (command.CommandText.Contains("FROM `Rancho` WHERE", StringComparison.Ordinal) &&
                command.CommandText.Contains("FOR UPDATE", StringComparison.Ordinal) && Interlocked.Increment(ref _count) == 2)
            {
                _bothStarted.TrySetResult();
            }

            return ValueTask.FromResult(result);
        }
    }
}
