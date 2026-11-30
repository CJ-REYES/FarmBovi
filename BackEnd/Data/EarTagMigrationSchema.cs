using System.Text.RegularExpressions;
using FarmBovi.Api.Migrations;
using FarmBovi.Api.Services;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Data;

internal sealed record EarTagMigrationSchema(
    bool HasGlobalIndex,
    bool HasReservationTable,
    bool HasInsertTrigger,
    bool HasUpdateTrigger)
{
    private const string PreviousIndex = "IX_Animal_IdRancho_Arete";
    private static readonly Regex SqlTokens = new("'(?:''|[^'])*'|`[^`]+`|[a-zA-Z0-9_]+|[^\\s]",
        RegexOptions.CultureInvariant);

    public bool HasReservationGuards => HasReservationTable && HasInsertTrigger && HasUpdateTrigger;

    public static async Task<EarTagMigrationSchema> InspectAsync(FarmDbContext db, CancellationToken ct)
    {
        var columns = await db.Database.SqlQueryRaw<ColumnDefinition>("""
            SELECT TABLE_NAME AS TableName, COLUMN_NAME AS ColumnName, COLUMN_TYPE AS ColumnType,
                   COLLATION_NAME AS CollationName, IS_NULLABLE AS NullableColumn, EXTRA AS Extra,
                   GENERATION_EXPRESSION AS GenerationExpression
            FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND
                ((TABLE_NAME = 'Animal' AND COLUMN_NAME = 'AreteNormalizado') OR TABLE_NAME = 'AreteReservado')
            """).ToListAsync(ct);

        var indexes = await db.Database.SqlQueryRaw<IndexColumn>("""
            SELECT TABLE_NAME AS TableName, INDEX_NAME AS IndexName, COLUMN_NAME AS ColumnName,
                   SEQ_IN_INDEX AS Position, NON_UNIQUE AS NonUnique, SUB_PART AS PrefixLength,
                   INDEX_TYPE AS IndexType
            FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = DATABASE() AND
                ((TABLE_NAME = 'Animal' AND INDEX_NAME IN ('IX_Animal_AreteNormalizado', 'IX_Animal_IdRancho_Arete'))
                    OR TABLE_NAME = 'AreteReservado')
            """).ToListAsync(ct);

        var reservationTable = await db.Database.SqlQueryRaw<string>("""
            SELECT COALESCE(ENGINE, '') AS Value FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'AreteReservado'
            """).ToListAsync(ct);

        var triggers = await db.Database.SqlQueryRaw<TriggerDefinition>("""
            SELECT TRIGGER_NAME AS TriggerName, EVENT_OBJECT_TABLE AS TableName, EVENT_MANIPULATION AS Operation,
                   ACTION_TIMING AS Timing, ACTION_ORIENTATION AS Orientation, ACTION_STATEMENT AS Body
            FROM information_schema.TRIGGERS
            WHERE TRIGGER_SCHEMA = DATABASE() AND
                (TRIGGER_NAME IN ('TR_Animal_AreteReservado_Insert', 'TR_Animal_AreteReservado_Update')
                 OR (EVENT_OBJECT_TABLE = 'Animal' AND ACTION_TIMING = 'BEFORE'
                     AND EVENT_MANIPULATION IN ('INSERT', 'UPDATE')))
            """).ToListAsync(ct);

        var generated = columns.SingleOrDefault(c => SameName(c.TableName, "Animal"));
        var global = indexes.Where(i => SameName(i.IndexName, AnimalEarTag.UniqueIndex)).ToArray();
        var legacy = indexes.Where(i => SameName(i.IndexName, PreviousIndex)).ToArray();
        var hasGlobal = generated is not null || global.Length > 0;

        if (hasGlobal)
        {
            Require(generated is not null &&
                SameName(generated.ColumnName, AnimalEarTag.NormalizedColumn) &&
                IsTagColumn(generated) &&
                SameName(generated.Extra, "STORED GENERATED") &&
                NormalizeSql(generated.GenerationExpression) == NormalizeSql(EnforceGlobalAnimalEarTag.NormalizedExpression) &&
                IsUniqueIndex(global, AnimalEarTag.NormalizedColumn) && legacy.Length == 0,
                "La columna generada o el índice global de aretes tiene una definición incompatible.");
        }
        else if (legacy.Length > 0)
        {
            Require(IsUniqueIndex(legacy, "IdRancho", "Arete"), "El índice anterior de aretes tiene una definición incompatible.");
        }

        if (reservationTable.Count > 0)
        {
            var reserved = columns.Where(c => SameName(c.TableName, "AreteReservado")).ToArray();
            var primary = indexes.Where(i => SameName(i.TableName, "AreteReservado") && i.IndexName == "PRIMARY").ToArray();
            Require(hasGlobal && reservationTable.Count == 1 && SameName(reservationTable[0], "InnoDB") &&
                reserved is [var tag] && SameName(tag.ColumnName, "Arete") && IsTagColumn(tag) &&
                tag.NullableColumn == "NO" && string.IsNullOrEmpty(tag.Extra) && IsUniqueIndex(primary, "Arete"),
                "AreteReservado tiene una definición incompatible.");
        }

        var insert = HasExpectedTrigger(triggers, ReservePurgedAnimalEarTags.InsertTrigger, "INSERT");
        var update = HasExpectedTrigger(triggers, ReservePurgedAnimalEarTags.UpdateTrigger, "UPDATE");
        Require(triggers.Count == (insert ? 1 : 0) + (update ? 1 : 0) &&
            (reservationTable.Count > 0 || (!insert && !update)),
            "Los triggers de aretes tienen dependencias faltantes o hay otros triggers BEFORE de Animal.");

        return new EarTagMigrationSchema(hasGlobal, reservationTable.Count > 0, insert, update);
    }

    private static bool HasExpectedTrigger(List<TriggerDefinition> triggers, string name, string operation)
    {
        var trigger = triggers.SingleOrDefault(t => SameName(t.TriggerName, name));
        if (trigger is null)
            return false;

        Require(SameName(trigger.TableName, "Animal") && trigger.Operation == operation &&
                trigger.Timing == "BEFORE" && trigger.Orientation == "ROW" &&
                NormalizeSql(trigger.Body) == NormalizeSql(ReservePurgedAnimalEarTags.GuardBody),
            $"El trigger {name} tiene una definición incompatible.");
        return true;
    }

    private static bool IsTagColumn(ColumnDefinition column) =>
        SameName(column.ColumnType, "varchar(50)") && SameName(column.CollationName, AnimalEarTag.Collation);

    private static bool IsUniqueIndex(IndexColumn[] index, params string[] columns) =>
        index.Length == columns.Length && index.OrderBy(i => i.Position)
            .Select((part, i) => part.Position == i + 1 && part.NonUnique == 0 && part.PrefixLength is null &&
                SameName(part.IndexType, "BTREE") && SameName(part.ColumnName, columns[i])).All(valid => valid);

    private static bool SameName(string? left, string right) =>
        string.Equals(left, right, StringComparison.OrdinalIgnoreCase);

    private static string NormalizeSql(string? sql) =>
        string.Join(' ', SqlTokens.Matches((sql ?? "").Trim().TrimEnd(';')).Select(match =>
        {
            var token = match.Value;
            if (token[0] == '\'')
                return token;
            var name = token.Trim('`');
            return SameName(name, "AreteReservado") ? name : name.ToUpperInvariant();
        }));

    private static void Require(bool valid, string message)
    {
        if (!valid)
            throw new MigrationStateException(message);
    }

    private sealed record ColumnDefinition(string TableName, string ColumnName, string ColumnType,
        string? CollationName, string NullableColumn, string? Extra, string? GenerationExpression);

    private sealed record IndexColumn(string TableName, string IndexName, string? ColumnName,
        long Position, long NonUnique, long? PrefixLength, string IndexType);

    private sealed record TriggerDefinition(string TriggerName, string TableName, string Operation,
        string Timing, string Orientation, string Body);
}
