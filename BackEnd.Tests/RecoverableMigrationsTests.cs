using FarmBovi.Api.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.EntityFrameworkCore.Migrations.Operations;
using Xunit;

namespace FarmBovi.Tests;

[Collection("MySqlIntegration")]
public sealed class RecoverableMigrationsTests
{
    private const string BeforeWeights = "20261129232000_ReservePurgedAnimalEarTags";
    private const string Weights = "20261130062412_SeparateBoviScaleWeights";
    private const string Pastures = "20261130063731_SeparatePasturesFromLots";
    private static readonly Guid AnimalId = Guid.Parse("00000000-0000-4000-8000-000000000013");
    private static readonly Guid LotId = Guid.Parse("00000000-0000-4000-8000-000000000012");
    private static readonly Guid PastureId = Guid.Parse("00000000-0000-4000-8000-000000000015");

    [MySqlIntegrationFact]
    public Task PublishedMigrator_RecoversFirstPersistedWeightsDdl() =>
        AssertRecoveryAsync(BeforeWeights, Weights,
            "ALTER TABLE `Pesaje` DROP CONSTRAINT `CK_Pesaje_PesoRealKg_Positivo`;");

    [MySqlIntegrationFact]
    public Task PublishedMigrator_RecoversFirstPersistedPasturesDdl() =>
        AssertRecoveryAsync(Weights, Pastures,
            "ALTER TABLE `MovimientoAnimal` ADD COLUMN `IdPotreroDestino` char(36) NULL;");

    [MySqlIntegrationFact]
    public async Task PublishedMigrator_RecoversMovementProtectionWithoutClassifyingHistory()
    {
        const string prior = "20261201035502_AddRanchPersonnelAndPhotoDocumentation";
        foreach (var (ddl, compatible) in new[]
        {
            ("ALTER TABLE MovimientoAnimal ADD COLUMN EsTransicionAplicada tinyint(1) NULL", true),
            ("ALTER TABLE MovimientoAnimal ADD COLUMN EsTransicionAplicada varchar(20) NULL", false)
        })
        {
            var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("retry_movement");
            try
            {
                await using var db = MySqlTestHelper.CreateContext(connection);
                await db.GetService<IMigrator>().MigrateAsync(prior);
                await SeedPreviousRowsAsync(db);
                await db.Database.ExecuteSqlRawAsync(ddl);
                using var output = new StringWriter();
                var result = await DatabaseMigrationCommand.RunAsync(db, ["--migrate-database"], output, output);
                var applied = await db.Database.GetAppliedMigrationsAsync();
                if (compatible)
                {
                    Assert.True(result == 0, output.ToString());
                    Assert.Contains("20261201052008_ProtectAppliedAnimalMovements", applied);
                    var movement = Assert.Single(await db.MovimientosAnimales.AsNoTracking().ToListAsync());
                    Assert.Equal(AnimalId, movement.IdAnimal);
                    Assert.Equal(LotId, movement.IdLoteDestino);
                    Assert.Null(movement.EsTransicionAplicada);
                    Assert.Equal(0, await DatabaseMigrationCommand.RunAsync(db, ["--migrate-database"], output, output));
                }
                else
                {
                    Assert.Equal(1, result);
                    Assert.DoesNotContain("20261201052008_ProtectAppliedAnimalMovements", applied);
                    Assert.Contains("definición incompatible", output.ToString());
                }
            }
            finally
            {
                await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
            }
        }
    }

    [MySqlIntegrationFact]
    public async Task PublishedMigrator_RecoversEachPersistentStepAndPreservesRows()
    {
        await using var reference = MySqlTestHelper.CreateContext(MySqlTestHelper.GetBaseConnectionString());
        foreach (var (before, target) in new[] { (BeforeWeights, Weights), (Weights, Pastures) })
        {
            var migration = CreateMigration(reference, target);
            for (var completed = 0; completed <= migration.UpOperations.Count; completed++)
            {
                var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("retry_step");
                try
                {
                    await using var db = MySqlTestHelper.CreateContext(connection);
                    await db.GetService<IMigrator>().MigrateAsync(before);
                    await SeedPreviousRowsAsync(db);
                    if (target == Weights)
                        await SeedPreviousWeightsAsync(db);

                    await ApplyStepsAsync(db, migration, migration.UpOperations.Take(completed));
                    var hasPasture = target == Pastures &&
                        migration.UpOperations.Take(completed).Any(op => op is CreateTableOperation);
                    if (hasPasture)
                        await AssignPastureAsync(db);

                    using var output = new StringWriter();
                    var result = await DatabaseMigrationCommand.RunAsync(db, ["--migrate-database"], output, output);
                    Assert.True(result == 0, $"{target}, prefijo {completed}: {output}");
                    Assert.Equal(db.Database.GetMigrations(), await db.Database.GetAppliedMigrationsAsync());
                    Assert.Equal(0, await DatabaseMigrationCommand.RunAsync(db, ["--migrate-database"], output, output));

                    var animal = Assert.Single(await db.Animales.AsNoTracking().ToListAsync());
                    Assert.Equal(AnimalId, animal.IdAnimal);
                    Assert.Equal(LotId, animal.IdLote);
                    Assert.Equal(hasPasture ? PastureId : (Guid?)null, animal.IdPotrero);
                    Assert.Equal("00123", animal.Arete);
                    Assert.Equal(3, animal.VersionRegistro);
                    var lot = Assert.Single(await db.Lotes.AsNoTracking().ToListAsync());
                    Assert.Equal(LotId, lot.IdLote);
                    Assert.Equal("Ubicación histórica", lot.Ubicacion);
                    var movement = Assert.Single(await db.MovimientosAnimales.AsNoTracking().ToListAsync());
                    Assert.Equal(AnimalId, movement.IdAnimal);
                    Assert.Equal(LotId, movement.IdLoteDestino);
                    Assert.Equal(hasPasture ? PastureId : (Guid?)null, movement.IdPotreroDestino);
                    if (target == Weights)
                        await AssertWeightsAsync(db);
                }
                finally
                {
                    await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
                }
            }
        }
    }

    [MySqlIntegrationFact]
    public async Task PublishedMigrator_PrioritizesPreservationWhenSchemaOrWeightDataIsIncompatible()
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("reject_schema");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.GetService<IMigrator>().MigrateAsync(BeforeWeights);
            await SeedPreviousRowsAsync(db);
            await SeedPreviousWeightsAsync(db);
            var weights = CreateMigration(db, Weights);
            await ApplyStepsAsync(db, weights, weights.UpOperations.Take(4));
            await db.Database.ExecuteSqlRawAsync("UPDATE Pesaje SET PesoEstimadoKg=400 WHERE PesoRealKg=388.750");

            using var output = new StringWriter();
            Assert.Equal(1, await DatabaseMigrationCommand.RunAsync(db, ["--migrate-database"], output, output));
            Assert.Contains("pesos originales y transformados", output.ToString());
            Assert.DoesNotContain(Weights, await db.Database.GetAppliedMigrationsAsync());
            var preserved = Assert.Single(await db.Database.SqlQueryRaw<decimal>(
                "SELECT PesoEstimadoKg AS Value FROM Pesaje WHERE PesoRealKg=388.750").ToListAsync());
            Assert.Equal(400m, preserved);

            // Reparación explícita del fixture de laboratorio para probar la otra migración.
            await db.Database.ExecuteSqlRawAsync("UPDATE Pesaje SET PesoEstimadoKg=NULL WHERE PesoRealKg=388.750");
            await ApplyStepsAsync(db, weights, weights.UpOperations.Skip(4));
            var history = db.GetService<IHistoryRepository>();
            var insertHistory = history.GetInsertScript(new HistoryRow(Weights, "10.0.12"));
            await db.Database.ExecuteSqlRawAsync(insertHistory);
            await db.Database.ExecuteSqlRawAsync("ALTER TABLE MovimientoAnimal ADD COLUMN IdPotreroDestino int NULL");

            output.GetStringBuilder().Clear();
            Assert.Equal(1, await DatabaseMigrationCommand.RunAsync(db, ["--migrate-database"], output, output));
            Assert.Contains("MovimientoAnimal.IdPotreroDestino tiene una definición incompatible", output.ToString());
            Assert.DoesNotContain(Pastures, await db.Database.GetAppliedMigrationsAsync());
            var columns = await db.Database.SqlQueryRaw<string>("""
                SELECT COLUMN_NAME AS Value FROM information_schema.COLUMNS
                WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='MovimientoAnimal' AND COLUMN_NAME LIKE 'IdPotrero%'
                """).ToListAsync();
            Assert.Equal(new[] { "IdPotreroDestino" }, columns);
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }

    private static Migration CreateMigration(FarmDbContext db, string id)
    {
        var assembly = db.GetService<IMigrationsAssembly>();
        return assembly.CreateMigration(assembly.Migrations[id], db.Database.ProviderName!);
    }

    private static async Task ApplyStepsAsync(FarmDbContext db, Migration migration, IEnumerable<MigrationOperation> steps)
    {
        var model = db.GetService<IModelRuntimeInitializer>().Initialize(migration.TargetModel, designTime: true);
        var generator = db.GetService<IMigrationsSqlGenerator>();
        foreach (var step in steps)
        {
            foreach (var command in generator.Generate([step], model))
                await db.Database.ExecuteSqlRawAsync(command.CommandText);
        }
    }

    private static Task<int> SeedPreviousRowsAsync(FarmDbContext db) => db.Database.ExecuteSqlRawAsync("""
        INSERT INTO Usuario (IdUsuario,Nombre,Correo,Contrasena,Estado,CreadoEn)
        VALUES ('00000000-0000-4000-8000-000000000010','Fixture','fixture@example.test','fixture','Activo',UTC_TIMESTAMP(6));
        INSERT INTO Rancho (IdRancho,Nombre,UbicacionGeneral,Estado,IdAutor,CreadoEn,VersionRegistro)
        VALUES ('00000000-0000-4000-8000-000000000011','Rancho fixture','Ubicación fixture','Activo','00000000-0000-4000-8000-000000000010',UTC_TIMESTAMP(6),1);
        INSERT INTO Lote (IdLote,IdRancho,Nombre,Ubicacion,Estado,IdAutor,CreadoEn,VersionRegistro)
        VALUES ('00000000-0000-4000-8000-000000000012','00000000-0000-4000-8000-000000000011','Lote fixture','Ubicación histórica','Activo','00000000-0000-4000-8000-000000000010',UTC_TIMESTAMP(6),2);
        INSERT INTO Animal (IdAnimal,IdRancho,IdLote,Arete,Raza,Sexo,FechaIngreso,Procedencia,Estado,IdAutor,CreadoEn,VersionRegistro)
        VALUES ('00000000-0000-4000-8000-000000000013','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000012','00123','Angus','Hembra','2026-11-01','PROPIO','Activo','00000000-0000-4000-8000-000000000010',UTC_TIMESTAMP(6),3);
        INSERT INTO MovimientoAnimal (IdMovimiento,IdAnimal,IdLoteDestino,Tipo,Fecha,IdAutor,CreadoEn,VersionRegistro)
        VALUES ('00000000-0000-4000-8000-000000000014','00000000-0000-4000-8000-000000000013','00000000-0000-4000-8000-000000000012','Alta','2026-11-01','00000000-0000-4000-8000-000000000010',UTC_TIMESTAMP(6),2);
        """);

    private static Task<int> SeedPreviousWeightsAsync(FarmDbContext db) => db.Database.ExecuteSqlRawAsync("""
        INSERT INTO Pesaje (IdPesaje,IdAnimal,PesoRealKg,Fecha,FuenteBascula,Responsable,Observaciones,OrigenPesaje,IdAutor,CreadoEn,VersionRegistro,EliminadoEn) VALUES
        ('00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000013',321.125,'2026-11-10','Báscula de rancho','Fixture',NULL,'manual','00000000-0000-4000-8000-000000000010',UTC_TIMESTAMP(6),4,NULL),
        ('00000000-0000-4000-8000-000000000022','00000000-0000-4000-8000-000000000013',388.750,'2026-11-11','BoviScale Vision','Fixture',NULL,'boviscale_ia','00000000-0000-4000-8000-000000000010',UTC_TIMESTAMP(6),5,NULL),
        ('00000000-0000-4000-8000-000000000023','00000000-0000-4000-8000-000000000013',356.225,'2026-11-12','Báscula de rancho','Fixture','Validado BoviScale IA (histórico)','manual','00000000-0000-4000-8000-000000000010',UTC_TIMESTAMP(6),6,'2026-11-13');
        """);

    private static Task<int> AssignPastureAsync(FarmDbContext db) => db.Database.ExecuteSqlRawAsync("""
        INSERT INTO Potrero (IdPotrero,IdRancho,Nombre,Estado,IdAutor,CreadoEn,ActualizadoEn,VersionRegistro)
        VALUES ('00000000-0000-4000-8000-000000000015','00000000-0000-4000-8000-000000000011','Potrero fixture','Activo','00000000-0000-4000-8000-000000000010',UTC_TIMESTAMP(6),UTC_TIMESTAMP(6),1);
        UPDATE Animal SET IdPotrero='00000000-0000-4000-8000-000000000015';
        UPDATE MovimientoAnimal SET IdPotreroDestino='00000000-0000-4000-8000-000000000015';
        """);

    private static async Task AssertWeightsAsync(FarmDbContext db)
    {
        var weights = await db.Pesajes.AsNoTracking().OrderBy(weight => weight.IdPesaje).ToListAsync();
        Assert.Equal(new[] { 4L, 5L, 6L }, weights.Select(weight => weight.VersionRegistro));
        Assert.Equal(new[] { "21", "22", "23" }, weights.Select(weight => weight.IdPesaje.ToString()[^2..]));
        Assert.All(weights, weight => Assert.Equal(AnimalId, weight.IdAnimal));
        Assert.Equal(("manual", 321.125m, null, null), (weights[0].OrigenPesaje, weights[0].PesoRealKg, weights[0].PesoEstimadoKg, weights[0].PesoOrigenNoConfirmadoKg));
        Assert.Equal(("boviscale_ia", null, 388.750m, null), (weights[1].OrigenPesaje, weights[1].PesoRealKg, weights[1].PesoEstimadoKg, weights[1].PesoOrigenNoConfirmadoKg));
        Assert.Equal(("historico_sin_verificar", null, null, 356.225m), (weights[2].OrigenPesaje, weights[2].PesoRealKg, weights[2].PesoEstimadoKg, weights[2].PesoOrigenNoConfirmadoKg));
        Assert.NotNull(weights[2].EliminadoEn);
    }

    private static async Task AssertRecoveryAsync(string before, string target, string interruptedDdl)
    {
        var (connection, isolated, database) = await MySqlTestHelper.PrepareCleanDatabaseAsync("recover_ddl");
        try
        {
            await using var db = MySqlTestHelper.CreateContext(connection);
            await db.GetService<IMigrator>().MigrateAsync(before);
            // Estas sentencias reproducen exactamente el estado parcial observado por la auditoría.
            await db.Database.ExecuteSqlRawAsync(interruptedDdl);
            Assert.DoesNotContain(target, await db.Database.GetAppliedMigrationsAsync());

            using var output = new StringWriter();
            var result = await DatabaseMigrationCommand.RunAsync(db, ["--migrate-database"], output, output);
            Assert.True(result == 0, output.ToString());
            Assert.Equal(db.Database.GetMigrations(), await db.Database.GetAppliedMigrationsAsync());
            Assert.Equal(0, await DatabaseMigrationCommand.RunAsync(db, ["--migrate-database"], output, output));
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connection, isolated, database);
        }
    }
}
