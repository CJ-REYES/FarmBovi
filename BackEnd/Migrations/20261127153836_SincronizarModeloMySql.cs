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

            migrationBuilder.AddColumn<DateTime>(
                name: "CreadoEn",
                table: "usuario",
                type: "datetime(6)",
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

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

            migrationBuilder.AddColumn<decimal>(
                name: "ConfianzaModelo",
                table: "Pesaje",
                type: "decimal(5,4)",
                precision: 5,
                scale: 4,
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "IdArchivoMultimedia",
                table: "Pesaje",
                type: "char(36)",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "IdSolicitud",
                table: "Pesaje",
                type: "char(36)",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "VersionModelo",
                table: "Pesaje",
                type: "varchar(80)",
                maxLength: 80,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "Estado",
                table: "ArchivoMultimedia",
                type: "varchar(30)",
                maxLength: 30,
                nullable: false,
                defaultValue: "");

            migrationBuilder.AddColumn<string>(
                name: "Extension",
                table: "ArchivoMultimedia",
                type: "varchar(15)",
                maxLength: 15,
                nullable: false,
                defaultValue: "");

            migrationBuilder.AddColumn<DateTime>(
                name: "FechaCarga",
                table: "ArchivoMultimedia",
                type: "datetime(6)",
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<string>(
                name: "ProveedorAlmacenamiento",
                table: "ArchivoMultimedia",
                type: "varchar(40)",
                maxLength: 40,
                nullable: false,
                defaultValue: "");

            migrationBuilder.CreateIndex(
                name: "IX_Pesaje_IdArchivoMultimedia",
                table: "Pesaje",
                column: "IdArchivoMultimedia");

            migrationBuilder.CreateIndex(
                name: "IX_Pesaje_IdSolicitud",
                table: "Pesaje",
                column: "IdSolicitud",
                unique: true);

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
                name: "FK_Reproduccion_usuario_IdAutor",
                table: "Reproduccion",
                column: "IdAutor",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_Pesaje_ArchivoMultimedia_IdArchivoMultimedia",
                table: "Pesaje",
                column: "IdArchivoMultimedia",
                principalTable: "ArchivoMultimedia",
                principalColumn: "IdArchivo",
                onDelete: ReferentialAction.Restrict);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "CreadoEn",
                table: "usuario");

            migrationBuilder.DropForeignKey(
                name: "FK_Pesaje_ArchivoMultimedia_IdArchivoMultimedia",
                table: "Pesaje");

            migrationBuilder.DropForeignKey(
                name: "FK_Reproduccion_Animal_IdAnimal",
                table: "Reproduccion");

            migrationBuilder.DropForeignKey(
                name: "FK_Reproduccion_usuario_IdAutor",
                table: "Reproduccion");

            migrationBuilder.DropIndex(
                name: "IX_Reproduccion_IdAnimal",
                table: "Reproduccion");

            migrationBuilder.DropIndex(
                name: "IX_Reproduccion_IdAutor",
                table: "Reproduccion");

            migrationBuilder.DropIndex(
                name: "IX_Pesaje_IdArchivoMultimedia",
                table: "Pesaje");

            migrationBuilder.DropIndex(
                name: "IX_Pesaje_IdSolicitud",
                table: "Pesaje");

            migrationBuilder.DropColumn(
                name: "ConfianzaModelo",
                table: "Pesaje");

            migrationBuilder.DropColumn(
                name: "IdArchivoMultimedia",
                table: "Pesaje");

            migrationBuilder.DropColumn(
                name: "IdSolicitud",
                table: "Pesaje");

            migrationBuilder.DropColumn(
                name: "VersionModelo",
                table: "Pesaje");

            migrationBuilder.DropColumn(
                name: "Estado",
                table: "ArchivoMultimedia");

            migrationBuilder.DropColumn(
                name: "Extension",
                table: "ArchivoMultimedia");

            migrationBuilder.DropColumn(
                name: "FechaCarga",
                table: "ArchivoMultimedia");

            migrationBuilder.DropColumn(
                name: "ProveedorAlmacenamiento",
                table: "ArchivoMultimedia");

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
