using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using Microsoft.EntityFrameworkCore;
using MySql.Data.MySqlClient;
using Xunit;

namespace FarmBovi.Tests;

public sealed partial class MembershipMutationIntegrationTests
{
    [MySqlIntegrationFact]
    public async Task DosProcesosApi_SerializanBajasYDegradacionesYPermitenRestauracionAutorizada()
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("admin_process");
        var runtime = Directory.CreateTempSubdirectory("ganabivi-api-pair-");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.Database.MigrateAsync();
            using var firstApi = new MembershipApiProcess(connection, runtime.FullName);
            using var secondApi = new MembershipApiProcess(connection, runtime.FullName);
            Assert.NotEqual(firstApi.Id, secondApi.Id);
            var endpoints = await Task.WhenAll(firstApi.GetAddressAsync(), secondApi.GetAddressAsync());
            Assert.NotEqual(endpoints[0], endpoints[1]);

            foreach (var change in new[] { MembershipChange.Demote, MembershipChange.Remove, MembershipChange.Deactivate })
            {
                var (ranch, first, second) = await SeedTwoAdminsAsync(db);
                using var firstClient = new HttpClient { BaseAddress = endpoints[0] };
                using var secondClient = new HttpClient { BaseAddress = endpoints[1] };
                await LoginProcessAsync(firstClient, first.User);
                await LoginProcessAsync(secondClient, second.User);

                var pair = await RunProcessPairAsync(db, connection, database, ranch.IdRancho,
                    () => ChangeMembershipAsync(firstClient, first.Membership, change),
                    () => ChangeMembershipAsync(secondClient, second.Membership, change));
                using var firstResult = pair.First;
                using var secondResult = pair.Second;
                var results = new[] { firstResult, secondResult };
                Assert.Single(results, response => response.StatusCode == HttpStatusCode.NoContent);
                var conflict = Assert.Single(results, response => response.StatusCode == HttpStatusCode.Conflict);
                await AssertProblemCodeAsync(conflict, "LAST_ACTIVE_RANCH_ADMIN");

                var remaining = conflict == firstResult ? first : second;
                var reduced = conflict == firstResult ? second : first;
                var remainingClient = conflict == firstResult ? firstClient : secondClient;
                var reducedClient = conflict == firstResult ? secondClient : firstClient;
                Assert.Equal(remaining.User.IdUsuario, Assert.Single(await EffectiveAdminIdsAsync(db, ranch.IdRancho)));

                using var rejected = await ChangeMembershipAsync(reducedClient, remaining.Membership, MembershipChange.Remove);
                Assert.Equal(change == MembershipChange.Demote ? HttpStatusCode.Forbidden : HttpStatusCode.NotFound,
                    rejected.StatusCode);
                using var accountChange = await remainingClient.PutAsJsonAsync($"/api/usuarios/{reduced.User.IdUsuario}",
                    new UsuarioRequest(reduced.User.Nombre, reduced.User.Correo, null, "Inactivo"));
                Assert.Equal(HttpStatusCode.Forbidden, accountChange.StatusCode);
                using var ownProfile = await reducedClient.GetAsync("/api/usuarios/me");
                Assert.Equal(HttpStatusCode.OK, ownProfile.StatusCode);

                if (change == MembershipChange.Demote)
                {
                    using var promotion = await remainingClient.ConditionalAsync(HttpMethod.Put,
                        $"/api/usuario-ranchos/{reduced.Membership.IdUsuarioRancho}", reduced.Membership.VersionRegistro + 1,
                        new { reduced.Membership.IdUsuario, reduced.Membership.IdRancho, Rol = "Admin", Estado = "Activo" });
                    Assert.Equal(HttpStatusCode.NoContent, promotion.StatusCode);
                }
                else
                {
                    var code = await remainingClient.IssueInvitationAsync(ranch.IdRancho, reduced.User.IdUsuario, "Admin");
                    using var restoration = await reducedClient.AcceptInvitationAsync(code);
                    Assert.Equal(HttpStatusCode.OK, restoration.StatusCode);
                }
                Assert.Equal(2, (await EffectiveAdminIdsAsync(db, ranch.IdRancho)).Count);
                using var restoredAccess = await reducedClient.GetAsync($"/api/ranchos/{ranch.IdRancho}");
                Assert.Equal(HttpStatusCode.OK, restoredAccess.StatusCode);
            }

            var (sharedRanch, firstAdmin, secondAdmin) = await SeedTwoAdminsAsync(db);
            using var firstActor = new HttpClient { BaseAddress = endpoints[0] };
            using var secondActor = new HttpClient { BaseAddress = endpoints[1] };
            await LoginProcessAsync(firstActor, firstAdmin.User);
            await LoginProcessAsync(secondActor, secondAdmin.User);
            var crossRevocations = await RunProcessPairAsync(db, connection, database, sharedRanch.IdRancho,
                () => ChangeMembershipAsync(firstActor, secondAdmin.Membership, MembershipChange.Remove),
                () => ChangeMembershipAsync(secondActor, firstAdmin.Membership, MembershipChange.Remove));
            using var firstRevocation = crossRevocations.First;
            using var secondRevocation = crossRevocations.Second;
            var revocations = new[] { firstRevocation, secondRevocation };
            var completed = Assert.Single(revocations, response => response.StatusCode == HttpStatusCode.NoContent);
            Assert.Single(revocations, response => response.StatusCode == HttpStatusCode.Forbidden);
            var actingAdmin = completed == firstRevocation ? firstAdmin.User : secondAdmin.User;
            Assert.Equal(actingAdmin.IdUsuario, Assert.Single(await EffectiveAdminIdsAsync(db, sharedRanch.IdRancho)));
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
            runtime.Delete(recursive: true);
        }
    }

    private static async Task<(HttpResponseMessage First, HttpResponseMessage Second)> RunProcessPairAsync(
        FarmDbContext db, string connection, string database, Guid ranchId,
        Func<Task<HttpResponseMessage>> sendFirst, Func<Task<HttpResponseMessage>> sendSecond)
    {
        Task<HttpResponseMessage> firstChange;
        Task<HttpResponseMessage> secondChange;
        await using (var blocker = await db.Database.BeginTransactionAsync())
        {
            await LockRanchAsync(db, ranchId);
            firstChange = sendFirst();
            secondChange = sendSecond();
            try
            {
                await WaitForCompetingStatementsAsync(connection, database, firstChange, secondChange);
            }
            finally
            {
                await blocker.RollbackAsync();
            }
        }
        await Task.WhenAll(firstChange, secondChange);
        return (await firstChange, await secondChange);
    }

    private static async Task LoginProcessAsync(HttpClient client, Usuario user)
    {
        using var response = await client.PostAsJsonAsync("/api/auth/login",
            new { correo = user.Correo, contrasena = Password, idDispositivo = Guid.NewGuid().ToString("N") });
        response.EnsureSuccessStatusCode();
        var login = await response.Content.ReadFromJsonAsync<LoginResponse>();
        Assert.NotNull(login);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", login.Token);
    }

    private static async Task WaitForCompetingStatementsAsync(
        string connection, string database, Task first, Task second)
    {
        await using var monitor = new MySqlConnection(connection);
        await monitor.OpenAsync();
        await using var statement = monitor.CreateCommand();
        statement.CommandText = """
            SELECT COUNT(*) FROM information_schema.PROCESSLIST
            WHERE DB = @database AND ID <> CONNECTION_ID() AND INFO LIKE '%FOR UPDATE%'
            """;
        statement.Parameters.AddWithValue("@database", database);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (Convert.ToInt32(await statement.ExecuteScalarAsync(timeout.Token)) < 2)
        {
            Assert.False(first.IsCompleted || second.IsCompleted, "Ambas solicitudes deben esperar el bloqueo en la base.");
            await Task.Delay(25, timeout.Token);
        }
    }

    private sealed class MembershipApiProcess : IDisposable
    {
        private readonly Process _process;
        private readonly ConcurrentQueue<string> _logs = new();
        private readonly TaskCompletionSource<Uri> _address = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public int Id => _process.Id;

        public MembershipApiProcess(string connection, string runtime)
        {
            var info = new ProcessStartInfo("dotnet")
            {
                WorkingDirectory = AppContext.BaseDirectory,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            info.ArgumentList.Add(typeof(Program).Assembly.Location);
            info.Environment["ASPNETCORE_ENVIRONMENT"] = "Testing";
            info.Environment["ASPNETCORE_URLS"] = "http://127.0.0.1:0";
            info.Environment["ConnectionStrings__GanaBivi"] = connection;
            info.Environment["Jwt__SigningKey"] = FarmBoviApiFactory.SigningKey;
            info.Environment["Jwt__Issuer"] = FarmBoviApiFactory.Issuer;
            info.Environment["Jwt__Audience"] = FarmBoviApiFactory.Audience;
            info.Environment["LocalStorage__KeyRingPath"] = Path.Combine(runtime, "keys");
            info.Environment["MediaStorage__PrivateRootPath"] = Path.Combine(runtime, "media");
            _process = new Process { StartInfo = info, EnableRaisingEvents = true };
            _process.Exited += (_, _) => _address.TrySetException(new InvalidOperationException("La API terminó durante el arranque."));
            _process.OutputDataReceived += (_, eventArgs) =>
            {
                const string prefix = "Now listening on: ";
                if (eventArgs.Data is not { } line) return;
                Record(line);
                var start = line.IndexOf(prefix, StringComparison.Ordinal);
                if (start >= 0 && Uri.TryCreate(line[(start + prefix.Length)..].Trim(), UriKind.Absolute, out var uri))
                    _address.TrySetResult(uri);
            };
            _process.ErrorDataReceived += (_, eventArgs) => { if (eventArgs.Data is { } line) Record(line); };
            _process.Start();
            _process.BeginOutputReadLine();
            _process.BeginErrorReadLine();
        }

        private void Record(string line)
        {
            _logs.Enqueue(line);
            while (_logs.Count > 40) _logs.TryDequeue(out _);
        }

        public async Task<Uri> GetAddressAsync()
        {
            try { return await _address.Task.WaitAsync(TimeSpan.FromSeconds(30)); }
            catch (Exception error)
            {
                throw new InvalidOperationException(string.Join(Environment.NewLine, _logs), error);
            }
        }

        public void Dispose()
        {
            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true);
                _process.WaitForExit(5000);
            }
            _process.Dispose();
        }
    }
}
