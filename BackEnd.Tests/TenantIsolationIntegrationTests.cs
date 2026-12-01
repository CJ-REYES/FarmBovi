using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Migrations;
using FarmBovi.Api.Models;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using MySql.Data.MySqlClient;
using Xunit;

namespace FarmBovi.Tests;

[Collection("MySqlIntegration")]
public sealed class TenantIsolationIntegrationTests
{
    private const string Password = "PruebaAislamiento123!";
    private const string BeforeGlobalEarTags = "20261129070643_HardenDatabaseIntegrityAndAudit";
    private const string GlobalEarTags = "20261129224724_EnforceGlobalAnimalEarTag";
    private const string ReservedEarTags = "20261129232000_ReservePurgedAnimalEarTags";

    [MySqlIntegrationFact]
    public async Task EscrituraConCookie_RechazaCambioDeCuentaAntesDePersistir()
    {
        await WithTenantsAsync(async world =>
        {
            using var client = world.Api.CreateClient(new WebApplicationFactoryClientOptions
            {
                BaseAddress = new Uri("https://localhost")
            });
            using var login = await client.PostAsJsonAsync("/api/auth/login", new
            {
                correo = world.OwnerB.Correo,
                contrasena = Password,
                idDispositivo = "expected-account"
            });
            Assert.Equal(HttpStatusCode.OK, login.StatusCode);
            var id = Guid.NewGuid();
            using var write = new HttpRequestMessage(HttpMethod.Post, "/api/animales");
            write.Headers.Add("Origin", "https://localhost");
            write.Headers.Add("X-Expected-User-Id", world.OwnerA.IdUsuario.ToString());
            write.Content = JsonContent.Create(AnimalPayload(world.RanchB, id, "B-CONTEXT"));
            using var rejected = await client.SendAsync(write);
            Assert.Equal(HttpStatusCode.Unauthorized, rejected.StatusCode);
            using var problem = JsonDocument.Parse(await rejected.Content.ReadAsStringAsync());
            Assert.Equal("AUTH_ACCOUNT_CHANGED", problem.RootElement.GetProperty("errorCode").GetString());
            Assert.False(await world.Db.Animales.AnyAsync(animal => animal.IdAnimal == id));
        });
    }

    [MySqlIntegrationFact]
    public async Task JwtLegado_ExigeQueLaCuentaSigaActivaEnTodasLasRutasProtegidas()
    {
        await WithTenantsAsync(async world =>
        {
            using var legacy = world.Api.CreateClient();
            legacy.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue(
                "Bearer", FarmBoviApiFactory.CreateToken(world.OwnerA.IdUsuario));
            using var active = await legacy.GetAsync("/api/auth/security-events");
            Assert.Equal(HttpStatusCode.OK, active.StatusCode);

            world.OwnerA.Estado = "Inactivo";
            await world.Db.SaveChangesAsync();
            foreach (var route in new[] { "/api/auth/security-events", "/api/auth/sessions", "/api/ranchos" })
            {
                using var inactive = await legacy.GetAsync(route);
                Assert.Equal(HttpStatusCode.Unauthorized, inactive.StatusCode);
                using var problem = JsonDocument.Parse(await inactive.Content.ReadAsStringAsync());
                Assert.Equal("AUTH_ACCOUNT_INACTIVE", problem.RootElement.GetProperty("errorCode").GetString());
            }
        });
    }

    [MySqlIntegrationFact]
    public async Task SesionCookieHttpOnly_NoExponeCredencialesYExigeOrigenEnEscrituras()
    {
        await WithTenantsAsync(async world =>
        {
            using var cookieClient = world.Api.CreateClient(new WebApplicationFactoryClientOptions
            {
                BaseAddress = new Uri("https://localhost")
            });
            using var login = await cookieClient.PostAsJsonAsync("/api/auth/login",
                new { correo = world.OwnerA.Correo, contrasena = Password, idDispositivo = "cookie-session" });
            Assert.Equal(HttpStatusCode.OK, login.StatusCode);
            Assert.True(login.Headers.CacheControl?.NoStore);
            var cookie = Assert.Single(login.Headers.GetValues("Set-Cookie"));
            Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("secure", cookie, StringComparison.OrdinalIgnoreCase);
            var credentials = (await login.Content.ReadFromJsonAsync<LoginResponse>())!;

            using var session = await cookieClient.GetAsync("/api/auth/session");
            Assert.Equal(HttpStatusCode.OK, session.StatusCode);
            Assert.True(session.Headers.CacheControl?.NoStore);
            var sessionBody = await session.Content.ReadAsStringAsync();
            Assert.DoesNotContain(credentials.Token, sessionBody, StringComparison.Ordinal);
            Assert.DoesNotContain(credentials.RefreshToken!, sessionBody, StringComparison.Ordinal);
            using var sessionJson = JsonDocument.Parse(sessionBody);
            Assert.False(sessionJson.RootElement.TryGetProperty("token", out _));
            Assert.Equal(world.OwnerA.IdUsuario, sessionJson.RootElement.GetProperty("idUsuario").GetGuid());

            using var bearer = world.Api.CreateClient();
            bearer.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", credentials.Token);
            using var bearerRead = await bearer.GetAsync("/api/ranchos");
            Assert.Equal(HttpStatusCode.OK, bearerRead.StatusCode);
            var lotName = $"Lote de sesión {Guid.NewGuid():N}";

            async Task<HttpResponseMessage> CreateLotAsync(HttpClient client, params string[] origins)
            {
                using var request = new HttpRequestMessage(HttpMethod.Post, "/api/lotes")
                {
                    Content = JsonContent.Create(new { idRancho = world.RanchA.IdRancho, nombre = lotName, estado = "Activo" })
                };
                if (origins.Length > 0)
                    request.Headers.Add("Origin", origins);
                return await client.SendAsync(request);
            }

            string[][] invalidOrigins = [[], ["null"], ["https://unapproved.example"], ["https://localhost", "https://unapproved.example"]];
            foreach (var origins in invalidOrigins)
            {
                using var denied = await CreateLotAsync(cookieClient, origins);
                Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
                using var problem = JsonDocument.Parse(await denied.Content.ReadAsStringAsync());
                Assert.Equal("AUTH_CSRF_ORIGIN_MISMATCH", problem.RootElement.GetProperty("errorCode").GetString());
            }
            Assert.False(await world.Db.Lotes.AnyAsync(lot => lot.Nombre == lotName));

            using var created = await CreateLotAsync(cookieClient, "https://localhost");
            Assert.Equal(HttpStatusCode.Created, created.StatusCode);
            var persisted = await world.Db.Lotes.AsNoTracking().SingleAsync(lot => lot.Nombre == lotName);
            Assert.Equal(world.OwnerA.IdUsuario, persisted.IdAutor);
            Assert.Equal(world.RanchA.IdRancho, persisted.IdRancho);

            using var revalidated = await bearer.PostAsJsonAsync("/api/auth/revalidate", new { idDispositivo = "cookie-session" });
            Assert.Equal(HttpStatusCode.OK, revalidated.StatusCode);

            using var logout = new HttpRequestMessage(HttpMethod.Post, "/api/auth/logout");
            logout.Headers.Add("Origin", "http://localhost:5173");
            using var loggedOut = await cookieClient.SendAsync(logout);
            Assert.Equal(HttpStatusCode.OK, loggedOut.StatusCode);
            Assert.True(loggedOut.Headers.CacheControl?.NoStore);
            var sessionId = credentials.IdSesion;
            Assert.Equal("Revocada", await world.Db.SesionesDispositivo.AsNoTracking()
                .Where(deviceSession => deviceSession.IdSesion == sessionId)
                .Select(deviceSession => deviceSession.Estado)
                .SingleAsync());
            using var revoked = await bearer.GetAsync("/api/auth/session");
            Assert.Equal(HttpStatusCode.Unauthorized, revoked.StatusCode);
        });
    }

    [MySqlIntegrationFact]
    public async Task AreteReservado_ImpideReutilizarTrasLaPurgaPorRestSyncYSql()
    {
        await WithTenantsAsync(async world =>
        {
            await world.Db.Database.ExecuteSqlRawAsync("INSERT INTO `AreteReservado` (`Arete`) VALUES ('TEN-A')");
            await world.Db.Database.ExecuteSqlInterpolatedAsync(
                $"DELETE FROM `Animal` WHERE `IdAnimal` = {world.AnimalA.IdAnimal}");

            using var owner = await world.LoginAsync(world.OwnerB, "reserved-tag-b");
            var attemptedId = Guid.NewGuid();
            using var rest = await owner.PostAsJsonAsync("/api/animales", AnimalPayload(world.RanchB, attemptedId, " ten-a "));
            await AssertEarTagUnavailableAsync(rest);

            using var push = await owner.PostAsJsonAsync("/api/sync/operaciones",
                NewOperation(world.RanchB, "reserved-tag-b", "Animal", attemptedId,
                    AnimalPayload(world.RanchB, attemptedId, "TEN-A")));
            await AssertEarTagUnavailableAsync(push);

            var sql = await Assert.ThrowsAsync<MySqlException>(() => world.Db.Database.ExecuteSqlInterpolatedAsync(
                $"UPDATE `Animal` SET `Arete` = ' Ten-A ' WHERE `IdAnimal` = {world.AnimalB.IdAnimal}"));
            Assert.Equal(1644, sql.Number);
            Assert.Equal("EAR_TAG_RESERVED", sql.Message);
            Assert.False(await world.Db.Animales.AnyAsync(animal => animal.IdAnimal == attemptedId));
            Assert.Equal(1, await world.Db.Animales.CountAsync());
        });
    }

    [MySqlIntegrationFact]
    public async Task AreteGlobal_AltasConcurrentesEntreRestYSyncPersistenUnSoloBovino()
    {
        await WithTenantsAsync(async world =>
        {
            using var ownerA = await world.LoginAsync(world.OwnerA, "tag-owner-a");
            using var ownerB = await world.LoginAsync(world.OwnerB, "tag-owner-b");
            var animalA = Guid.NewGuid();
            var animalB = Guid.NewGuid();
            var push = NewOperation(world.RanchB, "tag-owner-b", "Animal", animalB,
                AnimalPayload(world.RanchB, animalB, "000e-701"));

            var pending = await Task.WhenAll(
                ownerA.PostAsJsonAsync("/api/animales", AnimalPayload(world.RanchA, animalA, " 000E-701 ")),
                ownerB.PostAsJsonAsync("/api/sync/operaciones", push));
            using var restResponse = pending[0];
            using var syncResponse = pending[1];
            Assert.Single(pending, response => response.StatusCode == HttpStatusCode.Created);
            var rejected = Assert.Single(pending, response => response.StatusCode == HttpStatusCode.Conflict);
            await AssertEarTagUnavailableAsync(rejected);

            var saved = await world.Db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == animalA || a.IdAnimal == animalB);
            Assert.Equal("000E-701", saved.Arete, ignoreCase: true);
            Assert.Equal(restResponse == rejected ? animalB : animalA, saved.IdAnimal);
            Assert.Equal(syncResponse == rejected ? 0 : 1,
                await world.Db.RegistrosSyncServidor.CountAsync(record => record.IdOperacion == push.IdOperacion));
        });
    }

    [MySqlIntegrationFact]
    public async Task AreteGlobal_LaBajaReservaAreteYRestYSyncRechazanCambiosSinDatosAjenos()
    {
        await WithTenantsAsync(async world =>
        {
            using var ownerA = await world.LoginAsync(world.OwnerA, "tag-active-a");
            using var ownerB = await world.LoginAsync(world.OwnerB, "tag-deleted-b");
            using var rejectedWhileActive = await ownerA.PutAsJsonAsync($"/api/animales/{world.AnimalA.IdAnimal}",
                AnimalPayload(world.RanchA, world.AnimalA.IdAnimal, " ten-b "));

            using var deleted = await ownerB.DeleteAsync($"/api/animales/{world.AnimalB.IdAnimal}");
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);

            using var rejectedAfterDelete = await ownerA.PostAsJsonAsync("/api/animales",
                AnimalPayload(world.RanchA, Guid.NewGuid(), "ten-b"));
            var activeConflict = await AssertEarTagUnavailableAsync(rejectedWhileActive);
            var deletedConflict = await AssertEarTagUnavailableAsync(rejectedAfterDelete);
            Assert.Equal(activeConflict.GetProperty("title").GetString(), deletedConflict.GetProperty("title").GetString());

            using var rejectedPush = await ownerA.PostAsJsonAsync("/api/sync/operaciones",
                NewOperation(world.RanchA, "tag-active-a", "Animal", world.AnimalA.IdAnimal, new { arete = " ten-b " }, "Actualizar"));
            var issue = await AssertEarTagUnavailableAsync(rejectedPush);
            Assert.Equal("arete", issue.GetProperty("campo").GetString());
            Assert.False(issue.TryGetProperty("versionServidor", out _));
            Assert.False(issue.TryGetProperty("idExistente", out _));

            var unchanged = await world.Db.Animales.AsNoTracking().SingleAsync(animal => animal.IdAnimal == world.AnimalA.IdAnimal);
            Assert.Equal("TEN-A", unchanged.Arete);
            Assert.Equal(1, unchanged.VersionRegistro);
            Assert.Equal(2, await world.Db.Animales.CountAsync());
        });
    }

    [MySqlIntegrationFact]
    public async Task AreteGlobal_MigracionBloqueaDuplicadosHistoricosSinCambiarDatosNiIndiceAnterior()
    {
        await WithTenantsAsync(async world =>
        {
            var migrator = world.Db.GetService<IMigrator>();
            await migrator.MigrateAsync(BeforeGlobalEarTags);
            await world.Db.Database.ExecuteSqlInterpolatedAsync(
                $"UPDATE `Animal` SET `Arete` = ' TÉN-a ', `EliminadoEn` = UTC_TIMESTAMP() WHERE `IdAnimal` = {world.AnimalB.IdAnimal}");

            var (preflight, privateOutput) = await RunMigrationCommandAsync(world.Db, "--preflight-ear-tags");
            Assert.Equal(2, preflight);
            Assert.Contains("grupos duplicados=1, bovinos en grupos=2", privateOutput);
            Assert.DoesNotContain(world.AnimalA.IdAnimal.ToString(), privateOutput, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("TÉN-a", privateOutput, StringComparison.OrdinalIgnoreCase);
            var (details, reviewOutput) = await RunMigrationCommandAsync(world.Db, "--preflight-ear-tags", "--details");
            Assert.Equal(2, details);
            Assert.Contains(world.AnimalA.IdAnimal.ToString(), reviewOutput, StringComparison.OrdinalIgnoreCase);
            Assert.Contains(world.AnimalB.IdAnimal.ToString(), reviewOutput, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(2, (await RunMigrationCommandAsync(world.Db, "--migrate-database")).ExitCode);

            var collision = await Assert.ThrowsAsync<MySqlException>(() => migrator.MigrateAsync());
            // MariaDB puede rechazar el ALTER de una tabla referenciada con 1834 cuando el nuevo índice encuentra duplicados.
            Assert.Contains(collision.Number, new[] { 1062, 1834 });
            Assert.DoesNotContain(GlobalEarTags, await world.Db.Database.GetAppliedMigrationsAsync());
            var retained = await world.Db.Database.SqlQueryRaw<string>("SELECT `Arete` AS `Value` FROM `Animal` ORDER BY `Arete`").ToListAsync();
            Assert.Equal(2, retained.Count);
            Assert.Contains(" TÉN-a ", retained);
            Assert.Contains("TEN-A", retained);
            var index = await world.Db.Database.SqlQueryRaw<string>(
                "SELECT DISTINCT INDEX_NAME AS `Value` FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Animal' AND INDEX_NAME IN ('IX_Animal_IdRancho_Arete', 'IX_Animal_AreteNormalizado')").SingleAsync();
            Assert.Equal("IX_Animal_IdRancho_Arete", index);

            await world.Db.Database.ExecuteSqlInterpolatedAsync(
                $"UPDATE `Animal` SET `Arete` = 'TEN-B' WHERE `IdAnimal` = {world.AnimalB.IdAnimal}");
            Assert.Equal(0, (await RunMigrationCommandAsync(world.Db, "--migrate-database")).ExitCode);
            Assert.Equal(2, await world.Db.Animales.CountAsync());
            Assert.Contains(ReservedEarTags, await world.Db.Database.GetAppliedMigrationsAsync());

            var databaseRejection = await Assert.ThrowsAsync<MySqlException>(() =>
                world.Db.Database.ExecuteSqlInterpolatedAsync(
                    $"UPDATE `Animal` SET `Arete` = ' ten-a ' WHERE `IdAnimal` = {world.AnimalB.IdAnimal}"));
            Assert.Equal(1062, databaseRejection.Number);
            Assert.Equal("TEN-B", await world.Db.Animales.AsNoTracking().Where(a => a.IdAnimal == world.AnimalB.IdAnimal)
                .Select(a => a.Arete).SingleAsync());
        });
    }

    [MySqlIntegrationFact]
    public async Task Migrador_InstalaEnBaseVaciaYReejecutaConElMismoHistorial()
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("ear_deploy_empty");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            Assert.Equal(0, (await RunMigrationCommandAsync(db, "--migrate-database")).ExitCode);
            var applied = (await db.Database.GetAppliedMigrationsAsync()).ToArray();
            Assert.Equal(db.Database.GetMigrations(), applied);
            Assert.Contains(GlobalEarTags, applied);
            Assert.Contains(ReservedEarTags, applied);
            Assert.Equal(0, (await RunMigrationCommandAsync(db, "--migrate-database")).ExitCode);
            Assert.Equal(applied, await db.Database.GetAppliedMigrationsAsync());

            await db.GetService<IMigrator>().MigrateAsync(GlobalEarTags);
            // El ALTER ya se confirmó y el proceso se interrumpió antes de que EF anotara el historial.
            await db.Database.ExecuteSqlInterpolatedAsync(
                $"DELETE FROM `__EFMigrationsHistory` WHERE MigrationId = {GlobalEarTags}");
            var recovered = await RunMigrationCommandAsync(db, "--migrate-database");
            Assert.Equal(0, recovered.ExitCode);
            Assert.Contains("Historial del índice global recuperado", recovered.Output);
            Assert.Equal(applied, await db.Database.GetAppliedMigrationsAsync());
            Assert.Equal(0, await db.Animales.CountAsync());
            Assert.Equal(0, await db.Usuarios.CountAsync());
            Assert.Equal(0, await db.Ranchos.CountAsync());
            Assert.Equal(0, (await db.Database.SqlQueryRaw<int>("SELECT COUNT(*) AS Value FROM AreteReservado").ToListAsync()).Single());
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    [MySqlIntegrationFact]
    public async Task Migrador_RecuperaTablaSinTriggersYConservaLasReservasDespuesDeReejecutar()
    {
        await WithTenantsAsync(async world =>
        {
            var db = world.Db;
            await db.GetService<IMigrator>().MigrateAsync(GlobalEarTags);
            await db.Database.ExecuteSqlRawAsync("""
                CREATE TABLE AreteReservado (
                    Arete varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL PRIMARY KEY
                ) ENGINE=InnoDB;
                """);
            await db.Database.ExecuteSqlRawAsync("INSERT INTO AreteReservado (Arete) VALUES ('000Á-7'), ('ten-a')");
            var (preflight, review) = await RunMigrationCommandAsync(db, "--preflight-ear-tags", "--details");
            Assert.Equal(2, preflight);
            Assert.Contains("coincidencias con reservas=1", review);
            Assert.Contains(world.AnimalA.IdAnimal.ToString(), review, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(2, (await RunMigrationCommandAsync(db, "--migrate-database")).ExitCode);
            Assert.Contains(GlobalEarTags, await db.Database.GetAppliedMigrationsAsync());
            Assert.DoesNotContain(ReservedEarTags, await db.Database.GetAppliedMigrationsAsync());
            Assert.Equal(2, (await db.Database.SqlQueryRaw<int>("SELECT COUNT(*) AS Value FROM AreteReservado").ToListAsync()).Single());
            Assert.Equal(2, await db.Animales.CountAsync());

            // El propietario corrige el caso sintético. El migrador jamás modifica reservas ni bovinos.
            await db.Database.ExecuteSqlRawAsync("DELETE FROM AreteReservado WHERE Arete = 'ten-a'");
            var recovered = await RunMigrationCommandAsync(db, "--migrate-database");
            Assert.Equal(0, recovered.ExitCode);
            Assert.Contains("Migración de reservas recuperada", recovered.Output);
            var history = (await db.Database.GetAppliedMigrationsAsync()).ToArray();
            Assert.Equal(db.Database.GetMigrations(), history);
            Assert.Equal(0, (await RunMigrationCommandAsync(db, "--migrate-database")).ExitCode);

            // Simular el fallo en la fecha de esta migración, antes de aplicar cambios posteriores.
            await db.GetService<IMigrator>().MigrateAsync(ReservedEarTags);
            await db.Database.ExecuteSqlRawAsync("DROP TRIGGER TR_Animal_AreteReservado_Update");
            await db.Database.ExecuteSqlInterpolatedAsync(
                $"DELETE FROM `__EFMigrationsHistory` WHERE MigrationId = {ReservedEarTags}");
            Assert.Equal(0, (await RunMigrationCommandAsync(db, "--migrate-database")).ExitCode);
            Assert.Equal(history, await db.Database.GetAppliedMigrationsAsync());
            Assert.Equal(new[] { "000Á-7" }, await db.Database.SqlQueryRaw<string>(
                "SELECT Arete AS Value FROM AreteReservado").ToListAsync());
            var animals = await db.Animales.AsNoTracking().ToDictionaryAsync(animal => animal.IdAnimal, animal => animal.Arete);
            Assert.Equal(2, animals.Count);
            Assert.Equal("TEN-A", animals[world.AnimalA.IdAnimal]);
            Assert.Equal("TEN-B", animals[world.AnimalB.IdAnimal]);

            var sql = await Assert.ThrowsAsync<MySqlException>(() => db.Database.ExecuteSqlInterpolatedAsync(
                $"UPDATE Animal SET Arete = ' 000a-7 ' WHERE IdAnimal = {world.AnimalA.IdAnimal}"));
            Assert.Equal(1644, sql.Number);
            Assert.Equal("EAR_TAG_RESERVED", sql.Message);
            var reuse = NewAnimal("000a-7", world.RanchA, world.OwnerA);
            db.Animales.Add(reuse);
            var rejectedInsert = await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
            sql = Assert.IsType<MySqlException>(rejectedInsert.InnerException);
            Assert.Equal(1644, sql.Number);
            Assert.Equal("EAR_TAG_RESERVED", sql.Message);
            Assert.False(await db.Animales.AsNoTracking().AnyAsync(animal => animal.IdAnimal == reuse.IdAnimal));
        });
    }

    [MySqlIntegrationFact]
    public async Task Migrador_RechazaDefinicionesIncompatiblesAunqueSusNombresCoincidan()
    {
        await WithTenantsAsync(async world =>
        {
            var db = world.Db;
            await db.Database.ExecuteSqlRawAsync("DROP TRIGGER TR_Animal_AreteReservado_Insert");
            Assert.Equal(1, (await RunMigrationCommandAsync(db, "--migrate-database")).ExitCode);
            await db.Database.ExecuteSqlRawAsync("""
                CREATE TRIGGER TR_Animal_AreteReservado_Insert BEFORE INSERT ON Animal
                FOR EACH ROW SET NEW.Arete = NEW.Arete;
                """);
            var rejected = await RunMigrationCommandAsync(db, "--migrate-database");
            Assert.Equal(1, rejected.ExitCode);
            Assert.Contains("trigger TR_Animal_AreteReservado_Insert", rejected.Output);

            await db.Database.ExecuteSqlRawAsync("DROP TRIGGER TR_Animal_AreteReservado_Insert");
            await db.Database.ExecuteSqlRawAsync("""
                ALTER TABLE AreteReservado MODIFY Arete varchar(49)
                    CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL;
                """);
            rejected = await RunMigrationCommandAsync(db, "--migrate-database");
            Assert.Equal(1, rejected.ExitCode);
            Assert.Contains("AreteReservado tiene una definición incompatible", rejected.Output);

            await db.Database.ExecuteSqlRawAsync("""
                ALTER TABLE Animal DROP INDEX IX_Animal_AreteNormalizado,
                    ADD UNIQUE INDEX IX_Animal_AreteNormalizado (AreteNormalizado(10));
                """);
            rejected = await RunMigrationCommandAsync(db, "--migrate-database");
            Assert.Equal(1, rejected.ExitCode);
            Assert.Contains("índice global de aretes tiene una definición incompatible", rejected.Output);
            Assert.Contains(ReservedEarTags, await db.Database.GetAppliedMigrationsAsync());
            Assert.Equal(2, await db.Animales.CountAsync());
        });
    }

    [MySqlIntegrationFact]
    public async Task Preflight_RechazaPermisosParcialesAunqueElCatalogoOculteLasTablas()
    {
        await WithTenantsAsync(async world =>
        {
            var db = world.Db;
            var database = db.Database.GetDbConnection().Database;
            var account = $"ear_reader_{Guid.NewGuid():N}"[..28];
            var target = $"`{account}`@`%`";
            var create = $"CREATE USER {target} IDENTIFIED BY '{Password}'";
            await db.Database.ExecuteSqlRawAsync(create);
            try
            {
                await db.Database.ExecuteSqlRawAsync("INSERT INTO AreteReservado (Arete) VALUES ('TEN-A')");
                var connection = new MySqlConnectionStringBuilder(db.Database.GetConnectionString())
                {
                    UserID = account, Password = Password, Pooling = false
                };
                var grant = $"GRANT SELECT ON `{database}`.Rancho TO {target}";
                await db.Database.ExecuteSqlRawAsync(grant);
                await using var limited = MySqlTestHelper.CreateContext(connection.ConnectionString);
                Assert.Equal(1, (await RunMigrationCommandAsync(limited, "--preflight-ear-tags")).ExitCode);

                grant = $"GRANT SELECT ON `{database}`.Animal TO {target}";
                await db.Database.ExecuteSqlRawAsync(grant);
                Assert.Equal(1, (await RunMigrationCommandAsync(limited, "--preflight-ear-tags")).ExitCode);

                grant = $"GRANT SELECT ON `{database}`.AreteReservado TO {target}";
                await db.Database.ExecuteSqlRawAsync(grant);
                var (exitCode, output) = await RunMigrationCommandAsync(limited, "--preflight-ear-tags");
                Assert.Equal(2, exitCode);
                Assert.Contains("coincidencias con reservas=1", output);
                Assert.Equal(2, await db.Animales.CountAsync());
            }
            finally
            {
                var drop = $"DROP USER {target}";
                await db.Database.ExecuteSqlRawAsync(drop);
            }
        });
    }

    [MySqlIntegrationFact]
    public async Task Migrador_NoRegistraUnTriggerInoperanteConElCuerpoEsperado()
    {
        await WithTenantsAsync(async world =>
        {
            var db = world.Db;
            await db.GetService<IMigrator>().MigrateAsync(ReservedEarTags);
            var database = db.Database.GetDbConnection().Database;
            var account = $"ear_definer_{Guid.NewGuid():N}"[..28];
            var target = $"`{account}`@`%`";
            var create = $"CREATE USER {target} IDENTIFIED BY '{Password}'";
            await db.Database.ExecuteSqlRawAsync(create);
            try
            {
                var grant = $"GRANT TRIGGER, SELECT ON `{database}`.Animal TO {target}";
                await db.Database.ExecuteSqlRawAsync(grant);
                await db.Database.ExecuteSqlRawAsync("INSERT INTO AreteReservado (Arete) VALUES ('KEEP-000')");
                await db.Database.ExecuteSqlRawAsync("DROP TRIGGER TR_Animal_AreteReservado_Update");
                await db.Database.ExecuteSqlInterpolatedAsync(
                    $"DELETE FROM `__EFMigrationsHistory` WHERE MigrationId = {ReservedEarTags}");
                var trigger = ReservePurgedAnimalEarTags.CreateAnimalGuard(
                    ReservePurgedAnimalEarTags.UpdateTrigger, "UPDATE")
                    .Replace("CREATE TRIGGER", $"CREATE DEFINER={target} TRIGGER", StringComparison.Ordinal);
                await db.Database.ExecuteSqlRawAsync(trigger);

                var before = (await db.Database.GetAppliedMigrationsAsync()).ToArray();
                var (exitCode, output) = await RunMigrationCommandAsync(db, "--migrate-database");
                Assert.Equal(1, exitCode);
                Assert.Contains("Falló la prueba operativa", output);
                Assert.Equal(before, await db.Database.GetAppliedMigrationsAsync());
                Assert.Equal(new[] { "KEEP-000" }, await db.Database.SqlQueryRaw<string>(
                    "SELECT Arete AS Value FROM AreteReservado").ToListAsync());
                Assert.Equal(2, await db.Animales.CountAsync());
                Assert.Equal(4, await db.Usuarios.CountAsync());
                Assert.Equal(2, await db.Ranchos.CountAsync());
            }
            finally
            {
                await db.Database.ExecuteSqlRawAsync("DROP TRIGGER IF EXISTS TR_Animal_AreteReservado_Update");
                var drop = $"DROP USER {target}";
                await db.Database.ExecuteSqlRawAsync(drop);
            }
        });
    }

    [MySqlIntegrationFact]
    public async Task AreteGlobal_ReconoceReenviosRestEscritosConLaNormalizacionAnterior()
    {
        await WithTenantsAsync(async world =>
        {
            using var owner = await world.LoginAsync(world.OwnerA, "legacy-ear-replay");
            var seed = world.AnimalA;
            var payload = new AnimalCreateDto
            {
                IdAnimal = seed.IdAnimal,
                IdRancho = seed.IdRancho,
                Arete = "\tTEN-A\u00a0",
                Raza = seed.Raza,
                Sexo = seed.Sexo,
                FechaIngreso = seed.FechaIngreso,
                Procedencia = seed.Procedencia,
                Estado = seed.Estado
            };
            // El SHA anterior almacenaba TEN-A al recibir esta misma solicitud.
            using var replay = await owner.PostAsJsonAsync("/api/animales", payload);
            Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
            payload.Arete = "\tOTHER\u00a0";
            using var mismatch = await owner.PostAsJsonAsync("/api/animales", payload);
            Assert.Equal(HttpStatusCode.Conflict, mismatch.StatusCode);

            var saved = await world.Db.Animales.AsNoTracking().SingleAsync(animal => animal.IdAnimal == seed.IdAnimal);
            Assert.Equal("TEN-A", saved.Arete);
            Assert.Equal(1, saved.VersionRegistro);
            Assert.Equal(2, await world.Db.Animales.CountAsync());
        });
    }

    [MySqlIntegrationFact]
    public async Task AreteGlobal_ConservaTextoYExpedienteAlEditarSinCambiarAreteYTrasladar()
    {
        await WithTenantsAsync(async world =>
        {
            var db = world.Db;
            db.UsuarioRanchos.Add(Member(world.OwnerA, world.RanchB, "Admin"));
            await db.SaveChangesAsync();
            using var owner = await world.LoginAsync(world.OwnerA, "ear-edit-transfer");
            var id = Guid.NewGuid();
            var tag = "000-\t" + string.Concat(Enumerable.Repeat("🐄", 45));
            using var created = await owner.PostAsJsonAsync("/api/animales", AnimalPayload(world.RanchA, id, $" {tag} "));
            Assert.Equal(HttpStatusCode.Created, created.StatusCode);

            using var updated = await owner.PutAsJsonAsync($"/api/animales/{id}", AnimalPayload(world.RanchA, id, tag));
            Assert.Equal(HttpStatusCode.NoContent, updated.StatusCode);
            var beforeTransfer = await db.Animales.AsNoTracking().SingleAsync(animal => animal.IdAnimal == id);
            Assert.Equal(tag, beforeTransfer.Arete);
            Assert.Equal(2, beforeTransfer.VersionRegistro);

            var rejectedId = Guid.NewGuid();
            var overLimit = NewOperation(world.RanchB, "ear-edit-transfer", "Animal", rejectedId,
                AnimalPayload(world.RanchB, rejectedId, tag + "A"));
            using var invalid = await owner.PostAsJsonAsync("/api/sync/operaciones", overLimit);
            Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
            Assert.False(await db.RegistrosSyncServidor.AnyAsync(receipt => receipt.IdOperacion == overLimit.IdOperacion));

            using var transferred = await owner.PostAsJsonAsync("/api/movimientos-animales/traslado-rancho/animal",
                new { idAnimal = id, idRanchoDestino = world.RanchB.IdRancho, motivo = "Cambio de rancho" });
            Assert.Equal(HttpStatusCode.OK, transferred.StatusCode);
            var persisted = await db.Animales.AsNoTracking().SingleAsync(animal => animal.Arete == tag);
            Assert.Equal(id, persisted.IdAnimal);
            Assert.Equal(tag, persisted.Arete);
            Assert.Equal(world.RanchB.IdRancho, persisted.IdRancho);
            Assert.Equal(3, persisted.VersionRegistro);
            var movements = await db.MovimientosAnimales.AsNoTracking().Where(item => item.IdAnimal == id)
                .Select(item => item.Tipo).ToListAsync();
            Assert.Equal(2, movements.Count);
            Assert.Contains("Alta", movements);
            Assert.Contains("Traslado", movements);
        });
    }

    private static async Task<(int ExitCode, string Output)> RunMigrationCommandAsync(FarmDbContext db, params string[] args)
    {
        using var output = new StringWriter();
        var exitCode = await DatabaseMigrationCommand.RunAsync(db, args, output, output);
        return (exitCode, output.ToString());
    }

    private static async Task<JsonElement> AssertEarTagUnavailableAsync(HttpResponseMessage response)
    {
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("EAR_TAG_UNAVAILABLE", problem.GetProperty("errorCode").GetString());
        Assert.Equal("El arete indicado no está disponible. Revisa la identificación del bovino.", problem.GetProperty("detail").GetString());
        return problem;
    }

    private static object AnimalPayload(Rancho ranch, Guid animalId, string tag) => new
    {
        idAnimal = animalId, idRancho = ranch.IdRancho, arete = tag, raza = "Angus", sexo = "Hembra",
        fechaIngreso = "2026-11-29", procedencia = "PROPIO", estado = "Activo"
    };

    [MySqlIntegrationFact]
    public async Task SyncExpediente_ConservaAltaCambioDeLoteYVentaAlReconciliar()
    {
        await WithTenantsAsync(async world =>
        {
            const string device = "traceability-audit";
            var destination = new Lote
            {
                IdRancho = world.RanchA.IdRancho, Nombre = "Lote destino", Estado = "Activo",
                IdAutor = world.OwnerA.IdUsuario
            };
            world.Db.Lotes.Add(destination);
            await world.Db.SaveChangesAsync();
            using var author = await world.LoginAsync(world.OwnerA, device);
            using var observer = await world.LoginAsync(world.ReaderA, "traceability-audit-observer");
            var animalId = Guid.NewGuid();
            var create = NewOperation(world.RanchA, device, "Animal", animalId, new
            {
                arete = "000-AUDIT-01", raza = "Criolla", sexo = "Hembra", fechaIngreso = "2026-11-20",
                procedencia = "PROPIO", estado = "Activo", idLote = world.LotA.IdLote
            });
            var change = NewOperation(world.RanchA, device, "Animal", animalId,
                new { idLote = destination.IdLote }, "Actualizar");
            var sale = NewOperation(world.RanchA, device, "Animal", animalId,
                new { estado = "Vendido", fechaSalida = DateTime.UtcNow.Date }, "Actualizar");
            sale.VersionBase = 2;

            using var created = await author.PostAsJsonAsync("/api/sync/operaciones", create);
            Assert.Equal(HttpStatusCode.Created, created.StatusCode);
            Assert.Equal(1, (await created.Content.ReadFromJsonAsync<OperacionSyncResponse>())!.Version);
            using var moved = await author.PostAsJsonAsync("/api/sync/operaciones", change);
            Assert.Equal(HttpStatusCode.OK, moved.StatusCode);
            Assert.Equal(2, (await moved.Content.ReadFromJsonAsync<OperacionSyncResponse>())!.Version);

            async Task<HttpResponseMessage> SendSaleAsync() => await author.PostAsJsonAsync("/api/sync/operaciones", sale);
            using var firstSend = await SendSaleAsync();
            Assert.Equal(HttpStatusCode.OK, firstSend.StatusCode);
            var sends = await Task.WhenAll(SendSaleAsync(), SendSaleAsync());
            try
            {
                foreach (var replay in sends)
                {
                    Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
                    var result = (await replay.Content.ReadFromJsonAsync<OperacionSyncResponse>())!;
                    Assert.Equal(3, result.Version);
                    Assert.True(result.DuplicadoIgnorado);
                }
            }
            finally
            {
                foreach (var response in sends) response.Dispose();
            }
            var receipt = await author.GetFromJsonAsync<EstadoOperacionSyncResponse>($"/api/sync/operaciones/{sale.IdOperacion}");
            Assert.True(receipt!.Aplicada);
            Assert.Equal(3, receipt.Version);
            Assert.Equal(animalId, receipt.IdRegistro);

            var persisted = await world.Db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == animalId);
            Assert.Equal("000-AUDIT-01", persisted.Arete);
            Assert.Equal("Vendido", persisted.Estado);
            Assert.Equal(3, persisted.VersionRegistro);
            Assert.Equal(3, await world.Db.RegistrosSyncServidor.CountAsync(c => c.IdRegistro == animalId));
            var movements = await world.Db.MovimientosAnimales.AsNoTracking().Where(m => m.IdAnimal == animalId).ToListAsync();
            Assert.Equal(3, movements.Count);
            var alta = Assert.Single(movements, m => m.Tipo == "Alta");
            Assert.Null(alta.IdLoteOrigen);
            Assert.Equal(world.LotA.IdLote, alta.IdLoteDestino);
            Assert.Equal(persisted.FechaIngreso, alta.Fecha);
            var transfer = Assert.Single(movements, m => m.Tipo == "CambioInterno");
            Assert.Equal(world.LotA.IdLote, transfer.IdLoteOrigen);
            Assert.Equal(destination.IdLote, transfer.IdLoteDestino);
            var exit = Assert.Single(movements, m => m.Tipo == "Venta");
            Assert.Equal(destination.IdLote, exit.IdLoteOrigen);
            Assert.Null(exit.IdLoteDestino);
            var pull = await observer.GetFromJsonAsync<CambiosPullResponse>(
                $"/api/sync/cambios?entidad=movements&idRancho={world.RanchA.IdRancho}");
            Assert.Equal(movements.Select(m => m.IdMovimiento).Order(), pull!.Cambios.Select(m => m.RemoteId).Order());
        });
    }

    [MySqlIntegrationFact]
    public async Task MovimientoPush_AplicaElExpedienteEnLaMismaTransaccionSinDuplicarlo()
    {
        await WithTenantsAsync(async world =>
        {
            const string device = "traceability-movement";
            using var writer = await world.LoginAsync(world.OwnerA, device);
            using var subscriber = await world.LoginAsync(world.ReaderA, "traceability-movement-reader");
            var movementId = Guid.NewGuid();
            var operation = NewOperation(world.RanchA, device, "MovimientoAnimal", movementId, new
            {
                world.AnimalA.IdAnimal, tipo = "CambioInterno", fecha = DateTime.UtcNow,
                idLoteDestino = world.LotA.IdLote, motivo = "Asignación documentada"
            });
            var responses = await Task.WhenAll(
                writer.PostAsJsonAsync("/api/sync/operaciones", operation),
                writer.PostAsJsonAsync("/api/sync/operaciones", operation));
            try
            {
                var created = Assert.Single(responses, response => response.StatusCode == HttpStatusCode.Created);
                var replay = Assert.Single(responses, response => response.StatusCode == HttpStatusCode.OK);
                Assert.False((await created.Content.ReadFromJsonAsync<OperacionSyncResponse>())!.DuplicadoIgnorado);
                Assert.True((await replay.Content.ReadFromJsonAsync<OperacionSyncResponse>())!.DuplicadoIgnorado);
            }
            finally
            {
                foreach (var response in responses) response.Dispose();
            }

            var persisted = await world.Db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == world.AnimalA.IdAnimal);
            Assert.Equal(world.LotA.IdLote, persisted.IdLote);
            Assert.Equal(2, persisted.VersionRegistro);
            Assert.Equal(movementId, (await world.Db.MovimientosAnimales.AsNoTracking()
                .SingleAsync(m => m.IdAnimal == world.AnimalA.IdAnimal)).IdMovimiento);
            Assert.Equal(1, await world.Db.RegistrosSyncServidor.CountAsync(r => r.IdOperacion == operation.IdOperacion));

            var pull = await subscriber.GetFromJsonAsync<CambiosPullResponse>(
                $"/api/sync/cambios?entidad=cattle&idRancho={world.RanchA.IdRancho}");
            Assert.Contains(pull!.Cambios, change => change.RemoteId == persisted.IdAnimal &&
                change.VersionServidor == 2 && change.Datos!.Value.GetProperty("loteId").GetGuid() == world.LotA.IdLote);
        });
    }

    [MySqlIntegrationFact]
    public async Task SyncExpediente_AltaConSalidaPublicaElEstadoPersistidoYProtegeLaFechaDeIngreso()
    {
        await WithTenantsAsync(async world =>
        {
            const string device = "terminal-admission";
            using var writer = await world.LoginAsync(world.OwnerA, device);
            var animalId = Guid.NewGuid();
            var entryDate = DateTime.UtcNow.Date.AddDays(-2);
            var create = NewOperation(world.RanchA, device, "Animal", animalId, new
            {
                arete = "TRACE-TERMINAL", raza = "Criollo", sexo = "Macho", fechaIngreso = entryDate,
                estado = "Vendido", fechaSalida = entryDate, idLote = world.LotA.IdLote
            });

            using var response = await writer.PostAsJsonAsync("/api/sync/operaciones", create);
            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            var admitted = (await response.Content.ReadFromJsonAsync<OperacionSyncResponse>())!;
            Assert.Equal(JsonValueKind.Null, admitted.Datos!.Value.GetProperty("idLote").ValueKind);

            var animal = await world.Db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == animalId);
            Assert.Null(animal.IdLote);
            Assert.Equal("Vendido", animal.Estado);
            Assert.Equal(entryDate, animal.FechaSalida);
            var history = await world.Db.MovimientosAnimales.AsNoTracking().Where(m => m.IdAnimal == animalId).ToListAsync();
            Assert.Equal(2, history.Count);
            Assert.All(history, movement => Assert.True(movement.EsTransicionAplicada));
            Assert.Equal(world.LotA.IdLote, Assert.Single(history, m => m.Tipo == "Alta").IdLoteDestino);
            Assert.Equal(world.LotA.IdLote, Assert.Single(history, m => m.Tipo == "Venta").IdLoteOrigen);

            using var replay = await writer.PostAsJsonAsync("/api/sync/operaciones", create);
            Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
            var pull = await writer.GetFromJsonAsync<CambiosPullResponse>(
                $"/api/sync/cambios?entidad=cattle&idRancho={world.RanchA.IdRancho}");
            var published = Assert.Single(pull!.Cambios, change => change.RemoteId == animalId);
            Assert.Equal(JsonValueKind.Null, published.Datos!.Value.GetProperty("loteId").ValueKind);

            var edit = NewOperation(world.RanchA, device, "Animal", animalId,
                new { fechaIngreso = entryDate.AddDays(-1) }, "Actualizar");
            using var changedEntry = await writer.PostAsJsonAsync("/api/sync/operaciones", edit);
            Assert.Equal(HttpStatusCode.BadRequest, changedEntry.StatusCode);
            Assert.False(await world.Db.RegistrosSyncServidor.AnyAsync(r => r.IdOperacion == edit.IdOperacion));
            Assert.Equal(entryDate, await world.Db.Animales.Where(a => a.IdAnimal == animalId).Select(a => a.FechaIngreso).SingleAsync());
        });
    }

    [MySqlIntegrationFact]
    public async Task MovimientoInvalido_NoConfirmaYLaTransicionAplicadaNoPierdeSuHistoria()
    {
        await WithTenantsAsync(async world =>
        {
            const string device = "traceability-protection";
            using var writer = await world.LoginAsync(world.OwnerA, device);
            using var reader = await world.LoginAsync(world.ReaderA, "traceability-protection-reader");
            var animalId = Guid.NewGuid();
            var secondLot = new Lote
            {
                IdRancho = world.RanchA.IdRancho, Nombre = "Segundo lote de trazabilidad",
                IdAutor = world.OwnerA.IdUsuario, Estado = "Activo"
            };
            world.Db.Lotes.Add(secondLot);
            await world.Db.SaveChangesAsync();

            async Task<OperacionSyncResponse> PushAsync(OperacionSyncRequest request)
            {
                using var response = await writer.PostAsJsonAsync("/api/sync/operaciones", request);
                Assert.Equal(request.Operacion == "Crear" ? HttpStatusCode.Created : HttpStatusCode.OK, response.StatusCode);
                return (await response.Content.ReadFromJsonAsync<OperacionSyncResponse>())!;
            }

            await PushAsync(NewOperation(world.RanchA, device, "Animal", animalId, new
            {
                arete = "TRACE-REGRESSION", raza = "Criollo", sexo = "Macho",
                idLote = world.LotA.IdLote
            }));

            var invalidPayloads = new object[]
            {
                new { idAnimal = animalId, tipo = "CambioInterno", fecha = DateTime.UtcNow, idLoteOrigen = world.LotA.IdLote },
                new { idAnimal = animalId, tipo = "CambioInterno", fecha = DateTime.UtcNow, idLoteDestino = (Guid?)null },
                new { idAnimal = animalId, tipo = "CambioInterno", fecha = DateTime.UtcNow, idLoteDestino = world.LotA.IdLote },
                new { idAnimal = animalId, tipo = "CambioInterno", fecha = DateTime.UtcNow, idLoteDestino = Guid.Empty },
                new { idAnimal = animalId, tipo = "CambioInterno", fecha = DateTime.UtcNow, idLoteOrigen = secondLot.IdLote, idLoteDestino = secondLot.IdLote },
                new { idAnimal = animalId, tipo = "CambioInterno", idLoteDestino = secondLot.IdLote },
                new { idAnimal = animalId, tipo = "CambioInterno", fecha = DateTime.UtcNow.AddDays(-1), idLoteDestino = secondLot.IdLote },
                new { idAnimal = animalId, tipo = "Venta", fecha = DateTime.UtcNow, idLoteDestino = secondLot.IdLote }
            };
            foreach (var payload in invalidPayloads)
            {
                var movementId = Guid.NewGuid();
                var request = NewOperation(world.RanchA, device, "MovimientoAnimal", movementId, payload);
                using var sync = await writer.PostAsJsonAsync("/api/sync/operaciones", request);
                using var rest = await writer.PostAsJsonAsync("/api/movimientos-animales", payload);
                Assert.Equal(HttpStatusCode.BadRequest, sync.StatusCode);
                Assert.Equal(HttpStatusCode.BadRequest, rest.StatusCode);
                Assert.False(await world.Db.RegistrosSyncServidor.AnyAsync(r => r.IdOperacion == request.IdOperacion));
                Assert.False(await world.Db.CambiosServidor.AnyAsync(c => c.IdRegistro == movementId));
            }
            var before = await world.Db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == animalId);
            Assert.Equal(world.LotA.IdLote, before.IdLote);
            Assert.Equal(1, before.VersionRegistro);
            Assert.Single(await world.Db.MovimientosAnimales.AsNoTracking().Where(m => m.IdAnimal == animalId).ToListAsync());

            var update = NewOperation(world.RanchA, device, "Animal", animalId,
                new { idLote = secondLot.IdLote }, "Actualizar");
            await PushAsync(update);
            var transition = await world.Db.MovimientosAnimales.AsNoTracking()
                .SingleAsync(m => m.IdAnimal == animalId && m.Tipo == "CambioInterno");
            Assert.True(transition.EsTransicionAplicada);
            Assert.Equal(world.LotA.IdLote, transition.IdLoteOrigen);
            Assert.Equal(secondLot.IdLote, transition.IdLoteDestino);

            var restPath = $"/api/movimientos-animales/{transition.IdMovimiento}";
            using var delete = await writer.DeleteAsync(restPath);
            using var modify = await writer.PutAsJsonAsync(restPath, new
            {
                idAnimal = animalId, tipo = "CambioInterno", fecha = transition.Fecha.AddMinutes(1),
                idLoteOrigen = secondLot.IdLote, idLoteDestino = world.LotA.IdLote
            });
            Assert.Equal(HttpStatusCode.Forbidden, delete.StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, modify.StatusCode);

            foreach (var operation in new[] { "Actualizar", "Eliminar" })
            {
                var request = NewOperation(world.RanchA, device, "MovimientoAnimal", transition.IdMovimiento,
                    new { fecha = transition.Fecha.AddMinutes(1), esTransicionAplicada = false }, operation);
                using var response = await writer.PostAsJsonAsync("/api/sync/operaciones", request);
                Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
                Assert.False(await world.Db.RegistrosSyncServidor.AnyAsync(r => r.IdOperacion == request.IdOperacion));
            }

            var animal = await world.Db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == animalId);
            Assert.Equal(secondLot.IdLote, animal.IdLote);
            Assert.Equal(2, animal.VersionRegistro);
            var original = await world.Db.MovimientosAnimales.AsNoTracking().SingleAsync(m => m.IdMovimiento == transition.IdMovimiento);
            Assert.Equal(transition.Fecha, original.Fecha);
            Assert.Null(original.EliminadoEn);
            Assert.Equal(1, original.VersionRegistro);

            var pull = await reader.GetFromJsonAsync<CambiosPullResponse>(
                $"/api/sync/cambios?entidad=movements&idRancho={world.RanchA.IdRancho}");
            var published = Assert.Single(pull!.Cambios, c => c.RemoteId == transition.IdMovimiento);
            Assert.True(published.Datos!.Value.GetProperty("esTransicionAplicada").GetBoolean());
            Assert.Equal(secondLot.IdLote, published.Datos.Value.GetProperty("destinoLotId").GetGuid());
        });
    }

    [MySqlIntegrationFact]
    public async Task TrasladoDeLote_ReplicaAlimentacionYRecordatorioSinConservarAmbitoDeOrigen()
    {
        await WithTenantsAsync(async world =>
        {
            world.Db.UsuarioRanchos.Add(Member(world.OwnerA, world.RanchB, "Admin"));
            await world.Db.SaveChangesAsync();
            const string device = "lot-transfer-owner";
            using var owner = await world.LoginAsync(world.OwnerA, device);
            using var source = await world.LoginAsync(world.ReaderA, "lot-transfer-source");
            using var destination = await world.LoginAsync(world.OwnerB, "lot-transfer-destination");
            var lot = world.LotA.IdLote;
            var feedingId = Guid.NewGuid();
            var reminderId = Guid.NewGuid();
            using var feeding = await owner.PostAsJsonAsync("/api/sync/operaciones",
                NewOperation(world.RanchA, device, "Alimentacion", feedingId, new
                {
                    idLote = lot, alimento = "Silo", racion = "Diaria", cantidad = 12m, unidad = "kg",
                    frecuencia = "Diaria", inicio = DateTime.UtcNow
                }));
            Assert.Equal(HttpStatusCode.Created, feeding.StatusCode);
            using var reminder = await owner.PostAsJsonAsync("/api/sync/operaciones",
                NewOperation(world.RanchA, device, "Recordatorio", reminderId, new
                {
                    idLote = lot, tipo = "Alimentación", descripcion = "Revisar ración",
                    fechaProgramada = DateTime.UtcNow.AddDays(1), estado = "Pendiente"
                }));
            Assert.Equal(HttpStatusCode.Created, reminder.StatusCode);

            async Task<CambiosPullResponse> PullAsync(HttpClient client, Rancho ranch, string entity, string? cursor = null) =>
                (await client.GetFromJsonAsync<CambiosPullResponse>(
                    $"/api/sync/cambios?entidad={entity}&idRancho={ranch.IdRancho}" +
                    (cursor is null ? string.Empty : $"&cursorOpaco={Uri.EscapeDataString(cursor)}")))!;

            var resources = new[] { (Entity: "feedingRecords", Id: feedingId), (Entity: "alerts", Id: reminderId) };
            var before = new Dictionary<Guid, string?>();
            foreach (var resource in resources)
            {
                var pull = await PullAsync(source, world.RanchA, resource.Entity);
                Assert.Contains(pull.Cambios, change => change.RemoteId == resource.Id && change.Datos is not null);
                before[resource.Id] = pull.SiguienteCursorOpaco;
            }

            using var transfer = await owner.PostAsJsonAsync("/api/movimientos-animales/traslado-rancho/lote",
                new { idLote = lot, idRanchoDestino = world.RanchB.IdRancho, modoLote = "MoverLoteCompleto" });
            Assert.Equal(HttpStatusCode.OK, transfer.StatusCode);
            foreach (var resource in resources)
            {
                var removed = await PullAsync(source, world.RanchA, resource.Entity, before[resource.Id]);
                var removal = Assert.Single(removed.Cambios, change => change.RemoteId == resource.Id);
                Assert.True(removal.RetiradoDelRancho);
                Assert.Null(removal.Datos);
                var delivered = await PullAsync(destination, world.RanchB, resource.Entity);
                var upsert = Assert.Single(delivered.Cambios, change => change.RemoteId == resource.Id);
                Assert.NotNull(upsert.Datos);
                Assert.Equal(2, upsert.VersionServidor);
            }
        });
    }

    [MySqlIntegrationFact]
    public async Task TrasladoPotrero_MantieneLoteSeparadoYRetiraElAmbitoDelRanchoOrigen()
    {
        await WithTenantsAsync(async world =>
        {
            var db = world.Db;
            db.UsuarioRanchos.Add(Member(world.OwnerA, world.RanchB, "Admin"));
            await db.SaveChangesAsync();
            using var owner = await world.LoginAsync(world.OwnerA, "pastures-admin");
            using var sourceReader = await world.LoginAsync(world.ReaderA, "pastures-reader");
            using var destinationReader = await world.LoginAsync(world.OwnerB, "pastures-destination");
            var sourcePasture = Guid.NewGuid();
            var destinationPasture = Guid.NewGuid();

            async Task RegisterPasture(Guid id, Rancho ranch)
            {
                using var response = await owner.PostAsJsonAsync("/api/sync/operaciones", NewOperation(
                    ranch, "pastures-admin", "Potrero", id, new { nombre = "Pasto Rotacional", estado = "Activo" }));
                Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            }

            await RegisterPasture(sourcePasture, world.RanchA);
            await RegisterPasture(destinationPasture, world.RanchB);
            var newAnimalId = Guid.NewGuid();
            OperacionSyncRequest CreateAnimal(Guid pastureId) => NewOperation(
                world.RanchA, "pastures-admin", "Animal", newAnimalId, new {
                    idLote = world.LotA.IdLote, idPotrero = pastureId, arete = $"PT-{newAnimalId:N}",
                    raza = "Angus", sexo = "Hembra", fechaIngreso = "2026-11-29",
                    procedencia = "PROPIO", estado = "Activo"
                });
            using var rejected = await owner.PostAsJsonAsync("/api/sync/operaciones", CreateAnimal(destinationPasture));
            Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
            Assert.False(await db.Animales.AnyAsync(a => a.IdAnimal == newAnimalId));
            using var created = await owner.PostAsJsonAsync("/api/sync/operaciones", CreateAnimal(sourcePasture));
            Assert.Equal(HttpStatusCode.Created, created.StatusCode);

            async Task<CambiosPullResponse> Pull(HttpClient client, Rancho ranch, string entity, string? cursor = null)
            {
                var url = $"/api/sync/cambios?entidad={entity}&idRancho={ranch.IdRancho}";
                if (cursor is not null) url += $"&cursorOpaco={Uri.EscapeDataString(cursor)}";
                return (await client.GetFromJsonAsync<CambiosPullResponse>(url))!;
            }

            var catalog = await Pull(sourceReader, world.RanchA, "pastures");
            Assert.Equal(sourcePasture, Assert.Single(catalog.Cambios).RemoteId);
            var prior = await Pull(sourceReader, world.RanchA, "cattle");
            var assigned = Assert.Single(prior.Cambios, c => c.RemoteId == newAnimalId);
            Assert.Equal(sourcePasture, assigned.Datos!.Value.GetProperty("potreroId").GetGuid());
            Assert.Equal(world.LotA.IdLote, assigned.Datos!.Value.GetProperty("loteId").GetGuid());
            var alta = await db.MovimientosAnimales.AsNoTracking().SingleAsync(m => m.IdAnimal == newAnimalId);
            Assert.Equal(sourcePasture, alta.IdPotreroDestino);

            var weighingId = Guid.NewGuid();
            using var measured = await owner.PostAsJsonAsync("/api/sync/operaciones", NewOperation(
                world.RanchA, "pastures-admin", "Pesaje", weighingId,
                new { idAnimal = newAnimalId, pesoRealKg = 381.4m, fecha = "2026-11-29T12:00:00Z" }));
            Assert.Equal(HttpStatusCode.Created, measured.StatusCode);
            var priorWeights = await Pull(sourceReader, world.RanchA, "weighings");
            Assert.Contains(priorWeights.Cambios, c => c.RemoteId == weighingId && !c.Eliminado);

            using var transferred = await owner.PostAsJsonAsync("/api/movimientos-animales/traslado-rancho/animal",
                new { idAnimal = newAnimalId, idRanchoDestino = world.RanchB.IdRancho, idPotreroDestino = destinationPasture });
            Assert.Equal(HttpStatusCode.OK, transferred.StatusCode);
            var originChanges = await Pull(sourceReader, world.RanchA, "cattle", prior.SiguienteCursorOpaco);
            var retired = Assert.Single(originChanges.Cambios, c => c.RemoteId == newAnimalId);
            Assert.True(retired.RetiradoDelRancho);
            Assert.False(retired.Eliminado);
            Assert.Null(retired.Datos);
            var destination = await Pull(destinationReader, world.RanchB, "cattle");
            var received = Assert.Single(destination.Cambios, c => c.RemoteId == newAnimalId);
            Assert.Equal(destinationPasture, received.Datos!.Value.GetProperty("potreroId").GetGuid());
            var persisted = await db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == newAnimalId);
            Assert.Null(persisted.EliminadoEn);
            Assert.Null(persisted.IdLote);
            Assert.Equal(destinationPasture, persisted.IdPotrero);
            var movement = await db.MovimientosAnimales.AsNoTracking()
                .SingleAsync(m => m.IdAnimal == newAnimalId && m.Tipo == "Traslado");
            Assert.Equal(sourcePasture, movement.IdPotreroOrigen);
            Assert.Equal(destinationPasture, movement.IdPotreroDestino);
            var carriedHistory = await Pull(destinationReader, world.RanchB, "movements");
            Assert.Contains(carriedHistory.Cambios, c => c.RemoteId == alta.IdMovimiento);
            var weightsAtDestination = await Pull(destinationReader, world.RanchB, "weighings");
            var weightAtDestination = Assert.Single(weightsAtDestination.Cambios, c => c.RemoteId == weighingId);
            Assert.Equal(381.4m, weightAtDestination.Datos!.Value.GetProperty("pesoRealKg").GetDecimal());
            var weightsAtOrigin = await Pull(sourceReader, world.RanchA, "weighings", priorWeights.SiguienteCursorOpaco);
            Assert.Contains(weightsAtOrigin.Cambios, c => c.RemoteId == weighingId && c.RetiradoDelRancho && !c.Eliminado);

            var historyUrl = $"/api/movimientos-animales/historial-traslados?idRancho={world.RanchA.IdRancho}";
            using var archiveResponse = await sourceReader.GetAsync(historyUrl);
            Assert.Equal(HttpStatusCode.OK, archiveResponse.StatusCode);
            var archive = await archiveResponse.Content.ReadFromJsonAsync<JsonElement[]>();
            Assert.Contains(archive!, fact => fact.GetProperty("idRegistro").GetGuid() == alta.IdMovimiento);
            Assert.Contains(archive!, fact => fact.GetProperty("idRegistro").GetGuid() == movement.IdMovimiento);
            var archivedWeight = Assert.Single(archive!, fact => fact.GetProperty("idRegistro").GetGuid() == weighingId);
            Assert.Equal(381.4m, archivedWeight.GetProperty("datos").GetProperty("pesoRealKg").GetDecimal());

            using var forbiddenArchive = await destinationReader.GetAsync(historyUrl);
            Assert.Equal(HttpStatusCode.Forbidden, forbiddenArchive.StatusCode);
            using var forbiddenCurrent = await sourceReader.GetAsync($"/api/animales/{newAnimalId}");
            Assert.Equal(HttpStatusCode.NotFound, forbiddenCurrent.StatusCode);
        });
    }

    [MySqlIntegrationFact]
    public async Task AccesoPorIdDistingueRolLocalSinRevelarRegistrosFueraDelRancho()
    {
        await WithTenantsAsync(async world =>
        {
            using var owner = await world.LoginAsync(world.OwnerA, "tenant-owner-a");
            using var outsider = await world.LoginAsync(world.OwnerB, "tenant-owner-b");
            using var reader = await world.LoginAsync(world.ReaderA, "tenant-reader-a");
            var localLot = $"/api/lotes/{world.LotA.IdLote}";
            var missingLot = $"/api/lotes/{Guid.NewGuid()}";
            using var allowed = await owner.GetAsync(localLot);
            Assert.Equal(HttpStatusCode.OK, allowed.StatusCode);
            using var hidden = await outsider.GetAsync(localLot);
            using var missing = await outsider.GetAsync(missingLot);
            await AssertSameProblemAsync(hidden, missing, HttpStatusCode.NotFound);
            using var deniedMutation = await outsider.DeleteAsync(localLot);
            using var missingMutation = await outsider.DeleteAsync(missingLot);
            await AssertSameProblemAsync(deniedMutation, missingMutation, HttpStatusCode.NotFound);

            using var readerRead = await reader.GetAsync(localLot);
            Assert.Equal(HttpStatusCode.OK, readerRead.StatusCode);
            using var readerWrite = await reader.DeleteAsync(localLot);
            Assert.Equal(HttpStatusCode.Forbidden, readerWrite.StatusCode);
            using var readerPush = await reader.PostAsJsonAsync("/api/sync/operaciones",
                NewOperation(world.RanchA, "tenant-reader-a", "Lote", world.LotA.IdLote, new { nombre = "Sin escritura" }, "Actualizar"));
            Assert.Equal(HttpStatusCode.Forbidden, readerPush.StatusCode);

            var persisted = await world.Db.Lotes.AsNoTracking().SingleAsync(l => l.IdLote == world.LotA.IdLote);
            Assert.Null(persisted.EliminadoEn);
            Assert.Equal(world.LotA.Nombre, persisted.Nombre);
            Assert.Equal(world.LotA.VersionRegistro, persisted.VersionRegistro);
            Assert.Empty(await world.Db.RegistrosSyncServidor.AsNoTracking().ToListAsync());
        });
    }

    [MySqlIntegrationFact]
    public async Task SyncMantieneAuditoriaDeServidor_YAcotaRecibosAIdentidadYRancho()
    {
        await WithTenantsAsync(async world =>
        {
            using var actor = await world.LoginAsync(world.OperatorA, "tenant-op-a");
            using var otherMember = await world.LoginAsync(world.OwnerA, "tenant-admin-a");
            using var outside = await world.LoginAsync(world.OwnerB, "tenant-admin-b");
            using var otherDevice = await world.LoginAsync(world.OperatorA, "tenant-other-device");

            var weighingId = Guid.NewGuid();
            var contradictory = NewOperation(world.RanchA, "tenant-op-a", "Pesaje", weighingId,
                new { world.AnimalA.IdAnimal, pesoRealKg = 340m, origenPesaje = "boviscale_ia" });
            using var rejected = await actor.PostAsJsonAsync("/api/sync/operaciones", contradictory);
            Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
            Assert.False(await world.Db.Pesajes.AnyAsync(p => p.IdPesaje == weighingId));
            Assert.False(await world.Db.RegistrosSyncServidor.AnyAsync(r => r.IdOperacion == contradictory.IdOperacion));

            var request = NewOperation(world.RanchA, "tenant-op-a", "Pesaje", weighingId, new
            {
                world.AnimalA.IdAnimal,
                pesoRealKg = 340m,
                origenPesaje = "manual",
                idAutor = world.OwnerB.IdUsuario,
                versionRegistro = 42,
                idArchivoMultimedia = world.MediaB.IdArchivo,
                idSolicitud = Guid.NewGuid(),
                confianzaModelo = 0.5m
            });

            using var create = await actor.PostAsJsonAsync("/api/sync/operaciones", request);
            Assert.Equal(HttpStatusCode.Created, create.StatusCode);
            using var duplicate = await actor.PostAsJsonAsync("/api/sync/operaciones", request);
            Assert.Equal(HttpStatusCode.OK, duplicate.StatusCode);
            using var receipt = await actor.GetAsync($"/api/sync/operaciones/{request.IdOperacion}");
            Assert.Equal(HttpStatusCode.OK, receipt.StatusCode);

            foreach (var client in new[] { otherMember, outside, otherDevice })
            {
                using var hidden = await client.GetAsync($"/api/sync/operaciones/{request.IdOperacion}");
                using var missing = await client.GetAsync($"/api/sync/operaciones/{Guid.NewGuid()}");
                await AssertSameProblemAsync(hidden, missing, HttpStatusCode.NotFound, "estado", "aplicada", "datos");
            }

            using var ownAudit = await otherMember.GetAsync($"/api/sync/auditoria?idRancho={world.RanchA.IdRancho}");
            Assert.Equal(HttpStatusCode.OK, ownAudit.StatusCode);
            using var forbiddenAudit = await outside.GetAsync($"/api/sync/auditoria?idRancho={world.RanchA.IdRancho}");
            Assert.Equal(HttpStatusCode.Forbidden, forbiddenAudit.StatusCode);
            using var operatorAudit = await actor.GetAsync($"/api/sync/auditoria?idRancho={world.RanchA.IdRancho}");
            Assert.Equal(HttpStatusCode.Forbidden, operatorAudit.StatusCode);

            var weighing = await world.Db.Pesajes.AsNoTracking().SingleAsync(p => p.IdPesaje == weighingId);
            Assert.Equal(340m, weighing.PesoRealKg);
            Assert.Equal("manual", weighing.OrigenPesaje);
            Assert.Equal(world.OperatorA.IdUsuario, weighing.IdAutor);
            Assert.Equal(1, weighing.VersionRegistro);
            Assert.Null(weighing.IdSolicitud);
            Assert.Null(weighing.IdArchivoMultimedia);
            Assert.Null(weighing.ConfianzaModelo);
            Assert.Equal(1, await world.Db.RegistrosSyncServidor.CountAsync());
        });
    }

    [MySqlIntegrationFact]
    public async Task ReferenciasDeGenealogiaYMultimediaSeValidanDentroDelRancho()
    {
        await WithTenantsAsync(async world =>
        {
            using var actor = await world.LoginAsync(world.OperatorA, "tenant-relationships");
            using var ownerB = await world.LoginAsync(world.OwnerB, "tenant-media-owner");
            using var available = await ownerB.GetAsync($"/api/media/archivos/{world.MediaB.IdArchivo}");
            Assert.Equal(HttpStatusCode.OK, available.StatusCode);
            using var hidden = await actor.GetAsync($"/api/media/archivos/{world.MediaB.IdArchivo}/contenido");
            using var missing = await actor.GetAsync($"/api/media/archivos/{Guid.NewGuid()}/contenido");
            await AssertSameProblemAsync(hidden, missing, HttpStatusCode.NotFound);

            using var foreignParent = await actor.PostAsJsonAsync("/api/sync/operaciones",
                NewOperation(world.RanchA, "tenant-relationships", "GenealogiaAnimal", Guid.NewGuid(),
                    new { world.AnimalA.IdAnimal, idPadre = world.AnimalB.IdAnimal }));
            using var missingParent = await actor.PostAsJsonAsync("/api/sync/operaciones",
                NewOperation(world.RanchA, "tenant-relationships", "GenealogiaAnimal", Guid.NewGuid(),
                    new { world.AnimalA.IdAnimal, idPadre = Guid.NewGuid() }));
            await AssertSameProblemAsync(foreignParent, missingParent, HttpStatusCode.Forbidden);

            using var mismatchedMetadata = new MultipartFormDataContent
            {
                { new StringContent(world.RanchA.IdRancho.ToString()), "idRancho" },
                { new StringContent(world.AnimalA.IdAnimal.ToString()), "idAnimal" },
                { new StringContent("cattle"), "entidadRelacionada" },
                { new StringContent(world.AnimalB.IdAnimal.ToString()), "idEntidadRelacionada" }
            };
            using var rejectedMedia = await actor.PostAsync("/api/media/archivos", mismatchedMetadata);
            Assert.Equal(HttpStatusCode.BadRequest, rejectedMedia.StatusCode);
            Assert.Empty(await world.Db.GenealogiasAnimales.AsNoTracking().ToListAsync());
            Assert.Equal(1, await world.Db.ArchivosMultimedia.CountAsync());
            Assert.Empty(await world.Db.RegistrosSyncServidor.AsNoTracking().ToListAsync());
        });
    }

    [MySqlIntegrationFact]
    public async Task AltaConIdentificadorNoDisponible_NoDevuelveElRegistroPrevio()
    {
        await WithTenantsAsync(async world =>
        {
            using var actor = await world.LoginAsync(world.OperatorA, "tenant-id-collision");
            var input = new
            {
                world.AnimalB.IdAnimal, world.RanchA.IdRancho, arete = "TEN-COLISION",
                raza = "Criollo", sexo = "Macho", estado = "Activo", procedencia = "PROPIO",
                fechaIngreso = DateTime.UtcNow.Date
            };
            using var rest = await actor.PostAsJsonAsync("/api/animales", input);
            using var sync = await actor.PostAsJsonAsync("/api/sync/operaciones",
                NewOperation(world.RanchA, "tenant-id-collision", "Animal", world.AnimalB.IdAnimal, input));
            foreach (var response in new[] { rest, sync })
            {
                Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
                var body = await response.Content.ReadFromJsonAsync<JsonElement>();
                Assert.False(body.TryGetProperty("versionServidor", out _));
                Assert.False(body.TryGetProperty("estadoServidor", out _));
                Assert.False(body.TryGetProperty("idExistente", out _));
                Assert.False(body.TryGetProperty("datos", out _));
            }
            var stored = await world.Db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == world.AnimalB.IdAnimal);
            Assert.Equal(world.RanchB.IdRancho, stored.IdRancho);
            Assert.Equal("TEN-B", stored.Arete);
            Assert.Equal(1, stored.VersionRegistro);
            Assert.Empty(await world.Db.RegistrosSyncServidor.AsNoTracking().ToListAsync());
        });
    }

    [MySqlIntegrationFact]
    public async Task EvidenciaSanitaria_AdmiteEnlaceHttpSinCredencialesEnRestYSync()
    {
        await WithTenantsAsync(async world =>
        {
            using var actor = await world.LoginAsync(world.OperatorA, "tenant-health-links");
            var rejected = new
            {
                world.AnimalA.IdAnimal, tipo = "Revision", fecha = DateTime.UtcNow,
                responsable = "Operadora", evidenciaDiagnosticoUri = "urn:example:diagnostico"
            };
            using var rest = await actor.PostAsJsonAsync("/api/eventos-sanitarios", rejected);
            using var sync = await actor.PostAsJsonAsync("/api/sync/operaciones",
                NewOperation(world.RanchA, "tenant-health-links", "EventoSanitario", Guid.NewGuid(), rejected));
            Assert.Equal(HttpStatusCode.BadRequest, rest.StatusCode);
            Assert.Equal(HttpStatusCode.BadRequest, sync.StatusCode);
            Assert.Empty(await world.Db.EventosSanitarios.AsNoTracking().ToListAsync());

            const string external = "https://example.test/evidencia";
            var admitted = new
            {
                rejected.IdAnimal, rejected.tipo, rejected.fecha, rejected.responsable,
                evidenciaDiagnosticoUri = external
            };
            using var restAllowed = await actor.PostAsJsonAsync("/api/eventos-sanitarios", admitted);
            using var syncAllowed = await actor.PostAsJsonAsync("/api/sync/operaciones",
                NewOperation(world.RanchA, "tenant-health-links", "EventoSanitario", Guid.NewGuid(), admitted));
            Assert.Equal(HttpStatusCode.Created, restAllowed.StatusCode);
            Assert.Equal(HttpStatusCode.Created, syncAllowed.StatusCode);
            var stored = await world.Db.EventosSanitarios.AsNoTracking().ToListAsync();
            Assert.Equal(2, stored.Count);
            Assert.All(stored, e => Assert.Equal(external, e.EvidenciaDiagnosticoUri));
        });
    }

    private static async Task AssertSameProblemAsync(
        HttpResponseMessage hidden, HttpResponseMessage missing, HttpStatusCode status, params string[] fields)
    {
        Assert.Equal(status, hidden.StatusCode);
        Assert.Equal(status, missing.StatusCode);
        var left = await hidden.Content.ReadFromJsonAsync<JsonElement>();
        var right = await missing.Content.ReadFromJsonAsync<JsonElement>();
        foreach (var field in fields.Length == 0 ? new[] { "title", "detail", "errorCode" } : fields)
            Assert.Equal(right.TryGetProperty(field, out var b) ? b.GetRawText() : null,
                left.TryGetProperty(field, out var a) ? a.GetRawText() : null);
    }

    private static OperacionSyncRequest NewOperation(
        Rancho ranch, string device, string entity, Guid id, object payload, string operation = "Crear") => new()
    {
        IdOperacion = Guid.NewGuid(),
        IdRancho = ranch.IdRancho,
        IdDispositivo = device,
        Entidad = entity,
        IdRegistro = id,
        Operacion = operation,
        VersionBase = operation == "Crear" ? null : 1,
        Payload = JsonSerializer.SerializeToElement(payload)
    };

    private static async Task WithTenantsAsync(Func<TenantWorld, Task> verify)
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("tenant_isolation");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.Database.MigrateAsync();
            using var api = new FarmBoviApiFactory(connection);
            var ownerA = NewUser("Admin A");
            var ownerB = NewUser("Admin B");
            var operatorA = NewUser("Operadora A");
            var readerA = NewUser("Consulta A");
            var ranchA = new Rancho { Nombre = "Rancho A", IdAutor = ownerA.IdUsuario, Estado = "Activo" };
            var ranchB = new Rancho { Nombre = "Rancho B", IdAutor = ownerB.IdUsuario, Estado = "Activo" };
            var lotA = new Lote { Nombre = "Lote local", IdRancho = ranchA.IdRancho, IdAutor = ownerA.IdUsuario, Estado = "Activo" };
            var animalA = NewAnimal("TEN-A", ranchA, ownerA);
            var animalB = NewAnimal("TEN-B", ranchB, ownerB);
            var mediaB = new ArchivoMultimedia
            {
                IdRancho = ranchB.IdRancho,
                IdAnimal = animalB.IdAnimal,
                IdEntidadRelacionada = animalB.IdAnimal,
                IdAutor = ownerB.IdUsuario,
                Estado = "Disponible",
                NombreArchivo = "foto.png",
                MimeType = "image/png",
                Extension = ".png",
                TamanoBytes = 10,
                RutaArchivo = "pruebas/foto.png"
            };
            db.AddRange(ownerA, ownerB, operatorA, readerA, ranchA, ranchB, lotA, animalA, animalB, mediaB,
                Member(ownerA, ranchA, "Admin"), Member(ownerB, ranchB, "Admin"),
                Member(operatorA, ranchA, "Operador"), Member(readerA, ranchA, "Consulta"));
            await db.SaveChangesAsync();
            await verify(new TenantWorld(db, api, ownerA, ownerB, operatorA, readerA, ranchA, ranchB, lotA, animalA, animalB, mediaB));
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    private static Usuario NewUser(string name)
    {
        var user = new Usuario { Nombre = name, Correo = $"{Guid.NewGuid():N}@farmbovi.test", Estado = "Activo" };
        user.Contrasena = new PasswordHasher<Usuario>().HashPassword(user, Password);
        return user;
    }

    private static Animal NewAnimal(string tag, Rancho ranch, Usuario owner) => new()
    {
        IdRancho = ranch.IdRancho, IdAutor = owner.IdUsuario, Arete = tag, Raza = "Criollo", Sexo = "Macho",
        Estado = "Activo", Procedencia = "PROPIO", FechaIngreso = DateTime.UtcNow.Date
    };

    private static UsuarioRancho Member(Usuario user, Rancho ranch, string role) => new()
    {
        IdUsuario = user.IdUsuario, IdRancho = ranch.IdRancho, Rol = role, Estado = "Activo"
    };

    private sealed record TenantWorld(
        FarmDbContext Db, FarmBoviApiFactory Api, Usuario OwnerA, Usuario OwnerB, Usuario OperatorA, Usuario ReaderA,
        Rancho RanchA, Rancho RanchB, Lote LotA, Animal AnimalA, Animal AnimalB, ArchivoMultimedia MediaB)
    {
        public async Task<HttpClient> LoginAsync(Usuario user, string device)
        {
            var client = Api.CreateClient();
            using var response = await client.PostAsJsonAsync("/api/auth/login",
                new { correo = user.Correo, contrasena = Password, idDispositivo = device });
            response.EnsureSuccessStatusCode();
            var login = await response.Content.ReadFromJsonAsync<LoginResponse>();
            Assert.NotNull(login);
            Assert.NotNull(login.IdSesion);
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", login.Token);
            return client;
        }
    }
}
