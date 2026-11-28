using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FarmBovi.Api.Migrations
{
    /// <inheritdoc />
    public partial class ExpandAnimalProcedenciaCatalog : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // 1. Agregar columna de detalle estructurado ANTES de acotar Procedencia a varchar(30)
            //    para poder migrar descripciones personalizadas sin pérdida de datos.
            migrationBuilder.AddColumn<string>(
                name: "ProcedenciaDetalleJson",
                table: "Animal",
                type: "longtext",
                nullable: true);

            // 2. Migración de datos existentes (compatible MySQL 8+ y MariaDB 10.6+):
            //    - Valores legados conocidos se normalizan al catálogo canónico en mayúsculas.
            //    - Textos libres legados se preservan en ProcedenciaDetalleJson.descripcionOtro con Procedencia = 'OTRO'.
            migrationBuilder.Sql("""
                UPDATE `Animal`
                SET
                    `ProcedenciaDetalleJson` = CASE
                        WHEN LOWER(TRIM(`Procedencia`)) NOT IN (
                            'propio', 'rancho', 'inventario propio',
                            'comprado', 'compra',
                            'nacido', 'nacimiento', 'nacimiento en rancho',
                            'donado', 'donacion', 'donación',
                            'transferido', 'traslado', 'transferencia',
                            'intercambio',
                            'heredado', 'herencia',
                            'otro'
                        ) AND TRIM(`Procedencia`) <> ''
                        THEN JSON_OBJECT('descripcionOtro', TRIM(`Procedencia`))
                        ELSE `ProcedenciaDetalleJson`
                    END,
                    `Procedencia` = CASE
                        WHEN LOWER(TRIM(`Procedencia`)) IN ('propio', 'rancho', 'inventario propio', '') THEN 'PROPIO'
                        WHEN LOWER(TRIM(`Procedencia`)) IN ('comprado', 'compra') THEN 'COMPRADO'
                        WHEN LOWER(TRIM(`Procedencia`)) IN ('nacido', 'nacimiento', 'nacimiento en rancho') THEN 'NACIDO'
                        WHEN LOWER(TRIM(`Procedencia`)) IN ('donado', 'donacion', 'donación') THEN 'DONADO'
                        WHEN LOWER(TRIM(`Procedencia`)) IN ('transferido', 'traslado', 'transferencia') THEN 'TRANSFERIDO'
                        WHEN LOWER(TRIM(`Procedencia`)) = 'intercambio' THEN 'INTERCAMBIO'
                        WHEN LOWER(TRIM(`Procedencia`)) IN ('heredado', 'herencia') THEN 'HEREDADO'
                        ELSE 'OTRO'
                    END;
                """);

            // 3. Acotar longitud al catálogo tipado y crear índice de consulta por procedencia.
            migrationBuilder.AlterColumn<string>(
                name: "Procedencia",
                table: "Animal",
                type: "varchar(30)",
                maxLength: 30,
                nullable: false,
                oldClrType: typeof(string),
                oldType: "varchar(250)",
                oldMaxLength: 250);

            migrationBuilder.CreateIndex(
                name: "IX_Animal_Procedencia",
                table: "Animal",
                column: "Procedencia");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_Animal_Procedencia",
                table: "Animal");

            migrationBuilder.AlterColumn<string>(
                name: "Procedencia",
                table: "Animal",
                type: "varchar(250)",
                maxLength: 250,
                nullable: false,
                oldClrType: typeof(string),
                oldType: "varchar(30)",
                oldMaxLength: 30);

            migrationBuilder.Sql("""
                UPDATE `Animal`
                SET `Procedencia` = COALESCE(
                    NULLIF(JSON_UNQUOTE(JSON_EXTRACT(`ProcedenciaDetalleJson`, '$.descripcionOtro')), ''),
                    `Procedencia`
                )
                WHERE `Procedencia` = 'OTRO' AND `ProcedenciaDetalleJson` IS NOT NULL;
                """);

            migrationBuilder.DropColumn(
                name: "ProcedenciaDetalleJson",
                table: "Animal");
        }
    }
}
