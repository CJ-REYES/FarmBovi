using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Data;

internal sealed record EarTagPreflight(long DuplicateGroups, long DuplicateAnimals, long ReservedCollisions)
{
    // El índice calcula TRIM(Arete) y guarda su resultado con esta codificación y colación.
    // Se aplica la misma expresión incluso cuando la columna generada aún no existe.
    private const string Animals = """
        SELECT IdAnimal, CONVERT(TRIM(Arete) USING utf8mb4) COLLATE utf8mb4_unicode_ci AS Tag
        FROM Animal
        """;
    private const string Duplicates = """
        SELECT Tag, COUNT(*) AS Affected
        FROM Normalized GROUP BY Tag HAVING COUNT(*) > 1
        """;
    private const string ReservedMatches = """
        SELECT a.IdAnimal FROM Normalized a INNER JOIN AreteReservado r ON r.Arete = a.Tag
        """;

    public bool HasConflicts => DuplicateAnimals != 0 || ReservedCollisions != 0;

    public static async Task<EarTagPreflight> RunAsync(
        FarmDbContext db, TextWriter output, bool details, CancellationToken ct)
    {
        var tables = await db.Database.SqlQueryRaw<string>("""
            SELECT LOWER(TABLE_NAME) AS Value FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('Animal', 'AreteReservado')
            """).ToListAsync(ct);
        if (!tables.Contains("animal"))
        {
            if (tables.Contains("aretereservado"))
                throw new InvalidOperationException("AreteReservado existe sin la tabla Animal.");
            await output.WriteLineAsync("Preflight de aretes: esquema vacío.");
            return new EarTagPreflight(0, 0, 0);
        }

        const string groupQuery = "WITH Normalized AS (" + Animals + "), Duplicates AS (" + Duplicates + ") ";
        var groups = (await db.Database.SqlQueryRaw<DuplicateSummary>(groupQuery +
            "SELECT COUNT(*) AS DuplicateGroups, CAST(COALESCE(SUM(Affected), 0) AS SIGNED) AS DuplicateAnimals FROM Duplicates")
            .ToListAsync(ct)).Single();
        var hasReservations = tables.Contains("aretereservado");
        const string reservationQuery = "WITH Normalized AS (" + Animals + "), Conflicts AS (" + ReservedMatches + ") ";
        var reserved = hasReservations
            ? (await db.Database.SqlQueryRaw<long>(reservationQuery + "SELECT COUNT(*) AS Value FROM Conflicts")
                .ToListAsync(ct)).Single()
            : 0;

        var result = new EarTagPreflight(groups.DuplicateGroups, groups.DuplicateAnimals, reserved);
        await output.WriteLineAsync(
            $"Preflight de aretes: grupos duplicados={result.DuplicateGroups}, bovinos en grupos={result.DuplicateAnimals}, coincidencias con reservas={result.ReservedCollisions}.");

        if (details && result.HasConflicts)
        {
            var ids = await db.Database.SqlQueryRaw<DuplicateAnimal>(groupQuery +
                """
                SELECT CAST(a.IdAnimal AS CHAR(36)) AS AnimalId,
                       DENSE_RANK() OVER (ORDER BY d.Tag) AS GroupNumber
                FROM Normalized a JOIN Duplicates d ON a.Tag = d.Tag
                ORDER BY GroupNumber, AnimalId
                """).ToListAsync(ct);
            foreach (var animal in ids)
                await output.WriteLineAsync($"Duplicado grupo {animal.GroupNumber}: IdAnimal={animal.AnimalId}");

            if (reserved > 0)
            {
                var reservedIds = await db.Database.SqlQueryRaw<string>(reservationQuery +
                    "SELECT CAST(IdAnimal AS CHAR(36)) AS Value FROM Conflicts ORDER BY IdAnimal").ToListAsync(ct);
                foreach (var id in reservedIds)
                    await output.WriteLineAsync($"Coincidencia con reserva: IdAnimal={id}");
            }
        }

        return result;
    }

    private sealed record DuplicateSummary(long DuplicateGroups, long DuplicateAnimals);
    private sealed record DuplicateAnimal(string AnimalId, long GroupNumber);
}
