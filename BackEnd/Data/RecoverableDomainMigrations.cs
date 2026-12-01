using System.Text.RegularExpressions;
using FarmBovi.Api.Migrations;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.EntityFrameworkCore.Migrations.Operations;

namespace FarmBovi.Api.Data;

/// <summary>
/// Reanuda los pasos físicos de las migraciones de pesos y potreros bajo el bloqueo
/// del migrador oficial. El historial se completa únicamente tras verificar su resultado.
/// </summary>
internal static class RecoverableDomainMigrations
{
    private const string Weights = "20261130062412_SeparateBoviScaleWeights";
    private const string Pastures = "20261130063731_SeparatePasturesFromLots";
    private const string BeforeMovementProtection = "20261201035502_AddRanchPersonnelAndPhotoDocumentation";
    private const string PriorWeightCheck = "CK_Pesaje_PesoRealKg_Positivo";

    public static async Task ApplyAsync(
        FarmDbContext db, IHistoryRepository history, string[] applied, TextWriter output, CancellationToken ct)
    {
        if (!applied.Contains(ReservePurgedAnimalEarTags.MigrationId))
            await db.GetService<IMigrator>().MigrateAsync(ReservePurgedAnimalEarTags.MigrationId, ct);

        var assembly = db.GetService<IMigrationsAssembly>();
        var generator = db.GetService<IMigrationsSqlGenerator>();
        foreach (var migrationId in new[] { Weights, Pastures })
        {
            var migration = assembly.CreateMigration(assembly.Migrations[migrationId], db.Database.ProviderName!);
            var model = db.GetService<IModelRuntimeInitializer>().Initialize(migration.TargetModel, designTime: true);
            var ddl = migration.UpOperations.Where(operation => operation is not SqlOperation { SuppressTransaction: false })
                .ToArray();
            var stepStates = await InspectAsync(db, ddl, ct);
            var completed = stepStates.TakeWhile(done => done).Count();
            if (stepStates.Skip(completed).Any(done => done))
                throw Incompatible("el orden de los pasos aplicados no coincide con el definido en EF");

            if (applied.Contains(migrationId))
            {
                if (completed != ddl.Length)
                    throw Incompatible("el historial EF registra una migración con pasos faltantes");
                continue;
            }

            if (migrationId == Weights && completed < ddl.Length)
            {
                foreach (var operation in ddl.Skip(completed).SkipLast(1))
                    await ExecuteAsync(operation);
                var transformation = migration.UpOperations.OfType<SqlOperation>()
                    .Where(operation => !operation.SuppressTransaction);
                await TransformWeightsAsync(db, transformation, ExecuteAsync, (AddCheckConstraintOperation)ddl[^1], ct);
                await ExecuteAsync(ddl[^1]);
            }
            else
            {
                foreach (var operation in ddl.Skip(completed))
                    await ExecuteAsync(operation);
            }

            if (!(await InspectAsync(db, ddl, ct)).All(done => done))
                throw Incompatible("la verificación posterior encontró pasos pendientes");
            if (migrationId == Weights)
                await VerifyWeightValuesAsync(db, ((AddCheckConstraintOperation)ddl[^1]).Sql, ct);

            await db.Database.ExecuteSqlRawAsync(
                history.GetInsertScript(new HistoryRow(migrationId, ProductInfo.GetVersion())), ct);
            if (completed > 0)
                await output.WriteLineAsync($"Migración {migrationId} recuperada y verificada.");

            async Task ExecuteAsync(MigrationOperation operation)
            {
                foreach (var command in generator.Generate([operation], model))
                    await db.Database.ExecuteSqlRawAsync(command.CommandText, ct);
            }
        }
    }

    internal static async Task ApplyMovementProtectionAsync(
        FarmDbContext db, IHistoryRepository history, string[] applied, TextWriter output, CancellationToken ct)
    {
        var migrationId = ProtectAppliedAnimalMovements.MigrationId;
        if (!applied.Contains(BeforeMovementProtection))
            await db.GetService<IMigrator>().MigrateAsync(BeforeMovementProtection, ct);

        var assembly = db.GetService<IMigrationsAssembly>();
        var migration = assembly.CreateMigration(assembly.Migrations[migrationId], db.Database.ProviderName!);
        var operations = migration.UpOperations.ToArray();
        var exists = (await InspectAsync(db, operations, ct)).Single();
        if (applied.Contains(migrationId))
        {
            if (!exists) throw Incompatible("el historial registra la procedencia del movimiento y falta su columna");
            return;
        }

        if (!exists)
        {
            var model = db.GetService<IModelRuntimeInitializer>().Initialize(migration.TargetModel, designTime: true);
            var generator = db.GetService<IMigrationsSqlGenerator>();
            foreach (var command in generator.Generate(operations, model))
                await db.Database.ExecuteSqlRawAsync(command.CommandText, ct);
        }

        if (!(await InspectAsync(db, operations, ct)).Single())
            throw Incompatible("la columna de procedencia del movimiento no pudo verificarse");

        await db.Database.ExecuteSqlRawAsync(
            history.GetInsertScript(new HistoryRow(migrationId, ProductInfo.GetVersion())), ct);
        if (exists)
            await output.WriteLineAsync($"Migración {migrationId} recuperada y verificada.");
    }

    private static async Task TransformWeightsAsync(
        FarmDbContext db,
        IEnumerable<SqlOperation> transformations,
        Func<MigrationOperation, Task> execute,
        AddCheckConstraintOperation finalCheck,
        CancellationToken ct)
    {
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        // Las filas pendientes pueden coexistir con filas ya transformadas. Nunca se
        // sobrescribe un destino que ya contiene un peso ni se resuelve una discrepancia.
        var inconsistent = await db.Database.SqlQueryRaw<int>("""
            SELECT EXISTS(
                SELECT 1 FROM `Pesaje`
                WHERE `PesoRealKg` IS NOT NULL AND (
                    `PesoRealKg` <= 0 OR `PesoEstimadoKg` IS NOT NULL OR `PesoOrigenNoConfirmadoKg` IS NOT NULL
                )
            ) AS Value
            """).ToListAsync(ct);
        if (inconsistent.Single() != 0)
            throw Incompatible("hay pesos originales y transformados en una misma fila");

        foreach (var transformation in transformations)
            await execute(transformation);
        await VerifyWeightValuesAsync(db, finalCheck.Sql, ct);
        await transaction.CommitAsync(ct);
    }

    private static async Task VerifyWeightValuesAsync(FarmDbContext db, string check, CancellationToken ct)
    {
        // La expresión viene del AddCheckConstraint de la migración compilada.
        var sql = string.Concat("SELECT EXISTS(SELECT 1 FROM `Pesaje` WHERE NOT COALESCE((", check, "), 0)) AS Value");
        var invalid = await db.Database.SqlQueryRaw<int>(sql).ToListAsync(ct);
        if (invalid.Single() != 0)
            throw Incompatible("hay pesajes cuya clasificación no se puede verificar sin cambiar datos");
    }

    private static async Task<bool[]> InspectAsync(
        FarmDbContext db, MigrationOperation[] operations, CancellationToken ct)
    {
        var schema = await Schema.ReadAsync(db, ct);
        return operations.Select(operation => operation switch
        {
            SqlOperation => !schema.HasCheck("Pesaje", PriorWeightCheck, "`PesoRealKg` > 0"),
            AlterColumnOperation column => schema.HasWeightColumnAlteration(column),
            AddColumnOperation column => schema.HasColumn(column),
            AddCheckConstraintOperation check => schema.HasCheck(check.Table, check.Name, check.Sql),
            CreateTableOperation table => schema.HasTable(table),
            CreateIndexOperation ix => schema.HasIndex(ix.Table, ix.Name, ix.IsUnique, ix.Columns),
            AddForeignKeyOperation fk => schema.HasForeignKey(fk),
            _ => throw Incompatible("una operación de estas migraciones no tiene una verificación definida")
        }).ToArray();
    }

    private static MigrationStateException Incompatible(string detail) =>
        new($"Recuperación de migración de dominio detenida: {detail}. Conserva el esquema y restaura una copia verificada en un entorno aislado antes de reintentar.");

    private sealed record Column(string TableName, string ColumnName, string ColumnType,
        string IsNullable, string? DefaultValue, string? Extra, string? CollationName);
    private sealed record TableDefinition(string TableName, string? Engine, string? CollationName);
    private sealed record IndexPart(string TableName, string IndexName, string? ColumnName,
        long Position, long NonUnique, long? PrefixLength, string IndexType, string? SortDirection);
    private sealed record ForeignKeyPart(string TableName, string ConstraintName, string ColumnName, long Position,
        string PrincipalTable, string PrincipalColumn, string SameSchema, string DeleteRule, string UpdateRule);
    private sealed record CheckDefinition(string TableName, string ConstraintName, string Clause, string Enforced);

    private sealed class Schema(
        List<Column> columns,
        List<TableDefinition> tables,
        List<IndexPart> indexes,
        List<ForeignKeyPart> foreignKeys,
        List<CheckDefinition> checks)
    {
        public static async Task<Schema> ReadAsync(FarmDbContext db, CancellationToken ct) => new(
            await db.Database.SqlQueryRaw<Column>("""
                SELECT TABLE_NAME AS TableName, COLUMN_NAME AS ColumnName,
                    COLUMN_TYPE AS ColumnType, IS_NULLABLE AS IsNullable,
                    CAST(COLUMN_DEFAULT AS CHAR) AS DefaultValue, EXTRA AS Extra, COLLATION_NAME AS CollationName
                FROM information_schema.COLUMNS
                WHERE TABLE_SCHEMA = DATABASE() AND (
                    TABLE_NAME IN ('Animal', 'MovimientoAnimal', 'Potrero')
                    OR (TABLE_NAME = 'Pesaje' AND COLUMN_NAME IN ('PesoRealKg', 'PesoEstimadoKg', 'PesoOrigenNoConfirmadoKg'))
                )
                """).ToListAsync(ct),
            await db.Database.SqlQueryRaw<TableDefinition>("""
                SELECT TABLE_NAME AS TableName, ENGINE AS Engine, TABLE_COLLATION AS CollationName
                FROM information_schema.TABLES
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('Animal', 'MovimientoAnimal', 'Potrero')
                """).ToListAsync(ct),
            await db.Database.SqlQueryRaw<IndexPart>("""
                SELECT TABLE_NAME AS TableName, INDEX_NAME AS IndexName, COLUMN_NAME AS ColumnName,
                    SEQ_IN_INDEX AS Position, NON_UNIQUE AS NonUnique, SUB_PART AS PrefixLength,
                    INDEX_TYPE AS IndexType, COLLATION AS SortDirection
                FROM information_schema.STATISTICS
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('Animal', 'MovimientoAnimal', 'Potrero')
                """).ToListAsync(ct),
            await db.Database.SqlQueryRaw<ForeignKeyPart>("""
                SELECT k.TABLE_NAME AS TableName, k.CONSTRAINT_NAME AS ConstraintName, k.COLUMN_NAME AS ColumnName,
                    k.ORDINAL_POSITION AS Position, k.REFERENCED_TABLE_NAME AS PrincipalTable,
                    k.REFERENCED_COLUMN_NAME AS PrincipalColumn,
                    IF(k.REFERENCED_TABLE_SCHEMA = DATABASE(), 'yes', 'no') AS SameSchema,
                    r.DELETE_RULE AS DeleteRule, r.UPDATE_RULE AS UpdateRule
                FROM information_schema.KEY_COLUMN_USAGE AS k
                JOIN information_schema.REFERENTIAL_CONSTRAINTS AS r
                    ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
                    AND r.TABLE_NAME = k.TABLE_NAME
                WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL
                    AND k.TABLE_NAME IN ('Animal', 'MovimientoAnimal', 'Potrero')
                """).ToListAsync(ct),
            await ReadChecksAsync(db, ct));

        private static Task<List<CheckDefinition>> ReadChecksAsync(FarmDbContext db, CancellationToken ct)
        {
            // MariaDB carece de la columna ENFORCED porque no admite CHECK NOT ENFORCED.
            var enforced = db.Database.GetDbConnection().ServerVersion.Contains("MariaDB", StringComparison.OrdinalIgnoreCase)
                ? "'YES'" : "t.ENFORCED";
            var sql = string.Concat("""
                SELECT t.TABLE_NAME AS TableName, t.CONSTRAINT_NAME AS ConstraintName, c.CHECK_CLAUSE AS Clause,
                """, enforced, """
                 AS Enforced
                FROM information_schema.TABLE_CONSTRAINTS AS t
                JOIN information_schema.CHECK_CONSTRAINTS AS c
                    ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME
                WHERE t.TABLE_SCHEMA = DATABASE() AND t.CONSTRAINT_TYPE = 'CHECK'
                    AND t.TABLE_NAME IN ('Pesaje', 'Potrero')
                """);
            return db.Database.SqlQueryRaw<CheckDefinition>(sql).ToListAsync(ct);
        }

        public bool HasWeightColumnAlteration(AlterColumnOperation expected)
        {
            var actual = FindColumn(expected) ?? throw Incompatible("falta Pesaje.PesoRealKg");
            if (ColumnMatches(actual, expected))
                return true;
            if (!ColumnMatches(actual, expected.OldColumn))
                throw Incompatible("Pesaje.PesoRealKg tiene una definición incompatible");
            return false;
        }

        public bool HasColumn(AddColumnOperation expected)
        {
            var actual = FindColumn(expected);
            if (actual is null)
                return false;
            if (!ColumnMatches(actual, expected))
                throw Incompatible($"la columna {expected.Table}.{expected.Name} tiene una definición incompatible");
            return true;
        }

        private Column? FindColumn(ColumnOperation expected) =>
            columns.SingleOrDefault(column => Equal(column.TableName, expected.Table) && Equal(column.ColumnName, expected.Name));

        private bool ColumnMatches(Column actual, ColumnOperation expected)
        {
            var type = Regex.Replace(actual.ColumnType, @"^bigint\([0-9]+\)$", "bigint", RegexOptions.IgnoreCase);
            return Equal(type, expected.ColumnType) && (actual.IsNullable == "YES") == expected.IsNullable &&
                (actual.DefaultValue is null || (expected.IsNullable && Equal(actual.DefaultValue, "NULL"))) &&
                string.IsNullOrEmpty(actual.Extra) &&
                (actual.CollationName is null ||
                    Equal(actual.CollationName, tables.SingleOrDefault(table => Equal(table.TableName, actual.TableName))?.CollationName));
        }

        public bool HasTable(CreateTableOperation expected)
        {
            var actual = tables.SingleOrDefault(table => Equal(table.TableName, expected.Name));
            if (actual is null)
                return false;
            if (!Equal(actual.Engine, "InnoDB") || !actual.CollationName.HasPrefix("utf8mb4_") ||
                columns.Count(column => Equal(column.TableName, expected.Name)) != expected.Columns.Count ||
                expected.Columns.Any(column => !HasColumn(column)) ||
                !HasIndex(expected.Name, "PRIMARY", true, expected.PrimaryKey!.Columns) ||
                expected.UniqueConstraints.Any(key => !HasIndex(expected.Name, key.Name, true, key.Columns)) ||
                expected.CheckConstraints.Any(check => !HasCheck(expected.Name, check.Name, check.Sql)) ||
                expected.ForeignKeys.Any(key => !HasForeignKey(key)))
                throw Incompatible($"la tabla {expected.Name} tiene una definición incompatible");
            return true;
        }

        public bool HasCheck(string table, string name, string expected)
        {
            var check = checks.SingleOrDefault(item => Equal(item.TableName, table) && Equal(item.ConstraintName, name));
            if (check is null)
                return false;
            if (check.Enforced != "YES" || !CheckExpression.Matches(check.Clause, expected))
                throw Incompatible($"la restricción {name} tiene una definición incompatible");
            return true;
        }

        public bool HasIndex(string table, string name, bool unique, string[] names)
        {
            var parts = indexes.Where(part => Equal(part.TableName, table) && Equal(part.IndexName, name))
                .OrderBy(part => part.Position).ToArray();
            if (parts.Length == 0)
                return false;
            if (parts.Length != names.Length || parts.Where((part, i) =>
                    !Equal(part.ColumnName, names[i]) || part.Position != i + 1 ||
                    (part.NonUnique == 0) != unique || part.PrefixLength is not null ||
                    !Equal(part.IndexType, "BTREE") || part.SortDirection != "A").Any())
                throw Incompatible($"el índice {name} tiene una definición incompatible");
            return true;
        }

        public bool HasForeignKey(AddForeignKeyOperation expected)
        {
            var parts = foreignKeys.Where(part =>
                    Equal(part.TableName, expected.Table) && Equal(part.ConstraintName, expected.Name))
                .OrderBy(part => part.Position).ToArray();
            if (parts.Length == 0)
                return false;
            if (parts.Length != expected.Columns.Length || parts.Where((part, i) =>
                    part.Position != i + 1 || !Equal(part.ColumnName, expected.Columns[i]) ||
                    !Equal(part.PrincipalTable, expected.PrincipalTable) ||
                    !Equal(part.PrincipalColumn, expected.PrincipalColumns![i]) ||
                    part.SameSchema != "yes" || part.DeleteRule is not ("RESTRICT" or "NO ACTION") ||
                    part.UpdateRule is not ("RESTRICT" or "NO ACTION")).Any())
                throw Incompatible($"la relación {expected.Name} tiene una definición incompatible");
            return true;
        }
    }

    // Conserva la agrupación lógica, ignorando solo paréntesis redundantes y el
    // prefijo de charset que MySQL añade a los literales de los CHECK.
    private sealed class CheckExpression(string raw)
    {
        private readonly string[] tokens = Regex.Matches(DecodeCatalogLiterals(raw),
                @"(?<charset>_[a-z0-9]+(?='))|'(?:''|[^'])*'|`[^`]+`|[^\s()`'=<>]+|[()=<>]+", RegexOptions.IgnoreCase)
            .Where(match => !match.Groups["charset"].Success)
            .Select(match => match.Value)
            .SelectMany(token => token.All(c => c is '(' or ')') ? token.Select(c => c.ToString()) : [token])
            .Select(token => token.StartsWith('\'') ? token : token.Trim('`').ToUpperInvariant())
            .ToArray();
        private int index;

        private static string DecodeCatalogLiterals(string text) =>
            Regex.Replace(text, @"(_[a-z0-9]+)\\'([a-z0-9_]+)\\'", "$1'$2'", RegexOptions.IgnoreCase);

        public static bool Matches(string actual, string expected)
        {
            var left = new CheckExpression(actual);
            var right = new CheckExpression(expected);
            return left.Parse("OR") == right.Parse("OR") && left.index == left.tokens.Length && right.index == right.tokens.Length;
        }

        private string? Current => index < tokens.Length ? tokens[index] : null;

        private string Parse(string op)
        {
            var expression = op == "OR" ? Parse("AND") : ParseAtom();
            while (Current == op)
            {
                index++;
                var next = op == "OR" ? Parse("AND") : ParseAtom();
                expression = $"{op}[{Unwrap(expression, op)}|{Unwrap(next, op)}]";
            }
            return expression;
        }

        private static string Unwrap(string expression, string op) =>
            expression.StartsWith(op + "[", StringComparison.Ordinal) ? expression[(op.Length + 1)..^1] : expression;

        private string ParseAtom()
        {
            if (Current == "(")
            {
                index++;
                var expression = Parse("OR");
                if (Current != ")")
                    throw Incompatible("el CHECK contiene una expresión que no se puede verificar");
                index++;
                return expression;
            }
            var start = index;
            while (Current is not (null or ")" or "AND" or "OR"))
                index++;
            return string.Join(" ", tokens[start..index]);
        }
    }

    private static bool Equal(string? first, string? second) =>
        string.Equals(first, second, StringComparison.OrdinalIgnoreCase);

    private static bool HasPrefix(this string? value, string prefix) =>
        value?.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) == true;
}
