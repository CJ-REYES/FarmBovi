using System.Data.Common;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace FarmBovi.Tests;

public sealed partial class MembershipMutationIntegrationTests
{
    private enum MembershipChange { Demote, Remove, Deactivate, EndByDate }

    [MySqlIntegrationFact]
    public Task DosDegradacionesEnInstanciasDistintas_ConservanElUltimoAdmin() =>
        VerifyCompetingReductionsAsync(MembershipChange.Demote, MembershipChange.Demote);

    [MySqlIntegrationFact]
    public Task DosBajasEnInstanciasDistintas_ConservanElUltimoAdmin() =>
        VerifyCompetingReductionsAsync(MembershipChange.Remove, MembershipChange.Remove);

    [MySqlIntegrationFact]
    public Task BajaYDegradacionConcurrentes_ConservanElUltimoAdmin() =>
        VerifyCompetingReductionsAsync(MembershipChange.Remove, MembershipChange.Demote);

    [MySqlIntegrationFact]
    public Task EstadoInactivoYFechaDeBajaConcurrentes_ConservanElUltimoAdmin() =>
        VerifyCompetingReductionsAsync(MembershipChange.Deactivate, MembershipChange.EndByDate);

    [MySqlIntegrationFact]
    public async Task IntentoDeDesactivacionGlobal_MientrasUnaDegradacionEspera_RespetaElLimiteDeCuenta()
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("global_admin_race");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.Database.MigrateAsync();
            var (ranch, firstAdmin, secondAdmin) = await SeedTwoAdminsAsync(db);
            var requests = new AdministrationLockRequests();
            using var api = new FarmBoviApiFactory(connection);
            using var memberServer = Observe(api, requests);
            using var accountServer = new FarmBoviApiFactory(connection);
            using var memberClient = await LoginAsync(memberServer, firstAdmin.User, "admin-member");
            using var accountClient = await LoginAsync(accountServer, secondAdmin.User, "admin-account");

            Task<HttpResponseMessage> demotion;
            bool overlapped;
            await using (var blocker = await db.Database.BeginTransactionAsync())
            {
                await LockRanchAsync(db, ranch.IdRancho);
                demotion = ChangeMembershipAsync(memberClient, firstAdmin.Membership, MembershipChange.Demote);
                try
                {
                    await requests.FirstStarted.WaitAsync(TimeSpan.FromSeconds(10));
                    using var deactivate = await accountClient.PutAsJsonAsync($"/api/usuarios/{secondAdmin.User.IdUsuario}",
                        new UsuarioRequest(secondAdmin.User.Nombre, secondAdmin.User.Correo, null, "Inactivo"));
                    Assert.Equal(HttpStatusCode.Forbidden, deactivate.StatusCode);
                    overlapped = !demotion.IsCompleted;
                }
                finally
                {
                    await blocker.RollbackAsync();
                }
            }

            using var result = await demotion;
            Assert.True(overlapped);
            Assert.Equal(HttpStatusCode.NoContent, result.StatusCode);
            Assert.Equal(secondAdmin.User.IdUsuario, Assert.Single(await EffectiveAdminIdsAsync(db, ranch.IdRancho)));
            Assert.Equal("Activo", await db.Usuarios.AsNoTracking().Where(u => u.IdUsuario == secondAdmin.User.IdUsuario)
                .Select(u => u.Estado).SingleAsync());
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    [MySqlIntegrationFact]
    public async Task AdministradorMultirancho_PuedeSerReemplazadoEnUnRanchoYConservaElOtro()
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("multi_ranch_admin");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.Database.MigrateAsync();
            var incumbent = AddUser(db, "Titular de ambos ranchos");
            var replacement = AddUser(db, "Persona elegible");
            var inactiveAccount = AddUser(db, "Cuenta inactiva");
            inactiveAccount.Estado = "Inactivo";
            var formerAdmin = AddUser(db, "Membresía histórica");
            var firstRanch = AddRanch(db, incumbent, "Rancho uno");
            var secondRanch = AddRanch(db, incumbent, "Rancho dos");
            var incumbentMembership = AddMembership(db, incumbent, firstRanch, "Administrador");
            var secondMembership = AddMembership(db, incumbent, secondRanch, "Propietario");
            var replacementMembership = AddMembership(db, replacement, firstRanch, "Operador");
            AddMembership(db, inactiveAccount, firstRanch, "Admin");
            var formerMembership = AddMembership(db, formerAdmin, firstRanch, "Propietario");
            formerMembership.FechaBaja = formerMembership.FechaAlta;
            await db.SaveChangesAsync();

            using var api = new FarmBoviApiFactory(connection);
            using var incumbentClient = await LoginAsync(api, incumbent, "admin-multi");
            using var prematureRemoval = await ChangeMembershipAsync(incumbentClient, incumbentMembership, MembershipChange.EndByDate);
            Assert.Equal(HttpStatusCode.Conflict, prematureRemoval.StatusCode);
            await AssertProblemCodeAsync(prematureRemoval, "LAST_ACTIVE_RANCH_ADMIN");
            Assert.Equal(incumbent.IdUsuario, Assert.Single(await EffectiveAdminIdsAsync(db, firstRanch.IdRancho)));

            using var promote = await incumbentClient.ConditionalAsync(HttpMethod.Put,
                $"/api/usuario-ranchos/{replacementMembership.IdUsuarioRancho}", replacementMembership.VersionRegistro,
                new { replacementMembership.IdUsuario, replacementMembership.IdRancho, Rol = "Admin", Estado = "Activo" });
            Assert.Equal(HttpStatusCode.NoContent, promote.StatusCode);
            var requests = new AdministrationLockRequests("Usuario");
            using var otherApi = new FarmBoviApiFactory(connection);
            using var firstServer = Observe(api, requests);
            using var secondServer = Observe(otherApi, requests);
            using var first = await LoginAsync(firstServer, incumbent, "admin-multi-primero");
            using var second = await LoginAsync(secondServer, incumbent, "admin-multi-segundo");
            var reductions = await RunWhileLockedAsync(db, requests,
                () => db.Database.SqlQuery<Guid>(
                    $"SELECT `IdUsuario` AS `Value` FROM `Usuario` WHERE `IdUsuario` = {incumbent.IdUsuario.ToString("D")} FOR UPDATE").ToListAsync(),
                () => ChangeMembershipAsync(first, incumbentMembership, MembershipChange.Remove),
                () => ChangeMembershipAsync(second, secondMembership, MembershipChange.Remove));
            using var handover = reductions.First;
            using var keepSecond = reductions.Second;
            Assert.True(reductions.Overlapped);
            Assert.Equal(HttpStatusCode.NoContent, handover.StatusCode);
            Assert.Equal(HttpStatusCode.Conflict, keepSecond.StatusCode);
            await AssertProblemCodeAsync(keepSecond, "LAST_ACTIVE_RANCH_ADMIN");

            Assert.Equal(replacement.IdUsuario, Assert.Single(await EffectiveAdminIdsAsync(db, firstRanch.IdRancho)));
            Assert.Equal(incumbent.IdUsuario, Assert.Single(await EffectiveAdminIdsAsync(db, secondRanch.IdRancho)));
            using var accessToSecond = await incumbentClient.GetAsync($"/api/ranchos/{secondRanch.IdRancho}");
            Assert.Equal(HttpStatusCode.OK, accessToSecond.StatusCode);
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    [MySqlIntegrationFact]
    public Task CierreRestYBajaDeMembresia_UsanElMismoBloqueo() =>
        VerifyRanchClosureAsync(useSync: false);

    [MySqlIntegrationFact]
    public Task CierreSyncYBajaDeMembresia_UsanElMismoBloqueo() =>
        VerifyRanchClosureAsync(useSync: true);

    [MySqlIntegrationFact]
    public async Task EsperaAgotada_Responde503YSoloAplicaLaMutacionUnaVezAlReintentar()
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("admin_lock_timeout");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.Database.MigrateAsync();
            var (ranch, firstAdmin, _) = await SeedTwoAdminsAsync(db);
            using var api = new FarmBoviApiFactory(connection);
            using var server = Observe(api, new ShortLockWait());
            using var client = await LoginAsync(server, firstAdmin.User, "admin-lock-timeout");
            await using (var blocker = await db.Database.BeginTransactionAsync())
            {
                await LockRanchAsync(db, ranch.IdRancho);
                using var blocked = await ChangeMembershipAsync(client, firstAdmin.Membership, MembershipChange.Remove);
                Assert.Equal(HttpStatusCode.ServiceUnavailable, blocked.StatusCode);
                Assert.Equal(TimeSpan.FromSeconds(1), blocked.Headers.RetryAfter?.Delta);
                await AssertProblemCodeAsync(blocked, "RANCH_ADMIN_LOCK_CONTENTION");
                Assert.Equal(2, (await EffectiveAdminIdsAsync(db, ranch.IdRancho)).Count);
                await blocker.RollbackAsync();
            }

            using var retry = await ChangeMembershipAsync(client, firstAdmin.Membership, MembershipChange.Remove);
            Assert.Equal(HttpStatusCode.NoContent, retry.StatusCode);
            Assert.Single(await EffectiveAdminIdsAsync(db, ranch.IdRancho));
            var stored = await db.UsuarioRanchos.AsNoTracking().SingleAsync(ur => ur.IdUsuarioRancho == firstAdmin.Membership.IdUsuarioRancho);
            Assert.Equal(firstAdmin.Membership.VersionRegistro + 1, stored.VersionRegistro);
            Assert.Equal(1, await db.EventosSeguridadSesion.CountAsync(e => e.TipoEvento == "RANCH_PERMISSION_REVOKED"));
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    private static async Task VerifyCompetingReductionsAsync(MembershipChange firstChange, MembershipChange secondChange)
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("two_admin_race");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.Database.MigrateAsync();
            var (ranch, firstAdmin, secondAdmin) = await SeedTwoAdminsAsync(db);
            var requests = new AdministrationLockRequests();
            using var firstApi = new FarmBoviApiFactory(connection);
            using var secondApi = new FarmBoviApiFactory(connection);
            using var firstServer = Observe(firstApi, requests);
            using var secondServer = Observe(secondApi, requests);
            using var first = await LoginAsync(firstServer, firstAdmin.User, "race-first");
            using var second = await LoginAsync(secondServer, secondAdmin.User, "race-second");

            var responses = await RunWhileLockedAsync(db, requests, () => LockRanchAsync(db, ranch.IdRancho),
                () => ChangeMembershipAsync(first, firstAdmin.Membership, firstChange),
                () => ChangeMembershipAsync(second, secondAdmin.Membership, secondChange));
            using var firstResponse = responses.First;
            using var secondResponse = responses.Second;

            Assert.True(responses.Overlapped);
            var results = new[] { firstResponse, secondResponse };
            Assert.Single(results, r => r.StatusCode == HttpStatusCode.NoContent);
            var conflict = Assert.Single(results, r => r.StatusCode == HttpStatusCode.Conflict);
            await AssertProblemCodeAsync(conflict, "LAST_ACTIVE_RANCH_ADMIN");
            var remainingAdmin = conflict == firstResponse ? firstAdmin.User.IdUsuario : secondAdmin.User.IdUsuario;
            Assert.Equal(remainingAdmin, Assert.Single(await EffectiveAdminIdsAsync(db, ranch.IdRancho)));
            Assert.Equal(2, await db.SesionesDispositivo.CountAsync(s => s.Estado == "Activa"));
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    private static async Task VerifyRanchClosureAsync(bool useSync)
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("ranch_closure_race");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.Database.MigrateAsync();
            var (ranch, firstAdmin, secondAdmin) = await SeedTwoAdminsAsync(db);
            var requests = new AdministrationLockRequests();
            using var firstApi = new FarmBoviApiFactory(connection);
            using var secondApi = new FarmBoviApiFactory(connection);
            using var firstServer = Observe(firstApi, requests);
            using var secondServer = Observe(secondApi, requests);
            using var memberClient = await LoginAsync(firstServer, firstAdmin.User, "closure-member");
            using var ranchClient = await LoginAsync(secondServer, secondAdmin.User, "closure-ranch");

            var responses = await RunWhileLockedAsync(db, requests, () => LockRanchAsync(db, ranch.IdRancho),
                () => ChangeMembershipAsync(memberClient, firstAdmin.Membership, MembershipChange.Remove),
                () => CloseRanchAsync(ranchClient, ranch, useSync));
            using var membershipResponse = responses.First;
            using var closureResponse = responses.Second;
            Assert.True(responses.Overlapped);
            Assert.Equal(HttpStatusCode.NoContent, membershipResponse.StatusCode);

            var storedRanch = await db.Ranchos.AsNoTracking().SingleAsync(r => r.IdRancho == ranch.IdRancho);
            if (storedRanch.EliminadoEn is null)
            {
                Assert.Equal(HttpStatusCode.Conflict, closureResponse.StatusCode);
                Assert.Equal(secondAdmin.User.IdUsuario, Assert.Single(await EffectiveAdminIdsAsync(db, ranch.IdRancho)));
                using var closeAfterRemoval = await CloseRanchAsync(ranchClient, ranch, useSync);
                Assert.Equal(useSync ? HttpStatusCode.OK : HttpStatusCode.NoContent, closeAfterRemoval.StatusCode);
            }
            else
            {
                Assert.Equal(useSync ? HttpStatusCode.OK : HttpStatusCode.NoContent, closureResponse.StatusCode);
            }

            var closedRanch = await db.Ranchos.AsNoTracking().SingleAsync(r => r.IdRancho == ranch.IdRancho);
            Assert.NotNull(closedRanch.EliminadoEn);
            Assert.Equal("Inactivo", closedRanch.Estado);
            var closedMember = await db.UsuarioRanchos.AsNoTracking()
                .SingleAsync(m => m.IdUsuarioRancho == secondAdmin.Membership.IdUsuarioRancho);
            Assert.Equal("Inactivo", closedMember.Estado);
            Assert.NotNull(closedMember.FechaBaja);
            Assert.Equal(secondAdmin.Membership.VersionRegistro + 1, closedMember.VersionRegistro);
            Assert.Empty(await EffectiveAdminIdsAsync(db, ranch.IdRancho));
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    private static Task<HttpResponseMessage> CloseRanchAsync(HttpClient client, Rancho ranch, bool useSync) =>
        useSync
            ? client.PostAsJsonAsync("/api/sync/operaciones", new OperacionSyncRequest
            {
                IdOperacion = Guid.NewGuid(),
                IdRancho = ranch.IdRancho,
                IdDispositivo = "closure-ranch",
                Entidad = nameof(Rancho),
                IdRegistro = ranch.IdRancho,
                Operacion = "Eliminar",
                VersionBase = ranch.VersionRegistro,
                Payload = JsonSerializer.SerializeToElement(new { })
            })
            : client.DeleteAsync($"/api/ranchos/{ranch.IdRancho}");

    private static Task<HttpResponseMessage> ChangeMembershipAsync(
        HttpClient client, UsuarioRancho membership, MembershipChange change)
    {
        var url = $"/api/usuario-ranchos/{membership.IdUsuarioRancho}";
        if (change == MembershipChange.Remove)
            return client.ConditionalAsync(HttpMethod.Delete, url, membership.VersionRegistro);

        return client.ConditionalAsync(HttpMethod.Put, url, membership.VersionRegistro, new
        {
            membership.IdUsuario,
            membership.IdRancho,
            Rol = change == MembershipChange.Demote ? "Consulta" : membership.Rol,
            Estado = change == MembershipChange.Deactivate ? "Inactivo" : "Activo",
            FechaBaja = change == MembershipChange.EndByDate ? membership.FechaAlta.AddMinutes(1) : (DateTime?)null
        });
    }

    private static async Task<(HttpResponseMessage First, HttpResponseMessage Second, bool Overlapped)> RunWhileLockedAsync(
        FarmDbContext db, AdministrationLockRequests requests, Func<Task> lockRow,
        Func<Task<HttpResponseMessage>> sendFirst, Func<Task<HttpResponseMessage>> sendSecond)
    {
        Task<HttpResponseMessage> first;
        Task<HttpResponseMessage> second;
        bool overlapped;
        await using (var blocker = await db.Database.BeginTransactionAsync())
        {
            await lockRow();
            first = sendFirst();
            second = sendSecond();
            var ready = await Task.WhenAny(requests.BothStarted, first, second, Task.Delay(TimeSpan.FromSeconds(10)));
            overlapped = ready == requests.BothStarted && !first.IsCompleted && !second.IsCompleted;
            await blocker.RollbackAsync();
        }
        await Task.WhenAll(first, second);
        return (await first, await second, overlapped);
    }

    private static Task<List<Guid>> LockRanchAsync(FarmDbContext db, Guid ranchId) =>
        db.Database.SqlQuery<Guid>(
            $"SELECT `IdRancho` AS `Value` FROM `Rancho` WHERE `IdRancho` = {ranchId.ToString("D")} FOR UPDATE").ToListAsync();

    private static Task<List<Guid>> EffectiveAdminIdsAsync(FarmDbContext db, Guid ranchId) =>
        (from member in db.UsuarioRanchos.AsNoTracking()
         join user in db.Usuarios.AsNoTracking() on member.IdUsuario equals user.IdUsuario
         where member.IdRancho == ranchId && member.Estado == "Activo" && member.FechaBaja == null && user.Estado == "Activo" &&
               (member.Rol == "Admin" || member.Rol == "Administrador" || member.Rol == "Propietario")
         select member.IdUsuario).ToListAsync();

    private static async Task<(Rancho Ranch, (Usuario User, UsuarioRancho Membership) First, (Usuario User, UsuarioRancho Membership) Second)>
        SeedTwoAdminsAsync(FarmDbContext db)
    {
        var first = AddUser(db, "Primera administradora");
        var second = AddUser(db, "Segundo administrador");
        var ranch = AddRanch(db, first, "Rancho compartido");
        var firstMembership = AddMembership(db, first, ranch, "Admin");
        var secondMembership = AddMembership(db, second, ranch, "Administrador");
        await db.SaveChangesAsync();
        return (ranch, (first, firstMembership), (second, secondMembership));
    }

    private static WebApplicationFactory<Program> Observe(FarmBoviApiFactory api, IInterceptor interceptor) =>
        api.WithWebHostBuilder(host => host.ConfigureTestServices(services =>
            services.ConfigureDbContext<FarmDbContext>(options => options.AddInterceptors(interceptor))));

    private static async Task AssertProblemCodeAsync(HttpResponseMessage response, string expectedCode)
    {
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(expectedCode, problem.GetProperty("errorCode").GetString());
    }

    private sealed class AdministrationLockRequests(string table = "Rancho") : DbCommandInterceptor
    {
        private readonly TaskCompletionSource _firstStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _bothStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _count;

        public Task FirstStarted => _firstStarted.Task;
        public Task BothStarted => _bothStarted.Task;

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(DbCommand command,
            CommandEventData eventData, InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
        {
            if (command.CommandText.Contains($"FROM `{table}` WHERE", StringComparison.Ordinal) &&
                command.CommandText.Contains("FOR UPDATE", StringComparison.Ordinal))
            {
                if (Interlocked.Increment(ref _count) == 1)
                    _firstStarted.TrySetResult();
                else
                    _bothStarted.TrySetResult();
            }

            return ValueTask.FromResult(result);
        }
    }

    private sealed class ShortLockWait : DbConnectionInterceptor
    {
        public override async Task ConnectionOpenedAsync(DbConnection connection, ConnectionEndEventData eventData,
            CancellationToken cancellationToken = default)
        {
            await using var command = connection.CreateCommand();
            command.CommandText = "SET SESSION innodb_lock_wait_timeout = 1";
            await command.ExecuteNonQueryAsync(cancellationToken);
        }
    }
}
