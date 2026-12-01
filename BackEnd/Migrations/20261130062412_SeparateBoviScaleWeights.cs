using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FarmBovi.Api.Migrations
{
    /// <inheritdoc />
    public partial class SeparateBoviScaleWeights : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(
                "ALTER TABLE `Pesaje` DROP CONSTRAINT `CK_Pesaje_PesoRealKg_Positivo`;",
                suppressTransaction: true);

            migrationBuilder.AlterColumn<decimal>(
                name: "PesoRealKg",
                table: "Pesaje",
                type: "decimal(10,3)",
                precision: 10,
                scale: 3,
                nullable: true,
                oldClrType: typeof(decimal),
                oldType: "decimal(10,3)",
                oldPrecision: 10,
                oldScale: 3);

            migrationBuilder.AddColumn<decimal>(
                name: "PesoEstimadoKg",
                table: "Pesaje",
                type: "decimal(10,3)",
                precision: 10,
                scale: 3,
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "PesoOrigenNoConfirmadoKg",
                table: "Pesaje",
                type: "decimal(10,3)",
                precision: 10,
                scale: 3,
                nullable: true);

            // Conservar los valores y UUID de todos los registros, incluidas las bajas.
            migrationBuilder.Sql("""
                UPDATE `Pesaje`
                SET `PesoEstimadoKg` = `PesoRealKg`, `PesoRealKg` = NULL
                WHERE `OrigenPesaje` = 'boviscale_ia' AND `PesoRealKg` IS NOT NULL
                    AND `PesoEstimadoKg` IS NULL AND `PesoOrigenNoConfirmadoKg` IS NULL;
                """);
            migrationBuilder.Sql("""
                UPDATE `Pesaje`
                SET `PesoOrigenNoConfirmadoKg` = `PesoRealKg`, `PesoRealKg` = NULL,
                    `OrigenPesaje` = 'historico_sin_verificar'
                WHERE `PesoRealKg` IS NOT NULL
                    AND `PesoEstimadoKg` IS NULL AND `PesoOrigenNoConfirmadoKg` IS NULL AND (
                    `OrigenPesaje` <> 'manual' OR
                    LOWER(LTRIM(`FuenteBascula`)) LIKE 'boviscale%' OR
                    LOWER(LTRIM(`Observaciones`)) LIKE 'validado boviscale ia%'
                );
                """);

            migrationBuilder.AddCheckConstraint(
                name: "CK_Pesaje_PesoPorOrigen",
                table: "Pesaje",
                sql: "(`OrigenPesaje` = 'manual' AND `PesoRealKg` IS NOT NULL AND `PesoRealKg` > 0\n    AND `PesoEstimadoKg` IS NULL AND `PesoOrigenNoConfirmadoKg` IS NULL)\nOR (`OrigenPesaje` = 'boviscale_ia' AND `PesoEstimadoKg` IS NOT NULL AND `PesoEstimadoKg` > 0\n    AND `PesoRealKg` IS NULL AND `PesoOrigenNoConfirmadoKg` IS NULL)\nOR (`OrigenPesaje` = 'historico_sin_verificar' AND `PesoOrigenNoConfirmadoKg` IS NOT NULL\n    AND `PesoOrigenNoConfirmadoKg` > 0 AND `PesoRealKg` IS NULL AND `PesoEstimadoKg` IS NULL)");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(
                "ALTER TABLE `Pesaje` DROP CONSTRAINT `CK_Pesaje_PesoPorOrigen`;",
                suppressTransaction: true);

            migrationBuilder.Sql("""
                UPDATE `Pesaje` SET `PesoRealKg` =
                    COALESCE(`PesoRealKg`, `PesoEstimadoKg`, `PesoOrigenNoConfirmadoKg`);
                """);

            migrationBuilder.DropColumn(
                name: "PesoEstimadoKg",
                table: "Pesaje");

            migrationBuilder.DropColumn(
                name: "PesoOrigenNoConfirmadoKg",
                table: "Pesaje");

            migrationBuilder.AlterColumn<decimal>(
                name: "PesoRealKg",
                table: "Pesaje",
                type: "decimal(10,3)",
                precision: 10,
                scale: 3,
                nullable: false,
                oldClrType: typeof(decimal),
                oldType: "decimal(10,3)",
                oldPrecision: 10,
                oldScale: 3,
                oldNullable: true);

            migrationBuilder.AddCheckConstraint(
                name: "CK_Pesaje_PesoRealKg_Positivo",
                table: "Pesaje",
                sql: "`PesoRealKg` > 0");
        }
    }
}
