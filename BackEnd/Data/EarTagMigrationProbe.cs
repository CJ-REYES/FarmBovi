using Microsoft.EntityFrameworkCore;
using MySql.Data.MySqlClient;

namespace FarmBovi.Api.Data;

internal static class EarTagMigrationProbe
{
    public static async Task VerifyAsync(FarmDbContext db, CancellationToken ct)
    {
        // El catálogo valida la definición, pero el motor ejecuta los triggers con
        // los permisos de sus definidores. Ejecutar DML prueba ese acceso efectivo.
        var tables = await db.Database.SqlQueryRaw<string>("""
            SELECT LOWER(TABLE_NAME) AS Value
            FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND ENGINE = 'InnoDB'
              AND TABLE_NAME IN ('Animal', 'AreteReservado', 'Rancho', 'Usuario')
            """).ToListAsync(ct);
        if (tables.Count != 4)
            throw new MigrationStateException("La prueba de triggers requiere que sus tablas de prueba sean transaccionales.");

        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        try
        {
            var user = Guid.NewGuid();
            var ranch = Guid.NewGuid();
            var animal = Guid.NewGuid();
            var email = $"migracion-{user:N}@example.invalid";
            var available = $"ef-{Guid.NewGuid():N}";
            var reserved = $"ef-{Guid.NewGuid():N}";
            await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO Usuario (IdUsuario, Nombre, Correo, Contrasena, Estado, CreadoEn, ActualizadoEn, VersionRegistro)
                VALUES ({user}, 'Verificación EF', {email}, '!', 'Inactivo', UTC_TIMESTAMP(), UTC_TIMESTAMP(), 1)
                """, ct);
            await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO Rancho (IdRancho, Nombre, UbicacionGeneral, Estado, IdAutor, CreadoEn, ActualizadoEn, VersionRegistro)
                VALUES ({ranch}, 'Verificación EF', '', 'Activo', {user}, UTC_TIMESTAMP(), UTC_TIMESTAMP(), 1)
                """, ct);
            await db.Database.ExecuteSqlInterpolatedAsync($"INSERT INTO AreteReservado (Arete) VALUES ({reserved})", ct);

            FormattableString InsertAnimal(Guid id, string tag) => $"""
                INSERT INTO Animal (IdAnimal, IdRancho, IdAutor, Arete, Raza, Sexo, FechaIngreso, Procedencia, Estado,
                    CreadoEn, ActualizadoEn, VersionRegistro)
                VALUES ({id}, {ranch}, {user}, {tag}, 'Angus', 'Hembra', UTC_DATE(), 'PROPIO', 'Activo',
                    UTC_TIMESTAMP(), UTC_TIMESTAMP(), 1)
                """;

            await db.Database.ExecuteSqlInterpolatedAsync(InsertAnimal(animal, available), ct);
            await ExpectReservationRejectionAsync(db, InsertAnimal(Guid.NewGuid(), reserved), ct);
            await ExpectReservationRejectionAsync(db, $"UPDATE Animal SET Arete = {reserved} WHERE IdAnimal = {animal}", ct);
        }
        catch (MySqlException ex)
        {
            throw new MigrationStateException(
                $"Falló la prueba operativa de los triggers de aretes (código {ex.Number}). Revisa los permisos de sus definidores.");
        }
        finally
        {
            await transaction.RollbackAsync(CancellationToken.None);
        }
    }

    private static async Task ExpectReservationRejectionAsync(FarmDbContext db, FormattableString operation, CancellationToken ct)
    {
        try
        {
            await db.Database.ExecuteSqlInterpolatedAsync(operation, ct);
        }
        catch (MySqlException ex) when (ex.Number == 1644 && ex.Message == "EAR_TAG_RESERVED")
        {
            return;
        }

        throw new MigrationStateException("Un trigger permitió utilizar un arete reservado durante la prueba transaccional.");
    }
}
