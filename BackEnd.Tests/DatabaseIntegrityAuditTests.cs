using System.Data.Common;
using FarmBovi.Api.Data;
using FarmBovi.Api.Models;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Metadata;
using Microsoft.EntityFrameworkCore.Migrations;
using MySql.Data.MySqlClient;
using Xunit;

namespace FarmBovi.Tests;

/// <summary>
/// Auditoría automatizada del modelo de datos, relaciones, integridad referencial,
/// restricciones CHECK, índices, auditoría, concurrencia y migraciones EF Core 10 / MariaDB.
/// </summary>
public sealed class DatabaseIntegrityAuditTests
{
    private const string DummyMySqlConnection =
        "Server=localhost;Port=3306;Database=farmbovi_model_audit;User ID=audit;Password=audit;";

    private static FarmDbContext CreateMySqlDesignContext() => new(
        new DbContextOptionsBuilder<FarmDbContext>()
            .UseMySQL(DummyMySqlConnection)
            .ReplaceService<IHistoryRepository, MariaDbCompatibleHistoryRepository>()
            .Options);

    private static FarmDbContext CreateInMemoryContext(string dbName) => new(
        new DbContextOptionsBuilder<FarmDbContext>()
            .UseInMemoryDatabase(dbName)
            .Options);

    [Fact]
    public void Modelo_NoTieneMigracionesPendientes_YConservaHistorialCompletoDeMigraciones()
    {
        using var db = CreateMySqlDesignContext();

        Assert.False(
            db.Database.HasPendingModelChanges(),
            "El modelo EF Core tiene cambios pendientes sin migración.");

        var migrations = db.Database.GetMigrations().ToList();
        Assert.Equal(20, migrations.Count);
        Assert.Equal("20261116071310_InitialMySqlModels", migrations[0]);
        Assert.Equal("20261116232038_AddSincronizacionYAuditoriaModels", migrations[1]);
        Assert.Equal("20261127085725_ExpandAnimalProcedenciaCatalog", migrations[10]);
        Assert.Equal("20261129070643_HardenDatabaseIntegrityAndAudit", migrations[11]);
        Assert.Equal("20261129224724_EnforceGlobalAnimalEarTag", migrations[12]);
        Assert.Equal("20261129232000_ReservePurgedAnimalEarTags", migrations[13]);
        Assert.Equal("20261130062412_SeparateBoviScaleWeights", migrations[14]);
        Assert.Equal("20261130063731_SeparatePasturesFromLots", migrations[15]);
        Assert.Equal("20261130070001_AddGenealogyLinkDocumentation", migrations[16]);
        Assert.Equal("20261201035502_AddRanchPersonnelAndPhotoDocumentation", migrations[17]);
        Assert.Equal("20261201052008_ProtectAppliedAnimalMovements", migrations[18]);
        Assert.Equal("20261202082900_TrackCattleProfileSelection", migrations[19]);

        // Orden cronológico estricto sin duplicados
        Assert.Equal(migrations.Count, migrations.Distinct(StringComparer.Ordinal).Count());
        Assert.Equal(migrations.OrderBy(m => m, StringComparer.Ordinal).ToList(), migrations);
    }

    [Fact]
    public void Modelo_SinEntidadesDuplicadas_TodosLosUuidSonChar36YSinCascadasDestructivas()
    {
        using var db = CreateMySqlDesignContext();
        var entityTypes = db.Model.GetEntityTypes().ToList();

        Assert.Equal(22, entityTypes.Count);
        Assert.Contains(entityTypes, entity => entity.ClrType == typeof(InvitacionPersonalRancho));

        // Ninguna tabla duplicada
        var tableNames = entityTypes.Select(e => e.GetTableName()).ToList();
        Assert.Equal(tableNames.Count, tableNames.Distinct(StringComparer.OrdinalIgnoreCase).Count());

        foreach (var entity in entityTypes)
        {
            var pk = entity.FindPrimaryKey();
            Assert.NotNull(pk);
            var pkProp = Assert.Single(pk!.Properties);
            Assert.Equal(typeof(Guid), pkProp.ClrType);
            Assert.Equal("char(36)", pkProp.GetColumnType());
            Assert.Equal(ValueGenerated.Never, pkProp.ValueGenerated);

            // Todas las columnas Guid/Guid? deben ser char(36)
            foreach (var prop in entity.GetProperties())
            {
                if (prop.ClrType == typeof(Guid) || prop.ClrType == typeof(Guid?))
                {
                    Assert.Equal("char(36)", prop.GetColumnType());
                }
            }

            // Cero cascadas destructivas: integridad histórica offline-first exige Restrict
            foreach (var fk in entity.GetForeignKeys())
            {
                Assert.NotEqual(DeleteBehavior.Cascade, fk.DeleteBehavior);
                Assert.Equal(DeleteBehavior.Restrict, fk.DeleteBehavior);
            }
        }
    }

    [Fact]
    public void Modelo_AuditoriaConcurrenciaRelacionesIndicesYCheckConstraints_EstanCompletos()
    {
        using var db = CreateMySqlDesignContext();

        var entitiesWithAuditAndConcurrency = new[]
        {
            typeof(Usuario),
            typeof(UsuarioRancho),
            typeof(Rancho),
            typeof(Lote),
            typeof(Potrero),
            typeof(Animal),
            typeof(Alimentacion),
            typeof(MovimientoAnimal),
            typeof(EventoSanitario),
            typeof(Tratamiento),
            typeof(Recordatorio),
            typeof(GenealogiaAnimal),
            typeof(ArchivoMultimedia),
            typeof(Pesaje),
            typeof(EventoReproductivo)
        };

        foreach (var clrType in entitiesWithAuditAndConcurrency)
        {
            var et = db.Model.FindEntityType(clrType)!;
            var updatedProp = et.FindProperty("ActualizadoEn");
            Assert.NotNull(updatedProp);
            Assert.Equal(typeof(DateTime), updatedProp!.ClrType);
            Assert.False(updatedProp.IsNullable);

            var versionProp = et.FindProperty("VersionRegistro");
            Assert.NotNull(versionProp);
            Assert.True(versionProp!.IsConcurrencyToken, $"{clrType.Name}.VersionRegistro debe ser ConcurrencyToken.");
        }

        // EventoSeguridadSesion debe tener las 3 FKs (Usuario, SesionDispositivo, DispositivoUsuario)
        var secEvent = db.Model.FindEntityType(typeof(EventoSeguridadSesion))!;
        var secFkTargets = secEvent.GetForeignKeys().Select(fk => fk.PrincipalEntityType.ClrType).ToHashSet();
        Assert.Contains(typeof(Usuario), secFkTargets);
        Assert.Contains(typeof(SesionDispositivo), secFkTargets);
        Assert.Contains(typeof(DispositivoUsuario), secFkTargets);

        // CambioServidor: índice compuesto Pull/Auditoría por entidad + unicidad 1:1 en IdOperacion
        var cambio = db.Model.FindEntityType(typeof(CambioServidor))!;
        var opIndex = cambio.GetIndexes().Single(ix => ix.Properties.Select(p => p.Name).SequenceEqual(["IdOperacion"]));
        Assert.True(opIndex.IsUnique);
        Assert.Contains(
            cambio.GetIndexes(),
            ix => ix.Properties.Select(p => p.Name).SequenceEqual(["IdRancho", "Entidad", "OcurrioEn", "IdCambio"]));

        // Verificar CHECK constraints clave en el modelo relacional de tiempo de diseño
        var designModel = db.GetService<IDesignTimeModel>().Model;
        var allChecks = designModel.GetEntityTypes()
            .SelectMany(et => et.GetCheckConstraints().Select(c => $"{et.GetTableName()}.{c.Name}"))
            .ToHashSet(StringComparer.Ordinal);

        var requiredChecks = new[]
        {
            "Usuario.CK_Usuario_VersionRegistro_Positiva",
            "UsuarioRancho.CK_UsuarioRancho_Fechas",
            "UsuarioRancho.CK_UsuarioRancho_VersionRegistro_Positiva",
            "Alimentacion.CK_Alimentacion_Cantidad_Positiva",
            "Alimentacion.CK_Alimentacion_Target_Exclusivo",
            "Alimentacion.CK_Alimentacion_Fechas",
            "Tratamiento.CK_Tratamiento_Dosis_Positiva",
            "Tratamiento.CK_Tratamiento_Fechas",
            "Recordatorio.CK_Recordatorio_Target_NoAmbos",
            "GenealogiaAnimal.CK_GenealogiaAnimal_ProgenitoresValidos",
            "ArchivoMultimedia.CK_ArchivoMultimedia_TamanoBytes_NoNegativo",
            "Pesaje.CK_Pesaje_PesoPorOrigen",
            "Pesaje.CK_Pesaje_ConfianzaModelo_Rango",
            "Potrero.CK_Potrero_VersionRegistro_Positiva",
            "EventoReproductivo.CK_EventoReproductivo_SementalDistinto",
            "CambioServidor.CK_CambioServidor_Version_Positiva",
            "RegistroSyncServidor.CK_RegistroSyncServidor_VersionResultante_Positiva"
        };

        foreach (var check in requiredChecks)
        {
            Assert.Contains(check, allChecks);
        }
    }

    [Fact]
    public async Task SaveChanges_ActualizaAutomaticamenteActualizadoEn_SinAlterarCreadoEn()
    {
        var dbName = $"audit-stamp-{Guid.NewGuid():N}";
        await using var db = CreateInMemoryContext(dbName);

        var createdAt = new DateTime(2026, 1, 10, 12, 0, 0, DateTimeKind.Utc);
        var user = new Usuario
        {
            IdUsuario = Guid.NewGuid(),
            Nombre = "Auditor",
            Correo = "auditor@farmbovi.test",
            Contrasena = "hash",
            Estado = "Activo",
            CreadoEn = createdAt
        };
        db.Usuarios.Add(user);
        await db.SaveChangesAsync();

        var afterInsert = user.ActualizadoEn;
        Assert.Equal(createdAt, user.CreadoEn);
        Assert.True(afterInsert >= createdAt);
        Assert.Equal(1L, user.VersionRegistro);

        await Task.Delay(15);
        user.Nombre = "Auditor Actualizado";
        user.VersionRegistro += 1;
        await db.SaveChangesAsync();

        Assert.Equal(createdAt, user.CreadoEn);
        Assert.True(user.ActualizadoEn > afterInsert);
        Assert.Equal(2L, user.VersionRegistro);
    }
}

[Collection("MySqlIntegration")]
public sealed class MariaDbDatabaseIntegrityIntegrationTests
{
    private sealed record SchemaSnapshot(
        List<string> Tables,
        List<string> Columns,
        List<string> Indexes,
        List<string> ForeignKeys,
        List<string> CheckConstraints);

    private static async Task<SchemaSnapshot> ReadSchemaSnapshotAsync(string connectionString, string dbName)
    {
        await using var conn = new MySqlConnection(connectionString);
        await conn.OpenAsync();

        var tables = await QueryLinesAsync(conn, """
            SELECT TABLE_NAME
            FROM INFORMATION_SCHEMA.TABLES
            WHERE TABLE_SCHEMA = @db AND TABLE_TYPE = 'BASE TABLE'
            ORDER BY TABLE_NAME;
            """, dbName);

        var columns = await QueryLinesAsync(conn, """
            SELECT CONCAT(
                TABLE_NAME, '.', COLUMN_NAME, '|',
                COLUMN_TYPE, '|',
                IS_NULLABLE
            )
            FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = @db
            ORDER BY TABLE_NAME, COLUMN_NAME;
            """, dbName);

        var indexes = await QueryLinesAsync(conn, """
            SELECT CONCAT(
                TABLE_NAME, '.', INDEX_NAME, '|unique=', IF(NON_UNIQUE = 0, '1', '0'), '|cols=',
                GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ',')
            )
            FROM INFORMATION_SCHEMA.STATISTICS
            WHERE TABLE_SCHEMA = @db
            GROUP BY TABLE_NAME, INDEX_NAME, NON_UNIQUE
            ORDER BY TABLE_NAME, INDEX_NAME;
            """, dbName);

        var foreignKeys = await QueryLinesAsync(conn, """
            SELECT CONCAT(
                kcu.TABLE_NAME, '.', kcu.CONSTRAINT_NAME, '|',
                kcu.COLUMN_NAME, '->', kcu.REFERENCED_TABLE_NAME, '.', kcu.REFERENCED_COLUMN_NAME, '|',
                rc.DELETE_RULE
            )
            FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
            JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc
              ON rc.CONSTRAINT_SCHEMA = kcu.TABLE_SCHEMA
             AND rc.TABLE_NAME = kcu.TABLE_NAME
             AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
            WHERE kcu.TABLE_SCHEMA = @db
              AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
            ORDER BY kcu.TABLE_NAME, kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION;
            """, dbName);

        var checks = await QueryLinesAsync(conn, """
            SELECT CONCAT(TABLE_NAME, '.', CONSTRAINT_NAME)
            FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
            WHERE TABLE_SCHEMA = @db
              AND CONSTRAINT_TYPE = 'CHECK'
            ORDER BY TABLE_NAME, CONSTRAINT_NAME;
            """, dbName);

        return new SchemaSnapshot(tables, columns, indexes, foreignKeys, checks);
    }

    private static async Task<List<string>> QueryLinesAsync(MySqlConnection conn, string sql, string dbName)
    {
        var list = new List<string>();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.Parameters.AddWithValue("@db", dbName);
        await using DbDataReader reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            list.Add(reader.GetString(0));
        }
        return list;
    }

    [MySqlIntegrationFact]
    public async Task MariaDB_InstalacionDesdeCeroVsActualizacionExistente_EsquemaIdenticoSinPerdidaDeRegistros()
    {
        var (freshConn, freshIso, freshDb) = await MySqlTestHelper.PrepareCleanDatabaseAsync("fb_audit_new");
        var (upgradeConn, upgradeIso, upgradeDb) = await MySqlTestHelper.PrepareCleanDatabaseAsync("fb_audit_upg");

        try
        {
            // 1. Instalación desde cero en BD 1
            await using (var db = MySqlTestHelper.CreateContext(freshConn))
            {
                await db.Database.MigrateAsync();
                Assert.False(db.Database.HasPendingModelChanges());
                Assert.Equal(db.Database.GetMigrations(), await db.Database.GetAppliedMigrationsAsync());
            }

            // 2. Instalación existente anterior al endurecimiento, con datos y una referencia huérfana en EventoSeguridadSesion.
            var userId = Guid.NewGuid();
            var ranchId = Guid.NewGuid();
            var loteId = Guid.NewGuid();
            var padreId = Guid.NewGuid();
            var animalId = Guid.NewGuid();
            var deviceId = Guid.NewGuid();
            var sessionId = Guid.NewGuid();
            var orphanEventId = Guid.NewGuid();
            var validEventId = Guid.NewGuid();

            await using (var db = MySqlTestHelper.CreateContext(upgradeConn))
            {
                var migrator = db.GetService<IMigrator>();
                await migrator.MigrateAsync("20261127085725_ExpandAnimalProcedenciaCatalog");
            }

            await using (var conn = new MySqlConnection(upgradeConn))
            {
                await conn.OpenAsync();
                await using var cmd = conn.CreateCommand();
                cmd.CommandText = """
                    INSERT INTO `Usuario` (`IdUsuario`, `Nombre`, `Correo`, `Contrasena`, `Estado`, `CreadoEn`)
                    VALUES (@u, 'Admin Upgrade', 'upgrade@farmbovi.test', 'hash', 'Activo', '2026-10-01 10:00:00.000000');

                    INSERT INTO `Rancho` (`IdRancho`, `Nombre`, `UbicacionGeneral`, `Estado`, `IdAutor`, `CreadoEn`, `VersionRegistro`)
                    VALUES (@r, 'Rancho Upgrade', 'Norte', 'Activo', @u, '2026-10-01 10:05:00.000000', 1);

                    INSERT INTO `UsuarioRancho` (`IdUsuarioRancho`, `IdUsuario`, `IdRancho`, `Rol`, `Estado`, `FechaAlta`)
                    VALUES (UUID(), @u, @r, 'Administrador', 'Activo', '2026-10-01 10:05:00.000000');

                    INSERT INTO `Lote` (`IdLote`, `IdRancho`, `Nombre`, `Estado`, `IdAutor`, `CreadoEn`, `VersionRegistro`)
                    VALUES (@l, @r, 'Lote Upgrade', 'Activo', @u, '2026-10-01 10:10:00.000000', 1);

                    INSERT INTO `Animal` (`IdAnimal`, `IdRancho`, `IdLote`, `Arete`, `Raza`, `Sexo`, `FechaIngreso`, `Procedencia`, `Estado`, `IdAutor`, `CreadoEn`, `VersionRegistro`)
                    VALUES
                        (@p, @r, @l, 'UPG-PAD', 'Brahman', 'Macho', '2024-01-01', 'PROPIO', 'Activo', @u, '2026-10-01 10:15:00.000000', 1),
                        (@a, @r, @l, 'UPG-001', 'Brahman', 'Hembra', '2026-01-01', 'PROPIO', 'Activo', @u, '2026-10-01 10:20:00.000000', 2);

                    INSERT INTO `GenealogiaAnimal` (`IdGenealogia`, `IdAnimal`, `IdPadre`, `IdAutor`, `CreadoEn`, `VersionRegistro`)
                    VALUES (UUID(), @a, @p, @u, '2026-10-01 10:25:00.000000', 1);

                    INSERT INTO `Pesaje` (`IdPesaje`, `IdAnimal`, `PesoRealKg`, `Fecha`, `FuenteBascula`, `Responsable`, `OrigenPesaje`, `IdAutor`, `CreadoEn`, `VersionRegistro`)
                    VALUES (UUID(), @a, 345.500, '2026-10-02 08:00:00.000000', 'Báscula', 'Operador', 'manual', @u, '2026-10-02 08:00:00.000000', 1);

                    INSERT INTO `Alimentacion` (`IdAlimentacion`, `IdAnimal`, `IdLote`, `Alimento`, `Racion`, `Cantidad`, `Unidad`, `Frecuencia`, `Inicio`, `IdAutor`, `CreadoEn`, `VersionRegistro`)
                    VALUES (UUID(), NULL, @l, 'Maíz', 'Diaria', 25.000, 'kg', 'Diaria', '2026-10-02 08:00:00.000000', @u, '2026-10-02 08:00:00.000000', 1);

                    INSERT INTO `DispositivoUsuario` (`IdDispositivoUsuario`, `IdUsuario`, `IdentificadorCliente`, `NombreDispositivo`, `Plataforma`, `Estado`, `RegistradoEnUtc`, `UltimaActividadUtc`)
                    VALUES (@d, @u, 'dev-upg-01', 'Pixel', 'android', 'Activo', '2026-10-01 10:00:00.000000', '2026-10-01 10:00:00.000000');

                    INSERT INTO `SesionDispositivo` (`IdSesion`, `IdUsuario`, `IdDispositivoUsuario`, `FamiliaTokenId`, `RefreshTokenHash`, `Estado`, `CreadaEnUtc`, `UltimaRevalidacionUtc`, `ExpiraEnUtc`, `VersionRegistro`)
                    VALUES (@s, @u, @d, UUID(), REPEAT('a', 64), 'Activa', '2026-10-01 10:00:00.000000', '2026-10-01 10:00:00.000000', '2026-12-01 10:00:00.000000', 1);

                    INSERT INTO `EventoSeguridadSesion` (`IdEvento`, `IdUsuario`, `IdSesion`, `IdDispositivoUsuario`, `TipoEvento`, `Detalle`, `OcurrioEnUtc`)
                    VALUES
                        (@evValid, @u, @s, @d, 'LOGIN_SUCCESS', 'Login válido', '2026-10-01 10:00:00.000000'),
                        (@evOrphan, @u, UUID(), UUID(), 'OFFLINE_REVALIDATION_REJECTED', 'Sesión inexistente previa', '2026-10-01 11:00:00.000000');
                    """;
                cmd.Parameters.AddWithValue("@u", userId.ToString("D"));
                cmd.Parameters.AddWithValue("@r", ranchId.ToString("D"));
                cmd.Parameters.AddWithValue("@l", loteId.ToString("D"));
                cmd.Parameters.AddWithValue("@p", padreId.ToString("D"));
                cmd.Parameters.AddWithValue("@a", animalId.ToString("D"));
                cmd.Parameters.AddWithValue("@d", deviceId.ToString("D"));
                cmd.Parameters.AddWithValue("@s", sessionId.ToString("D"));
                cmd.Parameters.AddWithValue("@evValid", validEventId.ToString("D"));
                cmd.Parameters.AddWithValue("@evOrphan", orphanEventId.ToString("D"));
                await cmd.ExecuteNonQueryAsync();
            }

            // 3. Ejecutar actualización incremental en BD 2 hasta el esquema final
            await using (var db = MySqlTestHelper.CreateContext(upgradeConn))
            {
                await db.Database.MigrateAsync();
                Assert.False(db.Database.HasPendingModelChanges());

                // Verificar conservación total de registros + backfill + saneamiento no destructivo
                var upgradedUser = await db.Usuarios.AsNoTracking().SingleAsync(u => u.IdUsuario == userId);
                Assert.Equal(1L, upgradedUser.VersionRegistro);
                Assert.Equal(upgradedUser.CreadoEn, upgradedUser.ActualizadoEn);

                var upgradedAnimal = await db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == animalId);
                Assert.Equal(2L, upgradedAnimal.VersionRegistro);
                Assert.Equal(upgradedAnimal.CreadoEn, upgradedAnimal.ActualizadoEn);

                Assert.Equal(2, await db.Animales.CountAsync());
                Assert.Equal(1, await db.Pesajes.CountAsync());
                Assert.Equal(1, await db.Alimentaciones.CountAsync());
                Assert.Equal(1, await db.GenealogiasAnimales.CountAsync());

                // El evento huérfano NO se borró; sus referencias huérfanas fueron saneadas a NULL
                var events = await db.EventosSeguridadSesion.AsNoTracking().ToListAsync();
                Assert.Equal(2, events.Count);
                var validEv = events.Single(e => e.IdEvento == validEventId);
                Assert.Equal(sessionId, validEv.IdSesion);
                Assert.Equal(deviceId, validEv.IdDispositivoUsuario);
                var orphanEv = events.Single(e => e.IdEvento == orphanEventId);
                Assert.Null(orphanEv.IdSesion);
                Assert.Null(orphanEv.IdDispositivoUsuario);
            }

            // 4. Comparación exacta de INFORMATION_SCHEMA entre instalación nueva y actualizada
            var freshSchema = await ReadSchemaSnapshotAsync(freshConn, freshDb);
            var upgradeSchema = await ReadSchemaSnapshotAsync(upgradeConn, upgradeDb);

            Assert.Equal(freshSchema.Tables, upgradeSchema.Tables);
            Assert.Equal(freshSchema.Columns, upgradeSchema.Columns);
            Assert.Equal(freshSchema.Indexes, upgradeSchema.Indexes);
            Assert.Equal(freshSchema.ForeignKeys, upgradeSchema.ForeignKeys);
            Assert.Equal(freshSchema.CheckConstraints, upgradeSchema.CheckConstraints);
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(freshConn, freshIso, freshDb);
            await MySqlTestHelper.CleanupDatabaseAsync(upgradeConn, upgradeIso, upgradeDb);
        }
    }

    [MySqlIntegrationFact]
    public async Task MariaDB_ActualizacionCompletaDesdeMigracionInicial_EsquemaIdenticoAInstalacionNueva()
    {
        var (freshConn, freshIso, freshDb) = await MySqlTestHelper.PrepareCleanDatabaseAsync("fb_init_new");
        var (legacyConn, legacyIso, legacyDb) = await MySqlTestHelper.PrepareCleanDatabaseAsync("fb_init_leg");

        try
        {
            // 1. Instalación nueva desde cero
            await using (var db = MySqlTestHelper.CreateContext(freshConn))
            {
                await db.Database.MigrateAsync();
            }

            // 2. Instalación legada en InitialMySqlModels (IDs int) con datos previos
            await using (var db = MySqlTestHelper.CreateContext(legacyConn))
            {
                var migrator = db.GetService<IMigrator>();
                await migrator.MigrateAsync("20261116071310_InitialMySqlModels");
            }

            await using (var conn = new MySqlConnection(legacyConn))
            {
                await conn.OpenAsync();
                await using var cmd = conn.CreateCommand();
                cmd.CommandText = """
                    INSERT INTO `Usuario` (`Id`, `Nombre`, `Correo`, `Contrasena`, `Estado`)
                    VALUES (1, 'Legacy Admin', 'legacy-init@farmbovi.test', 'hash', 'Activo');

                    INSERT INTO `Rancho` (`IdRancho`, `Nombre`, `UbicacionGeneral`, `Estado`, `IdAutor`, `CreadoEn`, `VersionRegistro`)
                    VALUES (1, 'Rancho Legacy', 'Este', 'Activo', 1, UTC_TIMESTAMP(6), 1);

                    INSERT INTO `UsuarioRancho` (`IdUsuarioRancho`, `IdUsuario`, `IdRancho`, `Rol`, `Estado`, `FechaAlta`)
                    VALUES (1, 1, 1, 'Admin', 'Activo', UTC_TIMESTAMP(6));

                    INSERT INTO `Lote` (`IdLote`, `IdRancho`, `Nombre`, `Estado`, `IdAutor`, `FechaCreacion`, `VersionRegistro`)
                    VALUES (1, 1, 'Lote Legacy', 'Activo', 1, UTC_TIMESTAMP(6), 1);

                    INSERT INTO `Animal` (`IdAnimal`, `IdRancho`, `IdLote`, `Arete`, `Raza`, `Sexo`, `FechaIngreso`, `Procedencia`, `Estado`, `IdAutor`, `FechaCreacion`, `VersionRegistro`)
                    VALUES (1, 1, 1, 'LEG-001', 'Brahman', 'Hembra', UTC_TIMESTAMP(6), 'Rancho vecino legado', 'Activo', 1, UTC_TIMESTAMP(6), 1);
                    """;
                await cmd.ExecuteNonQueryAsync();
            }

            // 3. Migrar completamente desde InitialMySqlModels hasta la última migración
            await using (var db = MySqlTestHelper.CreateContext(legacyConn))
            {
                await db.Database.MigrateAsync();
                Assert.False(db.Database.HasPendingModelChanges());

                // Verificar conservación total de registros y normalización de procedencia + backfill ActualizadoEn
                var animal = await db.Animales.AsNoTracking().SingleAsync();
                Assert.Equal("LEG-001", animal.Arete);
                Assert.Equal("OTRO", animal.Procedencia);
                Assert.Contains("Rancho vecino legado", animal.ProcedenciaDetalleJson);
                Assert.True(animal.ActualizadoEn > DateTime.MinValue);
                Assert.Equal(1L, animal.VersionRegistro);
            }

            // 4. Comparación exacta de INFORMATION_SCHEMA entre instalación nueva y actualización completa desde InitialMySqlModels
            var freshSchema = await ReadSchemaSnapshotAsync(freshConn, freshDb);
            var legacySchema = await ReadSchemaSnapshotAsync(legacyConn, legacyDb);

            Assert.Equal(freshSchema.Tables, legacySchema.Tables);
            Assert.Equal(freshSchema.Columns, legacySchema.Columns);
            Assert.Equal(freshSchema.Indexes, legacySchema.Indexes);
            Assert.Equal(freshSchema.ForeignKeys, legacySchema.ForeignKeys);
            Assert.Equal(freshSchema.CheckConstraints, legacySchema.CheckConstraints);
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(freshConn, freshIso, freshDb);
            await MySqlTestHelper.CleanupDatabaseAsync(legacyConn, legacyIso, legacyDb);
        }
    }

    [MySqlIntegrationFact]
    public async Task MariaDB_RollbackYReaplicacion_ConservaDatosYRestauraIntegridad()
    {
        var (connStr, isIso, dbName) = await MySqlTestHelper.PrepareCleanDatabaseAsync("fb_audit_rb");

        try
        {
            var userId = Guid.NewGuid();
            var ranchId = Guid.NewGuid();

            await using (var db = MySqlTestHelper.CreateContext(connStr))
            {
                await db.Database.MigrateAsync();

                db.Usuarios.Add(new Usuario
                {
                    IdUsuario = userId,
                    Nombre = "Rollback User",
                    Correo = "rb@farmbovi.test",
                    Contrasena = "hash",
                    Estado = "Activo"
                });
                db.Ranchos.Add(new Rancho
                {
                    IdRancho = ranchId,
                    Nombre = "Rancho Rollback",
                    UbicacionGeneral = "Centro",
                    Estado = "Activo",
                    IdAutor = userId
                });
                db.UsuarioRanchos.Add(new UsuarioRancho
                {
                    IdUsuarioRancho = Guid.NewGuid(),
                    IdUsuario = userId,
                    IdRancho = ranchId,
                    Rol = "Admin",
                    Estado = "Activo"
                });
                await db.SaveChangesAsync();
            }

            // Rollback a la migración anterior
            await using (var db = MySqlTestHelper.CreateContext(connStr))
            {
                var migrator = db.GetService<IMigrator>();
                await migrator.MigrateAsync("20261127085725_ExpandAnimalProcedenciaCatalog");
                var appliedAfterDown = (await db.Database.GetAppliedMigrationsAsync()).ToList();
                Assert.Equal(11, appliedAfterDown.Count);
                Assert.DoesNotContain("20261129070643_HardenDatabaseIntegrityAndAudit", appliedAfterDown);
            }

            // Re-aplicar hasta el final y verificar integridad + cero pérdida de datos
            await using (var db = MySqlTestHelper.CreateContext(connStr))
            {
                await db.Database.MigrateAsync();
                Assert.False(db.Database.HasPendingModelChanges());
                Assert.Equal(1, await db.Usuarios.CountAsync(u => u.IdUsuario == userId));
                Assert.Equal(1, await db.Ranchos.CountAsync(r => r.IdRancho == ranchId));
                Assert.Equal(1, await db.UsuarioRanchos.CountAsync(ur => ur.IdRancho == ranchId));
            }
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connStr, isIso, dbName);
        }
    }

    [MySqlIntegrationFact]
    public async Task MariaDB_MotorRechazaViolacionesDeCheckConstraintsYClavesForaneas()
    {
        var (connStr, isIso, dbName) = await MySqlTestHelper.PrepareCleanDatabaseAsync("fb_audit_ck");

        try
        {
            var userId = Guid.NewGuid();
            var ranchId = Guid.NewGuid();
            var loteId = Guid.NewGuid();
            var animalId = Guid.NewGuid();
            var eventId = Guid.NewGuid();

            await using (var db = MySqlTestHelper.CreateContext(connStr))
            {
                await db.Database.MigrateAsync();

                db.Usuarios.Add(new Usuario { IdUsuario = userId, Nombre = "CK", Correo = "ck@farmbovi.test", Contrasena = "hash", Estado = "Activo" });
                db.Ranchos.Add(new Rancho { IdRancho = ranchId, Nombre = "Rancho CK", UbicacionGeneral = "Sur", Estado = "Activo", IdAutor = userId });
                db.Lotes.Add(new Lote { IdLote = loteId, IdRancho = ranchId, Nombre = "Lote CK", Estado = "Activo", IdAutor = userId });
                db.Animales.Add(new Animal
                {
                    IdAnimal = animalId,
                    IdRancho = ranchId,
                    IdLote = loteId,
                    Arete = "CK-01",
                    Raza = "Angus",
                    Sexo = "Hembra",
                    FechaIngreso = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc),
                    Procedencia = "PROPIO",
                    Estado = "Activo",
                    IdAutor = userId
                });
                db.EventosSanitarios.Add(new EventoSanitario
                {
                    IdEventoSanitario = eventId,
                    IdAnimal = animalId,
                    Tipo = "Vacuna",
                    Fecha = DateTime.UtcNow,
                    Responsable = "MVZ",
                    IdAutor = userId
                });
                await db.SaveChangesAsync();
            }

            await using var conn = new MySqlConnection(connStr);
            await conn.OpenAsync();

            static async Task AssertMySqlRejectsAsync(MySqlConnection connection, string sql)
            {
                await using var cmd = connection.CreateCommand();
                cmd.CommandText = sql;
                await Assert.ThrowsAsync<MySqlException>(() => cmd.ExecuteNonQueryAsync());
            }

            // 1. Pesaje con peso <= 0 rechazado por CK_Pesaje_PesoPorOrigen.
            await AssertMySqlRejectsAsync(conn, $"""
                INSERT INTO `Pesaje` (`IdPesaje`, `IdAnimal`, `PesoRealKg`, `Fecha`, `FuenteBascula`, `Responsable`, `OrigenPesaje`, `IdAutor`, `CreadoEn`, `ActualizadoEn`, `VersionRegistro`)
                VALUES (UUID(), '{animalId:D}', 0, UTC_TIMESTAMP(6), 'B', 'R', 'manual', '{userId:D}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6), 1);
                """);

            // 2. Alimentacion con ambos IdAnimal e IdLote rechazado por CK_Alimentacion_Target_Exclusivo
            await AssertMySqlRejectsAsync(conn, $"""
                INSERT INTO `Alimentacion` (`IdAlimentacion`, `IdAnimal`, `IdLote`, `Alimento`, `Racion`, `Cantidad`, `Unidad`, `Frecuencia`, `Inicio`, `IdAutor`, `CreadoEn`, `ActualizadoEn`, `VersionRegistro`)
                VALUES (UUID(), '{animalId:D}', '{loteId:D}', 'Maíz', 'R', 10, 'kg', 'Diaria', UTC_TIMESTAMP(6), '{userId:D}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6), 1);
                """);

            // 3. Tratamiento con dosis <= 0 rechazado por CK_Tratamiento_Dosis_Positiva
            await AssertMySqlRejectsAsync(conn, $"""
                INSERT INTO `Tratamiento` (`IdTratamiento`, `IdEventoSanitario`, `Producto`, `Dosis`, `UnidadDosis`, `Frecuencia`, `FechaInicio`, `Responsable`, `Estado`, `IdAutor`, `CreadoEn`, `ActualizadoEn`, `VersionRegistro`)
                VALUES (UUID(), '{eventId:D}', 'Med', -1, 'ml', '12h', UTC_TIMESTAMP(6), 'MVZ', 'Activo', '{userId:D}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6), 1);
                """);

            // 4. Genealogia auto-parentesco rechazada por CK_GenealogiaAnimal_ProgenitoresValidos
            await AssertMySqlRejectsAsync(conn, $"""
                INSERT INTO `GenealogiaAnimal` (`IdGenealogia`, `IdAnimal`, `IdPadre`, `IdAutor`, `CreadoEn`, `ActualizadoEn`, `VersionRegistro`)
                VALUES (UUID(), '{animalId:D}', '{animalId:D}', '{userId:D}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6), 1);
                """);

            // 5. EventoSeguridadSesion con IdSesion inexistente rechazado por FK_EventoSeguridadSesion_SesionDispositivo_IdSesion
            await AssertMySqlRejectsAsync(conn, $"""
                INSERT INTO `EventoSeguridadSesion` (`IdEvento`, `IdUsuario`, `IdSesion`, `TipoEvento`, `Detalle`, `OcurrioEnUtc`)
                VALUES (UUID(), '{userId:D}', '{Guid.NewGuid():D}', 'TEST', 'Huérfano', UTC_TIMESTAMP(6));
                """);

            // 6. Eliminación física de Rancho con hijos rechazada por FK RESTRICT
            await AssertMySqlRejectsAsync(conn, $"DELETE FROM `Rancho` WHERE `IdRancho` = '{ranchId:D}';");
        }
        finally
        {
            await MySqlTestHelper.CleanupDatabaseAsync(connStr, isIso, dbName);
        }
    }
}
