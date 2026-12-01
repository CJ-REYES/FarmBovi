using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FarmBovi.Api.Migrations
{
    /// <inheritdoc />
    public partial class SincronizarModeloMySql : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // Compatible con bases donde la migración GUID -> INT ya se había aplicado
            // sin guardar un mapa. Esas filas reciben GUID de reversión; las relaciones
            // actuales se mantienen y no se eliminan registros.
            migrationBuilder.Sql(@"
                CREATE TABLE IF NOT EXISTS `__FarmBoviUsuarioIdMap` (
                    `OldGuid` char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
                    `NewIntId` int NOT NULL,
                    `LegacyCreadoEn` datetime(6) NULL,
                    PRIMARY KEY (`OldGuid`),
                    UNIQUE KEY `IX_FarmBoviUsuarioIdMap_NewIntId` (`NewIntId`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

                INSERT INTO `__FarmBoviUsuarioIdMap` (`OldGuid`, `NewIntId`, `LegacyCreadoEn`)
                SELECT UUID(), u.`Id`, NULL
                FROM `usuario` u
                LEFT JOIN `__FarmBoviUsuarioIdMap` m ON m.`NewIntId` = u.`Id`
                WHERE m.`NewIntId` IS NULL;
            ");

            // La conversión GUID -> INT conserva la fecha original en su tabla de mapeo.
            migrationBuilder.Sql(@"
                UPDATE `usuario` u
                INNER JOIN `__FarmBoviUsuarioIdMap` m ON m.`NewIntId` = u.`Id`
                SET u.`CreadoEn` = COALESCE(m.`LegacyCreadoEn`, UTC_TIMESTAMP(6));
            ");

            migrationBuilder.AlterColumn<decimal>(
                name: "PesoRealKg",
                table: "Pesaje",
                type: "decimal(10,3)",
                precision: 10,
                scale: 3,
                nullable: false,
                oldClrType: typeof(decimal),
                oldType: "decimal(10,2)",
                oldPrecision: 10,
                oldScale: 3);

            migrationBuilder.CreateIndex(
                name: "IX_Reproduccion_IdAnimal",
                table: "Reproduccion",
                column: "IdAnimal");

            migrationBuilder.CreateIndex(
                name: "IX_Reproduccion_IdAutor",
                table: "Reproduccion",
                column: "IdAutor");

            migrationBuilder.AddForeignKey(
                name: "FK_Reproduccion_Animal_IdAnimal",
                table: "Reproduccion",
                column: "IdAnimal",
                principalTable: "Animal",
                principalColumn: "IdAnimal",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_Reproduccion_Usuario_IdAutor",
                table: "Reproduccion",
                column: "IdAutor",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);

        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropForeignKey(
                name: "FK_Reproduccion_Usuario_IdAutor",
                table: "Reproduccion");

            migrationBuilder.DropForeignKey(
                name: "FK_Reproduccion_Animal_IdAnimal",
                table: "Reproduccion");

            migrationBuilder.DropIndex(
                name: "IX_Reproduccion_IdAnimal",
                table: "Reproduccion");

            migrationBuilder.DropIndex(
                name: "IX_Reproduccion_IdAutor",
                table: "Reproduccion");

            migrationBuilder.AlterColumn<decimal>(
                name: "PesoRealKg",
                table: "Pesaje",
                type: "decimal(10,2)",
                precision: 10,
                scale: 3,
                nullable: false,
                oldClrType: typeof(decimal),
                oldType: "decimal(10,3)",
                oldPrecision: 10,
                oldScale: 3);
        }
    }
}
