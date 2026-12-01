using FarmBovi.Api.Migrations;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using MySql.Data.MySqlClient;

namespace FarmBovi.Api.Data;

internal static class DatabaseMigrationCommand
{
    private const string Preflight = "--preflight-ear-tags";
    private const string Apply = "--migrate-database";
    private const string PreviousMigration = "20261129070643_HardenDatabaseIntegrityAndAudit";
    private const int Failure = 1;
    private const int Conflict = 2;

    public static bool IsRequested(string[] args) => args.FirstOrDefault() is Apply or Preflight;

    public static async Task<int> RunAsync(FarmDbContext db, string[] args, TextWriter output,
        TextWriter error, CancellationToken ct = default)
    {
        try
        {
            if (args is [Preflight] or [Preflight, "--details"])
            {
                var result = await EarTagPreflight.RunAsync(db, output, args.Length == 2, ct);
                return result.HasConflicts ? Conflict : 0;
            }
            if (args is not [Apply])
            {
                await error.WriteLineAsync("Uso: --migrate-database o --preflight-ear-tags [--details].");
                return Failure;
            }

            return await ApplyAsync(db, output, ct);
        }
        catch (MySqlException ex)
        {
            // Los mensajes del motor pueden contener aretes y datos de conexión.
            await error.WriteLineAsync($"Migración detenida. Código del motor: {ex.Number}.");
            return Failure;
        }
        catch (MigrationStateException ex)
        {
            await error.WriteLineAsync(ex.Message);
            return Failure;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            await error.WriteLineAsync($"Migración detenida: {ex.GetType().Name}. Revisa el esquema, permisos y configuración en el entorno autorizado.");
            return Failure;
        }
    }

    private static async Task<int> ApplyAsync(FarmDbContext db, TextWriter output, CancellationToken ct)
    {
        await db.Database.OpenConnectionAsync(ct);
        try
        {
            var history = db.GetService<IHistoryRepository>();
            // Mantiene el mismo bloqueo de EF durante preflight, recuperación y migración.
            // En ambos motores la sesión que ya posee el lock puede adquirirlo de nuevo.
            await using var migrationLock = await history.AcquireDatabaseLockAsync(ct);
            var applied = await ReadHistoryAsync(db, ct);
            var schema = await EarTagMigrationSchema.InspectAsync(db, ct);
            ValidateHistory(applied, schema);
            if ((await EarTagPreflight.RunAsync(db, output, details: false, ct)).HasConflicts)
                return Conflict;

            var recoverReservations = schema.HasReservationTable && !applied.Contains(ReservePurgedAnimalEarTags.MigrationId);
            if (recoverReservations)
            {
                if (!schema.HasInsertTrigger)
                    await db.Database.ExecuteSqlRawAsync(ReservePurgedAnimalEarTags.CreateAnimalGuard(
                        ReservePurgedAnimalEarTags.InsertTrigger, "INSERT"), ct);
                if (!schema.HasUpdateTrigger)
                    await db.Database.ExecuteSqlRawAsync(ReservePurgedAnimalEarTags.CreateAnimalGuard(
                        ReservePurgedAnimalEarTags.UpdateTrigger, "UPDATE"), ct);

                var recovered = await EarTagMigrationSchema.InspectAsync(db, ct);
                Require(recovered.HasGlobalIndex && recovered.HasReservationGuards,
                    "La migración de reservas sigue incompleta. No se actualizó su historial.");
            }

            if (schema.HasReservationTable)
                await EarTagMigrationProbe.VerifyAsync(db, ct);

            if (schema.HasGlobalIndex && !applied.Contains(EnforceGlobalAnimalEarTag.MigrationId))
            {
                await RecordVerifiedMigrationAsync(db, history, EnforceGlobalAnimalEarTag.MigrationId, ct);
                await output.WriteLineAsync("Historial del índice global recuperado tras verificar su definición.");
            }

            if (recoverReservations)
            {
                await RecordVerifiedMigrationAsync(db, history, ReservePurgedAnimalEarTags.MigrationId, ct);
                await output.WriteLineAsync("Migración de reservas recuperada. Tabla y reservas existentes conservadas.");
            }

            await RecoverableDomainMigrations.ApplyAsync(db, history, await ReadHistoryAsync(db, ct), output, ct);
            await RecoverableDomainMigrations.ApplyMovementProtectionAsync(db, history, await ReadHistoryAsync(db, ct), output, ct);
            await db.Database.MigrateAsync(ct);
            var finalHistory = await ReadHistoryAsync(db, ct);
            var finalSchema = await EarTagMigrationSchema.InspectAsync(db, ct);
            Require(finalHistory.Length == db.Database.GetMigrations().Count() &&
                finalSchema.HasGlobalIndex && finalSchema.HasReservationGuards,
                "La verificación posterior no pudo confirmar el historial y los objetos de aretes.");
            if (!schema.HasReservationTable)
                await EarTagMigrationProbe.VerifyAsync(db, ct);
            await output.WriteLineAsync("Migraciones verificadas: índice global, tabla de reservas, triggers e historial.");
            return 0;
        }
        finally
        {
            await db.Database.CloseConnectionAsync();
        }
    }

    private static async Task<string[]> ReadHistoryAsync(FarmDbContext db, CancellationToken ct)
    {
        var applied = (await db.Database.GetAppliedMigrationsAsync(ct)).ToArray();
        Require(applied.SequenceEqual(db.Database.GetMigrations().Take(applied.Length)),
            "El historial EF contiene migraciones desconocidas o fuera de la secuencia esperada.");
        return applied;
    }

    private static void ValidateHistory(string[] applied, EarTagMigrationSchema schema)
    {
        Require(!schema.HasGlobalIndex || applied.Contains(PreviousMigration),
            "Hay objetos de aretes sin el historial anterior requerido.");
        Require(!applied.Contains(EnforceGlobalAnimalEarTag.MigrationId) || schema.HasGlobalIndex,
            "El historial registra el índice global, pero su definición no está presente.");
        Require(!applied.Contains(ReservePurgedAnimalEarTags.MigrationId) || schema.HasReservationGuards,
            "El historial registra las reservas, pero faltan la tabla o los triggers requeridos.");
    }

    private static Task<int> RecordVerifiedMigrationAsync(
        FarmDbContext db, IHistoryRepository history, string migrationId, CancellationToken ct) =>
        db.Database.ExecuteSqlRawAsync(history.GetInsertScript(new HistoryRow(migrationId, ProductInfo.GetVersion())), ct);

    private static void Require(bool valid, string message)
    {
        if (!valid)
            throw new MigrationStateException(message);
    }
}

internal sealed class MigrationStateException(string message) : InvalidOperationException(message);
