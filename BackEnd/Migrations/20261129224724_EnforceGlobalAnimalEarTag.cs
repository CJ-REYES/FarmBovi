using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FarmBovi.Api.Migrations
{
    /// <inheritdoc />
    public partial class EnforceGlobalAnimalEarTag : Migration
    {
        internal const string MigrationId = "20261129224724_EnforceGlobalAnimalEarTag";
        internal const string NormalizedExpression = "TRIM(`Arete`)";

        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // Intercambiar los índices en un solo ALTER. Si hay duplicados históricos,
            // el motor rechaza el cambio completo y conserva los datos y el índice anterior.
            migrationBuilder.Sql(
                """
                ALTER TABLE `Animal`
                    ADD COLUMN `AreteNormalizado` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
                        GENERATED ALWAYS AS (TRIM(`Arete`)) STORED,
                    ADD UNIQUE INDEX `IX_Animal_AreteNormalizado` (`AreteNormalizado`),
                    DROP INDEX `IX_Animal_IdRancho_Arete`;
                """,
                suppressTransaction: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(
                """
                ALTER TABLE `Animal`
                    ADD UNIQUE INDEX `IX_Animal_IdRancho_Arete` (`IdRancho`, `Arete`),
                    DROP INDEX `IX_Animal_AreteNormalizado`,
                    DROP COLUMN `AreteNormalizado`;
                """,
                suppressTransaction: true);
        }
    }
}
