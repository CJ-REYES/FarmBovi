using System.Data.Common;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using FarmBovi.Api.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;
using Microsoft.EntityFrameworkCore.Storage;
using MySql.Data.MySqlClient;

internal sealed class DemoDatabase(MySqlConnection session, FarmDbContext db, bool presentation = false)
{
    private string ManifestTable => presentation ? "__GanaBiviPresentation" : "__GanaBiviDemo";
    private const string MigrationTable = "__EFMigrationsHistory";
    private static readonly HashSet<string> SessionTables = new(StringComparer.Ordinal)
    {
        "DispositivoUsuario", "SesionDispositivo", "TokenRenovacionHistorial", "EventoSeguridadSesion"
    };

    internal async Task CheckTarget(DemoConfig config, CancellationToken ct)
    {
        var identity = (await Rows("SELECT DATABASE(), @@hostname, @@port, VERSION(), CURRENT_USER()", ct)).Single();
        DemoConfig.Require((string)identity[0] == config.Database && (string)identity[1] == config.Hostname &&
            Convert.ToUInt32(identity[2], CultureInfo.InvariantCulture) == config.Port &&
            (string)identity[4] == config.Account + "@127.0.0.1",
            "La identidad del servidor, del esquema o de la cuenta no coincide con la configuración local.");

        var grants = await Rows("SHOW GRANTS", ct);
        var schema = config.Database.Replace("_", "\\_", StringComparison.Ordinal);
        var databaseGrant = $"GRANT ALL PRIVILEGES ON `{schema}`.* TO ";
        var grantee = $"`{config.Account}`@`127.0.0.1`";
        var lines = grants.Select(row => (string)row[0]).ToArray();
        DemoConfig.Require(lines.Count(line => line.StartsWith(databaseGrant, StringComparison.Ordinal)) == 1 &&
            lines.All(line => line.StartsWith($"GRANT USAGE ON *.* TO {grantee}", StringComparison.Ordinal) ||
                line == databaseGrant + grantee) &&
            lines.All(line => !line.Contains("WITH GRANT OPTION", StringComparison.OrdinalIgnoreCase)),
            "Usa una cuenta exclusiva con USAGE global y privilegios limitados al nombre exacto del esquema.");
        Console.WriteLine($"Destino confirmado: {config.Database}, 127.0.0.1:{config.Port}, motor {identity[3]}.");
    }

    internal async Task AcquireLock(string database, CancellationToken ct)
    {
        var rows = await Rows("SELECT GET_LOCK(@lock, 0)", ct, parameters: [("@lock", $"GanaBivi.Demo:{database}")]);
        DemoConfig.Require(Convert.ToInt32(rows.Single()[0], CultureInfo.InvariantCulture) == 1,
            "El esquema ya tiene una operación de demostración en curso.");
    }

    internal async Task<(string Configuration, string Digest)?> ReadManifest(CancellationToken ct, IDbContextTransaction? transaction = null)
    {
        var tables = await ExistingTables(ct, transaction);
        if (!tables.Contains(ManifestTable))
            return null;
        var rows = await Rows($"SELECT Configuration, Digest FROM `{ManifestTable}`", ct, transaction);
        DemoConfig.Require(rows.Count <= 1, "El manifiesto de demostración es incompatible.");
        return rows.Count == 0 ? null : ((string)rows[0][0], (string)rows[0][1]);
    }

    internal async Task CheckEmpty(CancellationToken ct, IDbContextTransaction? transaction = null)
    {
        var tables = await ExistingTables(ct, transaction);
        foreach (var table in tables.Where(name => name != MigrationTable))
        {
            var rows = await Rows($"SELECT 1 FROM `{table}` LIMIT 1", ct, transaction);
            DemoConfig.Require(rows.Count == 0, $"El esquema ya contiene filas en {table}. Se requiere un esquema de demostración vacío.");
        }
    }

    internal Task CreateManifestTable(CancellationToken ct) =>
        Execute($"""
            CREATE TABLE IF NOT EXISTS `{ManifestTable}` (
                Id TINYINT NOT NULL PRIMARY KEY CHECK (Id = 1),
                Configuration CHAR(64) CHARACTER SET ascii NOT NULL,
                Digest CHAR(64) CHARACTER SET ascii NOT NULL{(presentation ? ", DatasetVersion INT NOT NULL, SourceSha CHAR(40) CHARACTER SET ascii NOT NULL" : "")}
            ) ENGINE=InnoDB
            """, ct);

    internal Task WriteManifest(string config, string digest, CancellationToken ct, IDbContextTransaction transaction) =>
        Execute($"INSERT INTO `{ManifestTable}` (Id, Configuration, Digest) VALUES (1, @config, @digest)",
            ct, transaction, [("@config", config), ("@digest", digest)]);

    internal Task WritePresentationManifest(string config, string digest, DatasetManifest dataset,
        CancellationToken ct, IDbContextTransaction transaction) =>
        Execute($"""
            INSERT INTO `{ManifestTable}` (Id, Configuration, Digest, DatasetVersion, SourceSha)
            VALUES (1, @config, @digest, @version, @source)
            """, ct, transaction, [("@config", config), ("@digest", digest),
                ("@version", dataset.FormatVersion.ToString(CultureInfo.InvariantCulture)), ("@source", dataset.SourceSha)]);

    internal async Task<(string Digest, Dictionary<string, int> Counts)> Fingerprint(CancellationToken ct,
        IDbContextTransaction? transaction = null)
    {
        var counts = new Dictionary<string, int>(StringComparer.Ordinal);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (var (table, key) in ModelTables().Where(item => !SessionTables.Contains(item.Table)))
        {
            hash.AppendData(Encoding.UTF8.GetBytes(table + "\n"));
            await using var command = Command($"SELECT * FROM `{table}` ORDER BY `{key}`", transaction, []);
            await using var reader = await command.ExecuteReaderAsync(ct);
            var values = new object[reader.FieldCount];
            var count = 0;
            while (await reader.ReadAsync(ct))
            {
                reader.GetValues(values);
                for (var column = 0; column < values.Length; column++)
                    if (values[column] is DBNull) values[column] = null!;
                hash.AppendData(JsonSerializer.SerializeToUtf8Bytes(values));
                count++;
            }
            counts.Add(table, count);
        }
        return (Convert.ToHexString(hash.GetHashAndReset()), counts);
    }

    internal async Task ValidateData(CancellationToken ct, IDbContextTransaction transaction)
    {
        var checks = await Rows("""
            SELECT
                (SELECT COUNT(*) FROM Usuario WHERE Estado = 'Activo' AND Correo LIKE 'productor%@example.test') = 15,
                (SELECT COUNT(*) FROM Rancho WHERE Estado = 'Activo' AND EliminadoEn IS NULL) = 30,
                (SELECT COUNT(*) FROM UsuarioRancho ur JOIN Rancho r USING (IdRancho)
                    WHERE Rol = 'Admin' AND ur.Estado = 'Activo' AND FechaBaja IS NULL AND ur.IdUsuario = r.IdAutor) = 30,
                NOT EXISTS (SELECT 1 FROM Usuario u LEFT JOIN Rancho r ON r.IdAutor=u.IdUsuario
                    GROUP BY u.IdUsuario HAVING COUNT(r.IdRancho) <> 2),
                (SELECT COUNT(*) FROM Animal WHERE Estado = 'Activo' AND EliminadoEn IS NULL) = 6750,
                (SELECT COUNT(DISTINCT Arete) FROM Animal) = 6750,
                (SELECT COUNT(*) FROM Lote) = 90,
                (SELECT COUNT(*) FROM Potrero) = 90,
                NOT EXISTS (SELECT 1 FROM Rancho r LEFT JOIN Lote l USING (IdRancho)
                    GROUP BY r.IdRancho HAVING COUNT(l.IdLote) <> 3),
                NOT EXISTS (SELECT 1 FROM Lote l LEFT JOIN Animal a USING (IdLote)
                    GROUP BY l.IdLote, l.Nombre HAVING COUNT(a.IdAnimal) <> CASE l.Nombre
                    WHEN 'Desarrollo' THEN 50 WHEN 'Producción' THEN 75 WHEN 'Cría' THEN 100 ELSE -1 END),
                NOT EXISTS (SELECT 1 FROM Animal a
                    LEFT JOIN Lote l USING (IdLote) LEFT JOIN Potrero p USING (IdPotrero)
                    WHERE l.IdRancho IS NULL OR p.IdRancho IS NULL OR a.IdRancho <> l.IdRancho OR a.IdRancho <> p.IdRancho
                        OR a.FechaNacimiento > a.FechaIngreso),
                NOT EXISTS (SELECT 1 FROM Animal a JOIN AreteReservado ar USING (Arete)),
                NOT EXISTS (SELECT 1 FROM Animal a LEFT JOIN Pesaje p USING (IdAnimal)
                    GROUP BY a.IdAnimal HAVING COUNT(p.IdPesaje) NOT BETWEEN 3 AND 6),
                NOT EXISTS (SELECT 1 FROM Pesaje p JOIN Animal a USING (IdAnimal)
                    WHERE p.PesoRealKg IS NULL OR p.PesoEstimadoKg IS NOT NULL OR p.PesoOrigenNoConfirmadoKg IS NOT NULL
                        OR p.OrigenPesaje <> 'manual' OR p.Fecha < a.FechaIngreso),
                NOT EXISTS (SELECT 1 FROM Animal a LEFT JOIN ArchivoMultimedia m USING (IdAnimal)
                    GROUP BY a.IdAnimal HAVING COUNT(m.IdArchivo) <> 1),
                NOT EXISTS (SELECT 1 FROM ArchivoMultimedia m JOIN Animal a USING (IdAnimal)
                    WHERE a.IdRancho <> m.IdRancho OR m.Estado <> 'Disponible' OR m.FechaCaptura < a.FechaIngreso),
                NOT EXISTS (SELECT 1 FROM Animal a LEFT JOIN EventoSanitario e USING (IdAnimal)
                    WHERE e.IdEventoSanitario IS NULL OR e.Fecha < a.FechaIngreso),
                NOT EXISTS (SELECT 1 FROM Animal a WHERE a.IdLote <> COALESCE((
                    SELECT m.IdLoteDestino FROM MovimientoAnimal m WHERE m.IdAnimal = a.IdAnimal AND m.Tipo IN ('Alta', 'CambioInterno')
                    ORDER BY m.Fecha DESC LIMIT 1), '') OR a.IdPotrero <> COALESCE((
                    SELECT m.IdPotreroDestino FROM MovimientoAnimal m WHERE m.IdAnimal = a.IdAnimal AND m.IdPotreroDestino IS NOT NULL
                    ORDER BY m.Fecha DESC LIMIT 1), '')),
                NOT EXISTS (SELECT 1 FROM MovimientoAnimal m JOIN Animal a USING (IdAnimal)
                    LEFT JOIN Lote o ON o.IdLote = m.IdLoteOrigen LEFT JOIN Lote d ON d.IdLote = m.IdLoteDestino
                    LEFT JOIN Potrero p ON p.IdPotrero = m.IdPotreroOrigen LEFT JOIN Potrero q ON q.IdPotrero = m.IdPotreroDestino
                    WHERE m.Fecha < a.FechaIngreso OR m.EsTransicionAplicada <> 1
                        OR (m.Tipo = 'CambioInterno' AND (m.IdLoteDestino IS NULL OR m.IdLoteOrigen = m.IdLoteDestino))
                        OR o.IdRancho <> a.IdRancho OR d.IdRancho <> a.IdRancho OR p.IdRancho <> a.IdRancho OR q.IdRancho <> a.IdRancho),
                NOT EXISTS (SELECT 1 FROM GenealogiaAnimal g JOIN Animal a USING (IdAnimal)
                    LEFT JOIN Animal p ON p.IdAnimal = g.IdPadre LEFT JOIN Animal m ON m.IdAnimal = g.IdMadre
                    WHERE (p.IdAnimal IS NOT NULL AND (p.Sexo <> 'Macho' OR p.IdRancho <> a.IdRancho OR p.FechaNacimiento >= a.FechaNacimiento))
                        OR (m.IdAnimal IS NOT NULL AND (m.Sexo <> 'Hembra' OR m.IdRancho <> a.IdRancho OR m.FechaNacimiento >= a.FechaNacimiento))),
                (SELECT COUNT(DISTINCT IdLote) FROM Alimentacion WHERE IdLote IS NOT NULL) = 90,
                NOT EXISTS (SELECT 1 FROM Alimentacion WHERE (IdAnimal IS NULL) = (IdLote IS NULL))
            """, ct, transaction);
        foreach (var (result, index) in checks.Single().Select((result, index) => (result, index)))
            DemoConfig.Require(Convert.ToInt32(result, CultureInfo.InvariantCulture) == 1,
                $"La comprobación SQL de integridad {index + 1} falló.");
    }

    internal async Task Report(Dictionary<string, int> counts, CancellationToken ct)
    {
        Console.WriteLine("Tabla\tFilas");
        foreach (var (table, count) in counts)
            Console.WriteLine($"{table}\t{count}");
        foreach (var table in SessionTables.Order(StringComparer.Ordinal))
            Console.WriteLine($"{table}\t{(await Rows($"SELECT COUNT(*) FROM `{table}`", ct)).Single()[0]}");
        var metrics = await Rows("""
            SELECT u.Correo, r.Nombre, l.Nombre, COUNT(a.IdAnimal)
            FROM Usuario u JOIN Rancho r ON r.IdAutor = u.IdUsuario JOIN Lote l USING (IdRancho)
            JOIN Animal a USING (IdLote)
            GROUP BY u.Correo, r.Nombre, l.Nombre ORDER BY u.Correo, r.Nombre, COUNT(a.IdAnimal)
            """, ct);
        Console.WriteLine("Usuario\tRancho\tLote\tBovinos activos");
        foreach (var row in metrics) Console.WriteLine(string.Join('\t', row));
        var size = await Rows("""
            SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE()
            """, ct);
        Console.WriteLine($"Bytes base (estimación del motor): {size.Single()[0]}");
    }

    private async Task<HashSet<string>> ExistingTables(CancellationToken ct, IDbContextTransaction? transaction = null)
    {
        var expected = ModelTables().Select(item => item.Table)
            .Append(MigrationTable).Append(ManifestTable).ToHashSet(StringComparer.Ordinal);
        var rows = await Rows("SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()", ct, transaction);
        var tables = new HashSet<string>(StringComparer.Ordinal);
        foreach (var row in rows)
        {
            var name = (string)row[0];
            DemoConfig.Require(expected.Contains(name) && row[1] is string engine &&
                engine.Equals("InnoDB", StringComparison.OrdinalIgnoreCase),
                "El esquema contiene objetos ajenos a las tablas transaccionales de GanaBivi.");
            tables.Add(name);
        }
        return tables;
    }

    private IEnumerable<(string Table, string Key)> ModelTables() =>
        db.Model.GetEntityTypes().Select(entity =>
        {
            var table = entity.GetTableName()!;
            return (Table: table, Key: entity.FindPrimaryKey()!.Properties.Single()
                .GetColumnName(StoreObjectIdentifier.Table(table, entity.GetSchema()))!);
        }).Append((Table: "AreteReservado", Key: "Arete")).OrderBy(item => item.Table, StringComparer.Ordinal);

    private async Task<List<object[]>> Rows(string sql, CancellationToken ct, IDbContextTransaction? transaction = null,
        (string Name, string Value)[]? parameters = null)
    {
        await using var command = Command(sql, transaction, parameters ?? []);
        await using var reader = await command.ExecuteReaderAsync(ct);
        var rows = new List<object[]>();
        while (await reader.ReadAsync(ct))
        {
            var values = new object[reader.FieldCount];
            reader.GetValues(values);
            rows.Add(values);
        }
        return rows;
    }

    private async Task Execute(string sql, CancellationToken ct, IDbContextTransaction? transaction = null,
        (string Name, string Value)[]? parameters = null)
    {
        await using var command = Command(sql, transaction, parameters ?? []);
        await command.ExecuteNonQueryAsync(ct);
    }

    private DbCommand Command(string sql, IDbContextTransaction? transaction, (string Name, string Value)[] parameters)
    {
        var connection = transaction is null ? session : db.Database.GetDbConnection();
        var command = connection.CreateCommand();
        command.CommandText = sql;
        command.CommandTimeout = 120;
        command.Transaction = transaction?.GetDbTransaction();
        foreach (var (name, value) in parameters)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = name;
            parameter.Value = value;
            command.Parameters.Add(parameter);
        }
        return command;
    }
}
