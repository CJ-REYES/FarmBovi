using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FarmBovi.Api.Migrations
{
    /// <inheritdoc />
    public partial class HardenDatabaseIntegrityAndAudit : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // 1. Agregar columnas de auditoría (ActualizadoEn) y concurrencia optimista (VersionRegistro)
            //    con valores por defecto seguros antes de poblar datos existentes.
            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "UsuarioRancho",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<long>(
                name: "VersionRegistro",
                table: "UsuarioRancho",
                type: "bigint",
                nullable: false,
                defaultValue: 1L);

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "Usuario",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<long>(
                name: "VersionRegistro",
                table: "Usuario",
                type: "bigint",
                nullable: false,
                defaultValue: 1L);

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "Tratamiento",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "Recordatorio",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "Rancho",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "Pesaje",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "MovimientoAnimal",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "Lote",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "GenealogiaAnimal",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "EventoSanitario",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "EventoReproductivo",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "ArchivoMultimedia",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "Animal",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<DateTime>(
                name: "ActualizadoEn",
                table: "Alimentacion",
                type: "datetime(6)",
                precision: 6,
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            // 2. Backfill no destructivo de ActualizadoEn y VersionRegistro + saneamiento de referencias
            //    huérfanas en EventoSeguridadSesion (jamás se eliminan registros existentes).
            migrationBuilder.Sql("""
                UPDATE `Usuario`
                SET `ActualizadoEn` = `CreadoEn`,
                    `VersionRegistro` = GREATEST(`VersionRegistro`, 1);

                UPDATE `UsuarioRancho`
                SET `ActualizadoEn` = COALESCE(`FechaBaja`, `FechaAlta`),
                    `VersionRegistro` = GREATEST(`VersionRegistro`, 1);

                UPDATE `Rancho` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `Lote` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `Animal` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `Alimentacion` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `MovimientoAnimal` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `EventoSanitario` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `Tratamiento` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `Recordatorio` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `GenealogiaAnimal` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `ArchivoMultimedia` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `Pesaje` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `EventoReproductivo` SET `ActualizadoEn` = COALESCE(`EliminadoEn`, `CreadoEn`), `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `SesionDispositivo` SET `VersionRegistro` = GREATEST(`VersionRegistro`, 1);
                UPDATE `RegistroSyncServidor` SET `VersionResultante` = GREATEST(`VersionResultante`, 1);
                UPDATE `CambioServidor` SET `Version` = GREATEST(`Version`, 1);

                -- Normalizar FechaBaja < FechaAlta si existiera algún registro legado inconsistente sin perder la fila
                UPDATE `UsuarioRancho`
                SET `FechaBaja` = `FechaAlta`
                WHERE `FechaBaja` IS NOT NULL AND `FechaBaja` < `FechaAlta`;

                -- Saneamiento no destructivo de referencias huérfanas en auditoría de seguridad antes de crear FKs
                UPDATE `EventoSeguridadSesion` e
                LEFT JOIN `SesionDispositivo` s ON e.`IdSesion` = s.`IdSesion`
                SET e.`IdSesion` = NULL
                WHERE e.`IdSesion` IS NOT NULL AND s.`IdSesion` IS NULL;

                UPDATE `EventoSeguridadSesion` e
                LEFT JOIN `DispositivoUsuario` d ON e.`IdDispositivoUsuario` = d.`IdDispositivoUsuario`
                SET e.`IdDispositivoUsuario` = NULL
                WHERE e.`IdDispositivoUsuario` IS NOT NULL AND d.`IdDispositivoUsuario` IS NULL;
                """);

            // 3. Reemplazo seguro de índices respaldando FKs en MySQL/MariaDB:
            //    - RegistroSyncServidor: crear índice compuesto con IdUsuario como prefijo ANTES de eliminar IX_RegistroSyncServidor_IdUsuario.
            migrationBuilder.CreateIndex(
                name: "IX_RegistroSyncServidor_IdUsuario_AplicadoEn",
                table: "RegistroSyncServidor",
                columns: new[] { "IdUsuario", "AplicadoEn" });

            migrationBuilder.DropIndex(
                name: "IX_RegistroSyncServidor_IdUsuario",
                table: "RegistroSyncServidor");

            migrationBuilder.CreateIndex(
                name: "IX_RegistroSyncServidor_IdRancho_IdDispositivo_AplicadoEn",
                table: "RegistroSyncServidor",
                columns: new[] { "IdRancho", "IdDispositivo", "AplicadoEn" });

            //    - CambioServidor: soltar FK temporalmente para reemplazar IX_CambioServidor_IdOperacion por índice UNIQUE.
            migrationBuilder.DropForeignKey(
                name: "FK_CambioServidor_RegistroSyncServidor_IdOperacion",
                table: "CambioServidor");

            migrationBuilder.DropIndex(
                name: "IX_CambioServidor_IdOperacion",
                table: "CambioServidor");

            migrationBuilder.CreateIndex(
                name: "IX_CambioServidor_IdOperacion",
                table: "CambioServidor",
                column: "IdOperacion",
                unique: true);

            migrationBuilder.AddForeignKey(
                name: "FK_CambioServidor_RegistroSyncServidor_IdOperacion",
                table: "CambioServidor",
                column: "IdOperacion",
                principalTable: "RegistroSyncServidor",
                principalColumn: "IdOperacion",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.CreateIndex(
                name: "IX_CambioServidor_IdRancho_Entidad_OcurrioEn_IdCambio",
                table: "CambioServidor",
                columns: new[] { "IdRancho", "Entidad", "OcurrioEn", "IdCambio" });

            // 4. Nuevos índices compuestos de consulta operativa
            migrationBuilder.CreateIndex(
                name: "IX_UsuarioRancho_IdUsuario_Estado_FechaBaja",
                table: "UsuarioRancho",
                columns: new[] { "IdUsuario", "Estado", "FechaBaja" });

            migrationBuilder.CreateIndex(
                name: "IX_Recordatorio_IdRancho_EliminadoEn_FechaProgramada",
                table: "Recordatorio",
                columns: new[] { "IdRancho", "EliminadoEn", "FechaProgramada" });

            migrationBuilder.CreateIndex(
                name: "IX_Pesaje_IdAnimal_Fecha",
                table: "Pesaje",
                columns: new[] { "IdAnimal", "Fecha" });

            migrationBuilder.CreateIndex(
                name: "IX_MovimientoAnimal_IdAnimal_Fecha",
                table: "MovimientoAnimal",
                columns: new[] { "IdAnimal", "Fecha" });

            migrationBuilder.CreateIndex(
                name: "IX_Lote_IdRancho_EliminadoEn",
                table: "Lote",
                columns: new[] { "IdRancho", "EliminadoEn" });

            migrationBuilder.CreateIndex(
                name: "IX_EventoSeguridadSesion_IdDispositivoUsuario",
                table: "EventoSeguridadSesion",
                column: "IdDispositivoUsuario");

            migrationBuilder.CreateIndex(
                name: "IX_EventoSanitario_IdAnimal_Fecha",
                table: "EventoSanitario",
                columns: new[] { "IdAnimal", "Fecha" });

            migrationBuilder.CreateIndex(
                name: "IX_ArchivoMultimedia_EntidadRelacionada_IdEntidadRelacionada",
                table: "ArchivoMultimedia",
                columns: new[] { "EntidadRelacionada", "IdEntidadRelacionada" });

            migrationBuilder.CreateIndex(
                name: "IX_ArchivoMultimedia_IdRancho_ChecksumSha256",
                table: "ArchivoMultimedia",
                columns: new[] { "IdRancho", "ChecksumSha256" });

            migrationBuilder.CreateIndex(
                name: "IX_Animal_IdRancho_EliminadoEn",
                table: "Animal",
                columns: new[] { "IdRancho", "EliminadoEn" });

            migrationBuilder.CreateIndex(
                name: "IX_Animal_IdRancho_Estado",
                table: "Animal",
                columns: new[] { "IdRancho", "Estado" });

            // 5. Restricciones CHECK de integridad de dominio y versiones (MariaDB 10.2.1+ / MySQL 8.0.16+)
            migrationBuilder.AddCheckConstraint(
                name: "CK_UsuarioRancho_Fechas",
                table: "UsuarioRancho",
                sql: "`FechaBaja` IS NULL OR `FechaBaja` >= `FechaAlta`");

            migrationBuilder.AddCheckConstraint(
                name: "CK_UsuarioRancho_VersionRegistro_Positiva",
                table: "UsuarioRancho",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Usuario_VersionRegistro_Positiva",
                table: "Usuario",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Tratamiento_Dosis_Positiva",
                table: "Tratamiento",
                sql: "`Dosis` > 0");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Tratamiento_Fechas",
                table: "Tratamiento",
                sql: "`FechaFin` IS NULL OR `FechaFin` >= `FechaInicio`");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Tratamiento_VersionRegistro_Positiva",
                table: "Tratamiento",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_SesionDispositivo_VersionRegistro_Positiva",
                table: "SesionDispositivo",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_RegistroSyncServidor_VersionResultante_Positiva",
                table: "RegistroSyncServidor",
                sql: "`VersionResultante` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Recordatorio_Target_NoAmbos",
                table: "Recordatorio",
                sql: "NOT (`IdAnimal` IS NOT NULL AND `IdLote` IS NOT NULL)");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Recordatorio_VersionRegistro_Positiva",
                table: "Recordatorio",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Rancho_VersionRegistro_Positiva",
                table: "Rancho",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Pesaje_ConfianzaModelo_Rango",
                table: "Pesaje",
                sql: "`ConfianzaModelo` IS NULL OR (`ConfianzaModelo` >= 0 AND `ConfianzaModelo` <= 1)");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Pesaje_PesoRealKg_Positivo",
                table: "Pesaje",
                sql: "`PesoRealKg` > 0");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Pesaje_VersionRegistro_Positiva",
                table: "Pesaje",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_MovimientoAnimal_VersionRegistro_Positiva",
                table: "MovimientoAnimal",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Lote_VersionRegistro_Positiva",
                table: "Lote",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_GenealogiaAnimal_ProgenitoresValidos",
                table: "GenealogiaAnimal",
                sql: "(`IdPadre` IS NOT NULL OR `IdMadre` IS NOT NULL) AND (`IdPadre` IS NULL OR `IdPadre` <> `IdAnimal`) AND (`IdMadre` IS NULL OR `IdMadre` <> `IdAnimal`) AND (`IdPadre` IS NULL OR `IdMadre` IS NULL OR `IdPadre` <> `IdMadre`)");

            migrationBuilder.AddCheckConstraint(
                name: "CK_GenealogiaAnimal_VersionRegistro_Positiva",
                table: "GenealogiaAnimal",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_EventoSanitario_VersionRegistro_Positiva",
                table: "EventoSanitario",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_EventoReproductivo_SementalDistinto",
                table: "EventoReproductivo",
                sql: "`IdSemental` IS NULL OR `IdSemental` <> `IdAnimal`");

            migrationBuilder.AddCheckConstraint(
                name: "CK_EventoReproductivo_VersionRegistro_Positiva",
                table: "EventoReproductivo",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_CambioServidor_Version_Positiva",
                table: "CambioServidor",
                sql: "`Version` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_ArchivoMultimedia_TamanoBytes_NoNegativo",
                table: "ArchivoMultimedia",
                sql: "`TamanoBytes` >= 0");

            migrationBuilder.AddCheckConstraint(
                name: "CK_ArchivoMultimedia_VersionRegistro_Positiva",
                table: "ArchivoMultimedia",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Animal_VersionRegistro_Positiva",
                table: "Animal",
                sql: "`VersionRegistro` >= 1");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Alimentacion_Cantidad_Positiva",
                table: "Alimentacion",
                sql: "`Cantidad` > 0");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Alimentacion_Fechas",
                table: "Alimentacion",
                sql: "`Fin` IS NULL OR `Fin` >= `Inicio`");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Alimentacion_Target_Exclusivo",
                table: "Alimentacion",
                sql: "(`IdAnimal` IS NOT NULL AND `IdLote` IS NULL) OR (`IdAnimal` IS NULL AND `IdLote` IS NOT NULL)");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Alimentacion_VersionRegistro_Positiva",
                table: "Alimentacion",
                sql: "`VersionRegistro` >= 1");

            // 6. Claves foráneas faltantes en EventoSeguridadSesion (DeleteBehavior.Restrict)
            migrationBuilder.AddForeignKey(
                name: "FK_EventoSeguridadSesion_DispositivoUsuario_IdDispositivoUsuario",
                table: "EventoSeguridadSesion",
                column: "IdDispositivoUsuario",
                principalTable: "DispositivoUsuario",
                principalColumn: "IdDispositivoUsuario",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_EventoSeguridadSesion_SesionDispositivo_IdSesion",
                table: "EventoSeguridadSesion",
                column: "IdSesion",
                principalTable: "SesionDispositivo",
                principalColumn: "IdSesion",
                onDelete: ReferentialAction.Restrict);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropForeignKey(
                name: "FK_EventoSeguridadSesion_DispositivoUsuario_IdDispositivoUsuario",
                table: "EventoSeguridadSesion");

            migrationBuilder.DropForeignKey(
                name: "FK_EventoSeguridadSesion_SesionDispositivo_IdSesion",
                table: "EventoSeguridadSesion");

            // Restaurar índice no único de IdUsuario en RegistroSyncServidor ANTES de eliminar el compuesto
            migrationBuilder.CreateIndex(
                name: "IX_RegistroSyncServidor_IdUsuario",
                table: "RegistroSyncServidor",
                column: "IdUsuario");

            migrationBuilder.DropIndex(
                name: "IX_RegistroSyncServidor_IdUsuario_AplicadoEn",
                table: "RegistroSyncServidor");

            migrationBuilder.DropIndex(
                name: "IX_RegistroSyncServidor_IdRancho_IdDispositivo_AplicadoEn",
                table: "RegistroSyncServidor");

            // Restaurar índice no único de IdOperacion en CambioServidor preservando la FK
            migrationBuilder.DropForeignKey(
                name: "FK_CambioServidor_RegistroSyncServidor_IdOperacion",
                table: "CambioServidor");

            migrationBuilder.DropIndex(
                name: "IX_CambioServidor_IdOperacion",
                table: "CambioServidor");

            migrationBuilder.CreateIndex(
                name: "IX_CambioServidor_IdOperacion",
                table: "CambioServidor",
                column: "IdOperacion");

            migrationBuilder.AddForeignKey(
                name: "FK_CambioServidor_RegistroSyncServidor_IdOperacion",
                table: "CambioServidor",
                column: "IdOperacion",
                principalTable: "RegistroSyncServidor",
                principalColumn: "IdOperacion",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.DropIndex(
                name: "IX_CambioServidor_IdRancho_Entidad_OcurrioEn_IdCambio",
                table: "CambioServidor");

            migrationBuilder.DropIndex(
                name: "IX_UsuarioRancho_IdUsuario_Estado_FechaBaja",
                table: "UsuarioRancho");

            migrationBuilder.DropIndex(
                name: "IX_Recordatorio_IdRancho_EliminadoEn_FechaProgramada",
                table: "Recordatorio");

            migrationBuilder.DropIndex(
                name: "IX_Pesaje_IdAnimal_Fecha",
                table: "Pesaje");

            migrationBuilder.DropIndex(
                name: "IX_MovimientoAnimal_IdAnimal_Fecha",
                table: "MovimientoAnimal");

            migrationBuilder.DropIndex(
                name: "IX_Lote_IdRancho_EliminadoEn",
                table: "Lote");

            migrationBuilder.DropIndex(
                name: "IX_EventoSeguridadSesion_IdDispositivoUsuario",
                table: "EventoSeguridadSesion");

            migrationBuilder.DropIndex(
                name: "IX_EventoSanitario_IdAnimal_Fecha",
                table: "EventoSanitario");

            migrationBuilder.DropIndex(
                name: "IX_ArchivoMultimedia_EntidadRelacionada_IdEntidadRelacionada",
                table: "ArchivoMultimedia");

            migrationBuilder.DropIndex(
                name: "IX_ArchivoMultimedia_IdRancho_ChecksumSha256",
                table: "ArchivoMultimedia");

            migrationBuilder.DropIndex(
                name: "IX_Animal_IdRancho_EliminadoEn",
                table: "Animal");

            migrationBuilder.DropIndex(
                name: "IX_Animal_IdRancho_Estado",
                table: "Animal");

            migrationBuilder.DropCheckConstraint(
                name: "CK_UsuarioRancho_Fechas",
                table: "UsuarioRancho");

            migrationBuilder.DropCheckConstraint(
                name: "CK_UsuarioRancho_VersionRegistro_Positiva",
                table: "UsuarioRancho");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Usuario_VersionRegistro_Positiva",
                table: "Usuario");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Tratamiento_Dosis_Positiva",
                table: "Tratamiento");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Tratamiento_Fechas",
                table: "Tratamiento");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Tratamiento_VersionRegistro_Positiva",
                table: "Tratamiento");

            migrationBuilder.DropCheckConstraint(
                name: "CK_SesionDispositivo_VersionRegistro_Positiva",
                table: "SesionDispositivo");

            migrationBuilder.DropCheckConstraint(
                name: "CK_RegistroSyncServidor_VersionResultante_Positiva",
                table: "RegistroSyncServidor");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Recordatorio_Target_NoAmbos",
                table: "Recordatorio");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Recordatorio_VersionRegistro_Positiva",
                table: "Recordatorio");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Rancho_VersionRegistro_Positiva",
                table: "Rancho");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Pesaje_ConfianzaModelo_Rango",
                table: "Pesaje");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Pesaje_PesoRealKg_Positivo",
                table: "Pesaje");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Pesaje_VersionRegistro_Positiva",
                table: "Pesaje");

            migrationBuilder.DropCheckConstraint(
                name: "CK_MovimientoAnimal_VersionRegistro_Positiva",
                table: "MovimientoAnimal");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Lote_VersionRegistro_Positiva",
                table: "Lote");

            migrationBuilder.DropCheckConstraint(
                name: "CK_GenealogiaAnimal_ProgenitoresValidos",
                table: "GenealogiaAnimal");

            migrationBuilder.DropCheckConstraint(
                name: "CK_GenealogiaAnimal_VersionRegistro_Positiva",
                table: "GenealogiaAnimal");

            migrationBuilder.DropCheckConstraint(
                name: "CK_EventoSanitario_VersionRegistro_Positiva",
                table: "EventoSanitario");

            migrationBuilder.DropCheckConstraint(
                name: "CK_EventoReproductivo_SementalDistinto",
                table: "EventoReproductivo");

            migrationBuilder.DropCheckConstraint(
                name: "CK_EventoReproductivo_VersionRegistro_Positiva",
                table: "EventoReproductivo");

            migrationBuilder.DropCheckConstraint(
                name: "CK_CambioServidor_Version_Positiva",
                table: "CambioServidor");

            migrationBuilder.DropCheckConstraint(
                name: "CK_ArchivoMultimedia_TamanoBytes_NoNegativo",
                table: "ArchivoMultimedia");

            migrationBuilder.DropCheckConstraint(
                name: "CK_ArchivoMultimedia_VersionRegistro_Positiva",
                table: "ArchivoMultimedia");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Animal_VersionRegistro_Positiva",
                table: "Animal");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Alimentacion_Cantidad_Positiva",
                table: "Alimentacion");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Alimentacion_Fechas",
                table: "Alimentacion");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Alimentacion_Target_Exclusivo",
                table: "Alimentacion");

            migrationBuilder.DropCheckConstraint(
                name: "CK_Alimentacion_VersionRegistro_Positiva",
                table: "Alimentacion");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "UsuarioRancho");

            migrationBuilder.DropColumn(
                name: "VersionRegistro",
                table: "UsuarioRancho");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "Usuario");

            migrationBuilder.DropColumn(
                name: "VersionRegistro",
                table: "Usuario");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "Tratamiento");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "Recordatorio");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "Rancho");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "Pesaje");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "MovimientoAnimal");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "Lote");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "GenealogiaAnimal");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "EventoSanitario");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "EventoReproductivo");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "ArchivoMultimedia");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "Animal");

            migrationBuilder.DropColumn(
                name: "ActualizadoEn",
                table: "Alimentacion");
        }
    }
}
