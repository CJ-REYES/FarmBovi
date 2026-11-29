using FarmBovi.Api.Data;
using Microsoft.EntityFrameworkCore;
using MySql.Data.MySqlClient;

namespace FarmBovi.Api.Services;

internal static class AnimalEarTag
{
    public const string NormalizedColumn = "AreteNormalizado";
    public const string UniqueIndex = "IX_Animal_AreteNormalizado";
    public const string Collation = "utf8mb4_unicode_ci";
    public const string ConflictCode = "EAR_TAG_UNAVAILABLE";
    public const string ConflictDetail = "El arete indicado no está disponible. Revisa la identificación del bovino.";
    public const int MaxLength = 50;

    public static string Normalize(string? tag) => tag?.Trim() ?? string.Empty;

    public static Task<bool> IsAssignedToAnotherAsync(
        FarmDbContext db, string normalizedTag, Guid animalId, CancellationToken ct)
    {
        var others = db.Animales.AsNoTracking().Where(a => a.IdAnimal != animalId);
        if (db.Database.IsRelational())
        {
            return others.AnyAsync(a => EF.Property<string>(a, NormalizedColumn) == normalizedTag, ct);
        }

        return others.AnyAsync(
            a => string.Equals(a.Arete.Trim(), normalizedTag, StringComparison.OrdinalIgnoreCase), ct);
    }

    public static bool IsUniqueIndexViolation(DbUpdateException error) =>
        error.InnerException is MySqlException { Number: 1062 } cause &&
        (cause.Message.EndsWith($"'{UniqueIndex}'", StringComparison.OrdinalIgnoreCase) ||
         cause.Message.EndsWith($".{UniqueIndex}'", StringComparison.OrdinalIgnoreCase));
}
