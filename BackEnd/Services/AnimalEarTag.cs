using System.Text;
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

    public static string Normalize(string? tag) => tag?.Trim(' ') ?? string.Empty;

    public static bool ExceedsMaxLength(string tag) => tag.EnumerateRunes().Count() > MaxLength;

    public static bool MatchesCreateReplay(string stored, string submitted)
    {
        var normalized = Normalize(stored);
        // Antes de 559d407 las altas quitaban todo espacio Unicode. Solo el reenvío
        // permite comparar con esa forma histórica. Las escrituras usan Normalize.
        return string.Equals(normalized, submitted, StringComparison.Ordinal) ||
            string.Equals(normalized, submitted.Trim(), StringComparison.Ordinal);
    }

    public static async Task<bool> IsUnavailableAsync(
        FarmDbContext db, string normalizedTag, Guid animalId, CancellationToken ct)
    {
        var others = db.Animales.AsNoTracking().Where(a => a.IdAnimal != animalId);
        if (db.Database.IsRelational())
        {
            var reserved = await db.Database.SqlQuery<int>(
                $"SELECT 1 AS `Value` FROM `AreteReservado` WHERE `Arete` = {normalizedTag}").AnyAsync(ct);
            return reserved || await others.AnyAsync(a => EF.Property<string>(a, NormalizedColumn) == normalizedTag, ct);
        }

        return await others.AnyAsync(
            a => string.Equals(a.Arete.Trim(' '), normalizedTag, StringComparison.OrdinalIgnoreCase), ct);
    }

    public static bool IsAvailabilityViolation(DbUpdateException error) =>
        error.InnerException is MySqlException cause &&
        (cause.Number == 1644 && cause.Message == "EAR_TAG_RESERVED" ||
         cause.Number == 1062 &&
         (cause.Message.EndsWith($"'{UniqueIndex}'", StringComparison.OrdinalIgnoreCase) ||
          cause.Message.EndsWith($".{UniqueIndex}'", StringComparison.OrdinalIgnoreCase)));
}
