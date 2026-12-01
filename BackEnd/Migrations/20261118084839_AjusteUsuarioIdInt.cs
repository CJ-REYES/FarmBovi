using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FarmBovi.Api.Migrations
{
    /// <inheritdoc />
    public partial class AjusteUsuarioIdInt : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // Rechaza estados ambiguos antes de tocar tablas o claves foráneas. En Linux
            // MySQL puede contener a la vez `Usuario` y `usuario`; borrar ambas perdería datos.
            migrationBuilder.Sql(@"
                DROP PROCEDURE IF EXISTS `_sp_validar_usuario_origen`;
                CREATE PROCEDURE `_sp_validar_usuario_origen`()
                BEGIN
                    DECLARE tabla_count int DEFAULT 0;
                    DECLARE guid_en_minusculas int DEFAULT 0;
                    SELECT COUNT(*) INTO tabla_count
                    FROM information_schema.tables
                    WHERE table_schema = DATABASE() AND LOWER(table_name) = 'usuario';
                    IF tabla_count = 0 THEN
                        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'No se encontró la tabla de usuarios; migración cancelada sin modificar datos.';
                    END IF;
                    IF tabla_count > 1 THEN
                        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Existen simultáneamente Usuario y usuario. Resuelva la duplicidad antes de migrar; no se eliminarán tablas automáticamente.';
                    END IF;
                    IF @@lower_case_table_names = 0 THEN
                        SELECT COUNT(*) INTO guid_en_minusculas
                        FROM information_schema.columns
                        WHERE table_schema = DATABASE()
                          AND BINARY table_name = BINARY 'usuario'
                          AND BINARY column_name = BINARY 'IdUsuario';
                        IF guid_en_minusculas > 0 THEN
                            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'La tabla usuario con IdUsuario GUID requiere normalizar su nombre antes de esta migración.';
                        END IF;
                    END IF;
                END;
            ");
            migrationBuilder.Sql("CALL `_sp_validar_usuario_origen`();");
            migrationBuilder.Sql("DROP PROCEDURE IF EXISTS `_sp_validar_usuario_origen`;");

            // Pesaje, Reproduccion y CambioServidor no tenían todas sus FKs de usuario
            // en el esquema legacy. Valida sus referencias antes de soltar cualquier FK.
            migrationBuilder.Sql(@"
                DROP PROCEDURE IF EXISTS `_sp_validar_referencias_usuario`;
                CREATE PROCEDURE `_sp_validar_referencias_usuario`()
                BEGIN
                    IF EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_schema = DATABASE()
                          AND LOWER(table_name) = 'usuario'
                          AND column_name = 'IdUsuario'
                    ) AND (
                        EXISTS (SELECT 1 FROM `Pesaje` p LEFT JOIN `Usuario` u ON u.`IdUsuario` = p.`IdAutor` WHERE p.`IdAutor` IS NULL OR u.`IdUsuario` IS NULL)
                        OR EXISTS (SELECT 1 FROM `Reproduccion` p LEFT JOIN `Usuario` u ON u.`IdUsuario` = p.`IdAutor` WHERE p.`IdAutor` IS NULL OR u.`IdUsuario` IS NULL)
                        OR EXISTS (SELECT 1 FROM `CambioServidor` c LEFT JOIN `Usuario` u ON u.`IdUsuario` = c.`IdUsuario` WHERE c.`IdUsuario` IS NOT NULL AND u.`IdUsuario` IS NULL)
                    ) THEN
                        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Hay autores o usuarios nulos/sin correspondencia en Pesaje, Reproduccion o CambioServidor. Corrija esas filas antes de convertir GUID a INT.';
                    END IF;
                END;
            ");
            migrationBuilder.Sql("CALL `_sp_validar_referencias_usuario`();");
            migrationBuilder.Sql("DROP PROCEDURE IF EXISTS `_sp_validar_referencias_usuario`;");

            // 1. Soltar FKs existentes hacia Usuario/usuario de forma segura si existen
            migrationBuilder.Sql(@"
                DROP PROCEDURE IF EXISTS `_sp_drop_fks_usuario_seguro`;
            ");
            migrationBuilder.Sql(@"
                CREATE PROCEDURE `_sp_drop_fks_usuario_seguro`()
                BEGIN
                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'Alimentacion'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `Alimentacion` DROP FOREIGN KEY `FK_Alimentacion_Usuario_IdAutor`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'Animal'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `Animal` DROP FOREIGN KEY `FK_Animal_Usuario_IdAutor`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'EventoSanitario'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `EventoSanitario` DROP FOREIGN KEY `FK_EventoSanitario_Usuario_IdAutor`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'GenealogiaAnimal'
                          AND tc.constraint_name = 'FK_GenealogiaAnimal_Usuario_IdAutor'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `GenealogiaAnimal` DROP FOREIGN KEY `FK_GenealogiaAnimal_Usuario_IdAutor`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'Lote'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `Lote` DROP FOREIGN KEY `FK_Lote_Usuario_IdAutor`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'MovimientoAnimal'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `MovimientoAnimal` DROP FOREIGN KEY `FK_MovimientoAnimal_Usuario_IdAutor`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'Rancho'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `Rancho` DROP FOREIGN KEY `FK_Rancho_Usuario_IdAutor`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'Recordatorio'
                          AND tc.constraint_name = 'FK_Recordatorio_Usuario_IdAutor'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `Recordatorio` DROP FOREIGN KEY `FK_Recordatorio_Usuario_IdAutor`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'Recordatorio'
                          AND tc.constraint_name = 'FK_Recordatorio_Usuario_IdResponsable'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `Recordatorio` DROP FOREIGN KEY `FK_Recordatorio_Usuario_IdResponsable`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'RegistroSyncServidor'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `RegistroSyncServidor` DROP FOREIGN KEY `FK_RegistroSyncServidor_Usuario_IdUsuario`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'Tratamiento'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `Tratamiento` DROP FOREIGN KEY `FK_Tratamiento_Usuario_IdAutor`;
                    END IF;

                    IF EXISTS (
                        SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema
                           AND tc.table_name = kcu.table_name
                           AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE()
                          AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'UsuarioRancho'
                          AND LOWER(kcu.referenced_table_name) = 'usuario'
                    ) THEN
                        ALTER TABLE `UsuarioRancho` DROP FOREIGN KEY `FK_UsuarioRancho_Usuario_IdUsuario`;
                    END IF;

                    IF EXISTS (SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema AND tc.table_name = kcu.table_name AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE() AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'DispositivoUsuario' AND LOWER(kcu.referenced_table_name) = 'usuario') THEN
                        ALTER TABLE `DispositivoUsuario` DROP FOREIGN KEY `FK_DispositivoUsuario_Usuario_IdUsuario`;
                    END IF;
                    IF EXISTS (SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema AND tc.table_name = kcu.table_name AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE() AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'SesionDispositivo' AND LOWER(kcu.referenced_table_name) = 'usuario') THEN
                        ALTER TABLE `SesionDispositivo` DROP FOREIGN KEY `FK_SesionDispositivo_Usuario_IdUsuario`;
                    END IF;
                    IF EXISTS (SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema AND tc.table_name = kcu.table_name AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE() AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'TokenRenovacionHistorial' AND LOWER(kcu.referenced_table_name) = 'usuario') THEN
                        ALTER TABLE `TokenRenovacionHistorial` DROP FOREIGN KEY `FK_TokenRenovacionHistorial_Usuario_IdUsuario`;
                    END IF;
                    IF EXISTS (SELECT 1 FROM information_schema.table_constraints tc
                        INNER JOIN information_schema.key_column_usage kcu
                            ON tc.constraint_schema = kcu.constraint_schema AND tc.table_name = kcu.table_name AND tc.constraint_name = kcu.constraint_name
                        WHERE tc.constraint_schema = DATABASE() AND tc.constraint_type = 'FOREIGN KEY'
                          AND tc.table_name = 'EventoSeguridadSesion' AND LOWER(kcu.referenced_table_name) = 'usuario') THEN
                        ALTER TABLE `EventoSeguridadSesion` DROP FOREIGN KEY `FK_EventoSeguridadSesion_Usuario_IdUsuario`;
                    END IF;
                END;
            ");
            migrationBuilder.Sql("CALL `_sp_drop_fks_usuario_seguro`();");
            migrationBuilder.Sql("DROP PROCEDURE IF EXISTS `_sp_drop_fks_usuario_seguro`;");
            // 2. Transformar tabla Usuario/usuario -> usuario (int Id AUTO_INCREMENT)
            migrationBuilder.Sql(@"
                DROP TEMPORARY TABLE IF EXISTS `_tmp_usuario_map`;
                CREATE TEMPORARY TABLE `_tmp_usuario_map` (
                    `OldGuid` char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL PRIMARY KEY,
                    `NewIntId` int NOT NULL AUTO_INCREMENT UNIQUE,
                    `LegacyCreadoEn` datetime(6) NULL
                ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
            ");

            migrationBuilder.Sql(@"
                CREATE TABLE `__FarmBoviUsuarioIdMap` (
                    `OldGuid` char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
                    `NewIntId` int NOT NULL,
                    `LegacyCreadoEn` datetime(6) NULL,
                    PRIMARY KEY (`OldGuid`),
                    UNIQUE KEY `IX_FarmBoviUsuarioIdMap_NewIntId` (`NewIntId`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
            ");

            migrationBuilder.Sql(@"
                CREATE TABLE `usuario_new` (
                    `Id` int NOT NULL AUTO_INCREMENT,
                    `Nombre` varchar(120) NOT NULL,
                    `Correo` varchar(254) NOT NULL,
                    `Contrasena` varchar(500) NOT NULL,
                    `Estado` varchar(20) NOT NULL,
                    PRIMARY KEY (`Id`),
                    UNIQUE KEY `IX_usuario_Correo` (`Correo`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
            ");

            migrationBuilder.Sql("DROP PROCEDURE IF EXISTS `_sp_migrar_usuarios`;");

            migrationBuilder.Sql(@"
                CREATE PROCEDURE `_sp_migrar_usuarios`()
                BEGIN
                    IF EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE CONVERT(table_schema USING utf8mb4) COLLATE utf8mb4_unicode_ci = CONVERT(DATABASE() USING utf8mb4) COLLATE utf8mb4_unicode_ci
                          AND CONVERT(table_name USING utf8mb4) COLLATE utf8mb4_unicode_ci = _utf8mb4'Usuario' COLLATE utf8mb4_unicode_ci
                          AND CONVERT(column_name USING utf8mb4) COLLATE utf8mb4_unicode_ci = _utf8mb4'IdUsuario' COLLATE utf8mb4_unicode_ci
                    ) THEN
                        INSERT INTO `_tmp_usuario_map` (`OldGuid`, `LegacyCreadoEn`)
                        SELECT `IdUsuario`, `CreadoEn` FROM `Usuario` WHERE `IdUsuario` IS NOT NULL;

                        INSERT INTO `usuario_new` (`Id`, `Nombre`, `Correo`, `Contrasena`, `Estado`)
                        SELECT m.`NewIntId`, u.`Nombre`, u.`Correo`, u.`Contrasena`, u.`Estado`
                        FROM `Usuario` u
                        INNER JOIN `_tmp_usuario_map` m
                            ON m.`OldGuid` COLLATE utf8mb4_unicode_ci = u.`IdUsuario` COLLATE utf8mb4_unicode_ci;
                    ELSEIF EXISTS (
                        SELECT 1 FROM information_schema.tables
                        WHERE CONVERT(table_schema USING utf8mb4) COLLATE utf8mb4_unicode_ci = CONVERT(DATABASE() USING utf8mb4) COLLATE utf8mb4_unicode_ci
                          AND CONVERT(table_name USING utf8mb4) COLLATE utf8mb4_unicode_ci = _utf8mb4'Usuario' COLLATE utf8mb4_unicode_ci
                    ) THEN
                        INSERT INTO `_tmp_usuario_map` (`OldGuid`, `NewIntId`)
                        SELECT UUID(), `Id` FROM `Usuario`;
                        INSERT INTO `usuario_new` (`Id`, `Nombre`, `Correo`, `Contrasena`, `Estado`)
                        SELECT `Id`, `Nombre`, `Correo`, `Contrasena`, `Estado`
                        FROM `Usuario`;
                    ELSEIF EXISTS (
                        SELECT 1 FROM information_schema.tables
                        WHERE CONVERT(table_schema USING utf8mb4) COLLATE utf8mb4_unicode_ci = CONVERT(DATABASE() USING utf8mb4) COLLATE utf8mb4_unicode_ci
                          AND CONVERT(table_name USING utf8mb4) COLLATE utf8mb4_unicode_ci = _utf8mb4'usuario' COLLATE utf8mb4_unicode_ci
                    ) THEN
                        INSERT INTO `_tmp_usuario_map` (`OldGuid`, `NewIntId`)
                        SELECT UUID(), `Id` FROM `usuario`;
                        INSERT INTO `usuario_new` (`Id`, `Nombre`, `Correo`, `Contrasena`, `Estado`)
                        SELECT `Id`, `Nombre`, `Correo`, `Contrasena`, `Estado`
                        FROM `usuario`;
                    END IF;
                END;
            ");

            migrationBuilder.Sql("CALL `_sp_migrar_usuarios`();");
            migrationBuilder.Sql("DROP PROCEDURE IF EXISTS `_sp_migrar_usuarios`;");
            migrationBuilder.Sql(@"
                INSERT INTO `__FarmBoviUsuarioIdMap` (`OldGuid`, `NewIntId`, `LegacyCreadoEn`)
                SELECT `OldGuid`, `NewIntId`, `LegacyCreadoEn` FROM `_tmp_usuario_map`;
            ");

            // Mapear columnas GUID en tablas hijas a NewIntId antes de cambiar tipo a int
            string[] tablasIdAutor =
            [
                "Alimentacion",
                "Animal",
                "EventoSanitario",
                "GenealogiaAnimal",
                "Lote",
                "MovimientoAnimal",
                "Pesaje",
                "Rancho",
                "Recordatorio",
                "Reproduccion",
                "Tratamiento"
            ];

            foreach (var tabla in tablasIdAutor)
            {
                migrationBuilder.Sql($@"
                    UPDATE `{tabla}` t
                    INNER JOIN `_tmp_usuario_map` m
                        ON CAST(t.`IdAutor` AS CHAR(36)) COLLATE utf8mb4_unicode_ci = m.`OldGuid` COLLATE utf8mb4_unicode_ci
                    SET t.`IdAutor` = CAST(m.`NewIntId` AS CHAR(36));
                ");
            }

            foreach (var tabla in new[] { "RegistroSyncServidor", "UsuarioRancho" })
            {
                migrationBuilder.Sql($@"
                    UPDATE `{tabla}` t
                    INNER JOIN `_tmp_usuario_map` m
                        ON CAST(t.`IdUsuario` AS CHAR(36)) COLLATE utf8mb4_unicode_ci = m.`OldGuid` COLLATE utf8mb4_unicode_ci
                    SET t.`IdUsuario` = CAST(m.`NewIntId` AS CHAR(36));
                ");
            }

            migrationBuilder.Sql(@"
                UPDATE `CambioServidor` t
                INNER JOIN `_tmp_usuario_map` m
                    ON CAST(t.`IdUsuario` AS CHAR(36)) COLLATE utf8mb4_unicode_ci = m.`OldGuid` COLLATE utf8mb4_unicode_ci
                SET t.`IdUsuario` = CAST(m.`NewIntId` AS CHAR(36))
                WHERE t.`IdUsuario` IS NOT NULL;
            ");

            migrationBuilder.Sql(@"
                UPDATE `Recordatorio` t
                INNER JOIN `_tmp_usuario_map` m
                    ON CAST(t.`IdResponsable` AS CHAR(36)) COLLATE utf8mb4_unicode_ci = m.`OldGuid` COLLATE utf8mb4_unicode_ci
                SET t.`IdResponsable` = CAST(m.`NewIntId` AS CHAR(36))
                WHERE t.`IdResponsable` IS NOT NULL;
            ");

            // Desarrolladores que ya aplicaron la migración de sesiones con IDs GUID
            // conservan esas filas: se traducen con el mismo mapa y se detiene la
            // conversión si alguna sesión no tiene un usuario correspondiente.
            foreach (var (tabla, nullable) in new[]
            {
                ("DispositivoUsuario", false),
                ("SesionDispositivo", false),
                ("TokenRenovacionHistorial", false),
                ("EventoSeguridadSesion", true)
            })
            {
                var nullCondition = nullable ? "t.`IdUsuario` IS NOT NULL AND " : string.Empty;
                var nullability = nullable ? "NULL" : "NOT NULL";
                migrationBuilder.Sql($@"
                    DROP PROCEDURE IF EXISTS `_sp_convertir_usuario_{tabla}`;
                    CREATE PROCEDURE `_sp_convertir_usuario_{tabla}`()
                    BEGIN
                        IF EXISTS (SELECT 1 FROM information_schema.columns
                                   WHERE table_schema = DATABASE() AND table_name = '{tabla}' AND column_name = 'IdUsuario') THEN
                            SET @farmbovi_missing_user_refs = 0;
                            SET @farmbovi_sql = 'SELECT COUNT(*) INTO @farmbovi_missing_user_refs FROM `{tabla}` t LEFT JOIN `__FarmBoviUsuarioIdMap` m ON CAST(t.`IdUsuario` AS CHAR(36)) COLLATE utf8mb4_unicode_ci = m.`OldGuid` COLLATE utf8mb4_unicode_ci WHERE {nullCondition}m.`OldGuid` IS NULL';
                            PREPARE farmbovi_stmt FROM @farmbovi_sql;
                            EXECUTE farmbovi_stmt;
                            DEALLOCATE PREPARE farmbovi_stmt;
                            IF @farmbovi_missing_user_refs > 0 THEN
                                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Hay sesiones o eventos de seguridad sin usuario relacionado; no se modificaron sus datos.';
                            END IF;
                            SET @farmbovi_sql = 'UPDATE `{tabla}` t INNER JOIN `__FarmBoviUsuarioIdMap` m ON CAST(t.`IdUsuario` AS CHAR(36)) COLLATE utf8mb4_unicode_ci = m.`OldGuid` COLLATE utf8mb4_unicode_ci SET t.`IdUsuario` = m.`NewIntId`';
                            PREPARE farmbovi_stmt FROM @farmbovi_sql;
                            EXECUTE farmbovi_stmt;
                            DEALLOCATE PREPARE farmbovi_stmt;
                            SET @farmbovi_sql = 'ALTER TABLE `{tabla}` MODIFY COLUMN `IdUsuario` int {nullability}';
                            PREPARE farmbovi_stmt FROM @farmbovi_sql;
                            EXECUTE farmbovi_stmt;
                            DEALLOCATE PREPARE farmbovi_stmt;
                        END IF;
                    END;
                ");
                migrationBuilder.Sql($"CALL `_sp_convertir_usuario_{tabla}`();");
                migrationBuilder.Sql($"DROP PROCEDURE IF EXISTS `_sp_convertir_usuario_{tabla}`;");
            }

            // Conserva la tabla original como respaldo de migración hasta un Down explícito.
            migrationBuilder.Sql(@"
                DROP PROCEDURE IF EXISTS `_sp_archivar_usuario_origen`;
                CREATE PROCEDURE `_sp_archivar_usuario_origen`()
                BEGIN
                    IF EXISTS (
                        SELECT 1 FROM information_schema.tables
                        WHERE table_schema = DATABASE() AND BINARY table_name = BINARY 'Usuario'
                    ) THEN
                        RENAME TABLE `Usuario` TO `FarmBoviUsuarioLegacy`;
                    ELSEIF EXISTS (
                        SELECT 1 FROM information_schema.tables
                        WHERE table_schema = DATABASE() AND BINARY table_name = BINARY 'usuario'
                    ) THEN
                        RENAME TABLE `usuario` TO `FarmBoviUsuarioLegacy`;
                    ELSE
                        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'No se encontró la tabla de usuarios para conservar como respaldo.';
                    END IF;
                END;
            ");
            migrationBuilder.Sql("CALL `_sp_archivar_usuario_origen`();");
            migrationBuilder.Sql("DROP PROCEDURE IF EXISTS `_sp_archivar_usuario_origen`;");
            migrationBuilder.Sql("RENAME TABLE `usuario_new` TO `usuario`;");
            migrationBuilder.Sql("DROP TEMPORARY TABLE IF EXISTS `_tmp_usuario_map`;");

            // 3. Alterar columnas a int / int? en las tablas del modelo
            foreach (var tabla in tablasIdAutor)
            {
                migrationBuilder.AlterColumn<int>(
                    name: "IdAutor",
                    table: tabla,
                    type: "int",
                    nullable: false,
                    oldClrType: typeof(Guid),
                    oldType: "char(36)");
            }

            migrationBuilder.AlterColumn<int>(
                name: "IdUsuario",
                table: "RegistroSyncServidor",
                type: "int",
                nullable: false,
                oldClrType: typeof(Guid),
                oldType: "char(36)");

            migrationBuilder.AlterColumn<int>(
                name: "IdUsuario",
                table: "UsuarioRancho",
                type: "int",
                nullable: false,
                oldClrType: typeof(Guid),
                oldType: "char(36)");

            migrationBuilder.AlterColumn<int>(
                name: "IdUsuario",
                table: "CambioServidor",
                type: "int",
                nullable: true,
                oldClrType: typeof(Guid),
                oldType: "char(36)",
                oldNullable: true);

            migrationBuilder.AlterColumn<int>(
                name: "IdResponsable",
                table: "Recordatorio",
                type: "int",
                nullable: true,
                oldClrType: typeof(Guid),
                oldType: "char(36)",
                oldNullable: true);

            // 4. Recrear claves foráneas apuntando a usuario.Id
            migrationBuilder.AddForeignKey(
                name: "FK_Alimentacion_Usuario_IdAutor",
                table: "Alimentacion",
                column: "IdAutor",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_Animal_Usuario_IdAutor",
                table: "Animal",
                column: "IdAutor",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_EventoSanitario_Usuario_IdAutor",
                table: "EventoSanitario",
                column: "IdAutor",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_GenealogiaAnimal_Usuario_IdAutor",
                table: "GenealogiaAnimal",
                column: "IdAutor",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_Lote_Usuario_IdAutor",
                table: "Lote",
                column: "IdAutor",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_MovimientoAnimal_Usuario_IdAutor",
                table: "MovimientoAnimal",
                column: "IdAutor",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_Rancho_Usuario_IdAutor",
                table: "Rancho",
                column: "IdAutor",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_Recordatorio_Usuario_IdAutor",
                table: "Recordatorio",
                column: "IdAutor",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_Recordatorio_Usuario_IdResponsable",
                table: "Recordatorio",
                column: "IdResponsable",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_RegistroSyncServidor_Usuario_IdUsuario",
                table: "RegistroSyncServidor",
                column: "IdUsuario",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_Tratamiento_Usuario_IdAutor",
                table: "Tratamiento",
                column: "IdAutor",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_UsuarioRancho_Usuario_IdUsuario",
                table: "UsuarioRancho",
                column: "IdUsuario",
                principalTable: "usuario",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);

            // El respaldo se conserva mientras se transforman claves y FKs. Solo se
            // elimina tras verificar que usuarios y mapa quedaron completos.
            migrationBuilder.Sql(@"
                DROP PROCEDURE IF EXISTS `_sp_validar_usuario_migrado`;
                CREATE PROCEDURE `_sp_validar_usuario_migrado`()
                BEGIN
                    DECLARE legacy_count bigint DEFAULT 0;
                    DECLARE current_count bigint DEFAULT 0;
                    DECLARE map_count bigint DEFAULT 0;
                    SELECT COUNT(*) INTO legacy_count FROM `FarmBoviUsuarioLegacy`;
                    SELECT COUNT(*) INTO current_count FROM `usuario`;
                    SELECT COUNT(*) INTO map_count FROM `__FarmBoviUsuarioIdMap`;
                    IF legacy_count <> current_count OR current_count <> map_count THEN
                        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'La conversión no preservó todos los usuarios; se conserva la tabla de respaldo.';
                    END IF;
                END;
            ");
            migrationBuilder.Sql("CALL `_sp_validar_usuario_migrado`();");
            migrationBuilder.Sql("DROP PROCEDURE IF EXISTS `_sp_validar_usuario_migrado`;");
            migrationBuilder.Sql("DROP TABLE `FarmBoviUsuarioLegacy`;");

            // Si las tablas de sesiones ya existían, restablece sus FKs contra usuario.Id.
            migrationBuilder.Sql(@"
                DROP PROCEDURE IF EXISTS `_sp_restaurar_fks_sesiones`;
                CREATE PROCEDURE `_sp_restaurar_fks_sesiones`()
                BEGIN
                    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'DispositivoUsuario' AND column_name = 'IdUsuario') THEN
                        ALTER TABLE `DispositivoUsuario` ADD CONSTRAINT `FK_DispositivoUsuario_Usuario_IdUsuario` FOREIGN KEY (`IdUsuario`) REFERENCES `usuario` (`Id`) ON DELETE RESTRICT;
                    END IF;
                    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'SesionDispositivo' AND column_name = 'IdUsuario') THEN
                        ALTER TABLE `SesionDispositivo` ADD CONSTRAINT `FK_SesionDispositivo_Usuario_IdUsuario` FOREIGN KEY (`IdUsuario`) REFERENCES `usuario` (`Id`) ON DELETE RESTRICT;
                    END IF;
                    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'TokenRenovacionHistorial' AND column_name = 'IdUsuario') THEN
                        ALTER TABLE `TokenRenovacionHistorial` ADD CONSTRAINT `FK_TokenRenovacionHistorial_Usuario_IdUsuario` FOREIGN KEY (`IdUsuario`) REFERENCES `usuario` (`Id`) ON DELETE RESTRICT;
                    END IF;
                    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'EventoSeguridadSesion' AND column_name = 'IdUsuario') THEN
                        ALTER TABLE `EventoSeguridadSesion` ADD CONSTRAINT `FK_EventoSeguridadSesion_Usuario_IdUsuario` FOREIGN KEY (`IdUsuario`) REFERENCES `usuario` (`Id`) ON DELETE RESTRICT;
                    END IF;
                END;
            ");
            migrationBuilder.Sql("CALL `_sp_restaurar_fks_sesiones`();");
            migrationBuilder.Sql("DROP PROCEDURE IF EXISTS `_sp_restaurar_fks_sesiones`;");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropForeignKey(name: "FK_Alimentacion_Usuario_IdAutor", table: "Alimentacion");
            migrationBuilder.DropForeignKey(name: "FK_Animal_Usuario_IdAutor", table: "Animal");
            migrationBuilder.DropForeignKey(name: "FK_EventoSanitario_Usuario_IdAutor", table: "EventoSanitario");
            migrationBuilder.DropForeignKey(name: "FK_GenealogiaAnimal_Usuario_IdAutor", table: "GenealogiaAnimal");
            migrationBuilder.DropForeignKey(name: "FK_Lote_Usuario_IdAutor", table: "Lote");
            migrationBuilder.DropForeignKey(name: "FK_MovimientoAnimal_Usuario_IdAutor", table: "MovimientoAnimal");
            migrationBuilder.DropForeignKey(name: "FK_Rancho_Usuario_IdAutor", table: "Rancho");
            migrationBuilder.DropForeignKey(name: "FK_Recordatorio_Usuario_IdAutor", table: "Recordatorio");
            migrationBuilder.DropForeignKey(name: "FK_Recordatorio_Usuario_IdResponsable", table: "Recordatorio");
            migrationBuilder.DropForeignKey(name: "FK_RegistroSyncServidor_Usuario_IdUsuario", table: "RegistroSyncServidor");
            migrationBuilder.DropForeignKey(name: "FK_Tratamiento_Usuario_IdAutor", table: "Tratamiento");
            migrationBuilder.DropForeignKey(name: "FK_UsuarioRancho_Usuario_IdUsuario", table: "UsuarioRancho");

            // Mantiene reversibilidad: los usuarios creados después del cambio reciben un
            // GUID nuevo, mientras los usuarios preexistentes recuperan su GUID original.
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

            string[] tablasIdAutor =
            [
                "Alimentacion",
                "Animal",
                "EventoSanitario",
                "GenealogiaAnimal",
                "Lote",
                "MovimientoAnimal",
                "Pesaje",
                "Rancho",
                "Recordatorio",
                "Reproduccion",
                "Tratamiento"
            ];

            // Convertir primero las columnas de destino a char(36). De lo contrario MySQL
            // intenta escribir el GUID original en una columna int durante la reversión y
            // produce "Data truncated for column 'IdAutor'".
            foreach (var tabla in tablasIdAutor.Where(t => t is not "Pesaje" and not "Reproduccion"))
            {
                migrationBuilder.AlterColumn<Guid>(
                    name: "IdAutor",
                    table: tabla,
                    type: "char(36)",
                    nullable: false,
                    oldClrType: typeof(int),
                    oldType: "int");
            }

            migrationBuilder.AlterColumn<Guid>(
                name: "IdAutor",
                table: "Pesaje",
                type: "char(36)",
                nullable: true,
                oldClrType: typeof(int),
                oldType: "int",
                oldNullable: false);

            migrationBuilder.AlterColumn<Guid>(
                name: "IdAutor",
                table: "Reproduccion",
                type: "char(36)",
                nullable: true,
                oldClrType: typeof(int),
                oldType: "int",
                oldNullable: false);

            migrationBuilder.AlterColumn<Guid>(
                name: "IdUsuario",
                table: "RegistroSyncServidor",
                type: "char(36)",
                nullable: false,
                oldClrType: typeof(int),
                oldType: "int");

            migrationBuilder.AlterColumn<Guid>(
                name: "IdUsuario",
                table: "UsuarioRancho",
                type: "char(36)",
                nullable: false,
                oldClrType: typeof(int),
                oldType: "int");

            migrationBuilder.AlterColumn<Guid>(
                name: "IdUsuario",
                table: "CambioServidor",
                type: "char(36)",
                nullable: true,
                oldClrType: typeof(int),
                oldType: "int",
                oldNullable: true);

            migrationBuilder.AlterColumn<Guid>(
                name: "IdResponsable",
                table: "Recordatorio",
                type: "char(36)",
                nullable: true,
                oldClrType: typeof(int),
                oldType: "int",
                oldNullable: true);

            foreach (var tabla in tablasIdAutor)
            {
                migrationBuilder.Sql($@"
                    UPDATE `{tabla}` t
                    INNER JOIN `__FarmBoviUsuarioIdMap` m ON m.`NewIntId` = t.`IdAutor`
                    SET t.`IdAutor` = m.`OldGuid`;
                ");
            }

            foreach (var tabla in new[] { "RegistroSyncServidor", "UsuarioRancho" })
            {
                migrationBuilder.Sql($@"
                    UPDATE `{tabla}` t
                    INNER JOIN `__FarmBoviUsuarioIdMap` m ON m.`NewIntId` = t.`IdUsuario`
                    SET t.`IdUsuario` = m.`OldGuid`;
                ");
            }

            migrationBuilder.Sql(@"
                UPDATE `CambioServidor` t
                INNER JOIN `__FarmBoviUsuarioIdMap` m ON m.`NewIntId` = t.`IdUsuario`
                SET t.`IdUsuario` = m.`OldGuid`
                WHERE t.`IdUsuario` IS NOT NULL;
            ");

            migrationBuilder.Sql(@"
                UPDATE `Recordatorio` t
                INNER JOIN `__FarmBoviUsuarioIdMap` m ON m.`NewIntId` = t.`IdResponsable`
                SET t.`IdResponsable` = m.`OldGuid`
                WHERE t.`IdResponsable` IS NOT NULL;
            ");

            migrationBuilder.Sql(@"
                CREATE TABLE `Usuario_restore` (
                    `IdUsuario` char(36) NOT NULL,
                    `Nombre` varchar(120) NOT NULL,
                    `Correo` varchar(254) NOT NULL,
                    `Contrasena` varchar(500) NOT NULL,
                    `Estado` varchar(20) NOT NULL,
                    `CreadoEn` datetime(6) NOT NULL,
                    PRIMARY KEY (`IdUsuario`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

                INSERT INTO `Usuario_restore` (`IdUsuario`, `Nombre`, `Correo`, `Contrasena`, `Estado`, `CreadoEn`)
                SELECT m.`OldGuid`, u.`Nombre`, u.`Correo`, u.`Contrasena`, u.`Estado`,
                       COALESCE(m.`LegacyCreadoEn`, UTC_TIMESTAMP(6))
                FROM `usuario` u
                INNER JOIN `__FarmBoviUsuarioIdMap` m ON m.`NewIntId` = u.`Id`;

                DROP TABLE `usuario`;
                RENAME TABLE `Usuario_restore` TO `Usuario`;
            ");

            migrationBuilder.Sql(@"
                DROP PROCEDURE IF EXISTS `_sp_limpiar_respaldo_usuario`;
                CREATE PROCEDURE `_sp_limpiar_respaldo_usuario`()
                BEGIN
                    IF EXISTS (
                        SELECT 1 FROM information_schema.tables
                        WHERE table_schema = DATABASE() AND BINARY table_name = BINARY 'FarmBoviUsuarioLegacy'
                    ) THEN
                        DROP TABLE `FarmBoviUsuarioLegacy`;
                    END IF;
                    DROP TABLE IF EXISTS `__FarmBoviUsuarioIdMap`;
                END;
            ");
            migrationBuilder.Sql("CALL `_sp_limpiar_respaldo_usuario`();");
            migrationBuilder.Sql("DROP PROCEDURE IF EXISTS `_sp_limpiar_respaldo_usuario`;");

            migrationBuilder.AddForeignKey(
                name: "FK_Rancho_Usuario_IdAutor",
                table: "Rancho",
                column: "IdAutor",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_Lote_Usuario_IdAutor",
                table: "Lote",
                column: "IdAutor",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_RegistroSyncServidor_Usuario_IdUsuario",
                table: "RegistroSyncServidor",
                column: "IdUsuario",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_UsuarioRancho_Usuario_IdUsuario",
                table: "UsuarioRancho",
                column: "IdUsuario",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_Animal_Usuario_IdAutor",
                table: "Animal",
                column: "IdAutor",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_Alimentacion_Usuario_IdAutor",
                table: "Alimentacion",
                column: "IdAutor",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_EventoSanitario_Usuario_IdAutor",
                table: "EventoSanitario",
                column: "IdAutor",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_MovimientoAnimal_Usuario_IdAutor",
                table: "MovimientoAnimal",
                column: "IdAutor",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_Tratamiento_Usuario_IdAutor",
                table: "Tratamiento",
                column: "IdAutor",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_Recordatorio_Usuario_IdAutor",
                table: "Recordatorio",
                column: "IdAutor",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_Recordatorio_Usuario_IdResponsable",
                table: "Recordatorio",
                column: "IdResponsable",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(
                name: "FK_GenealogiaAnimal_Usuario_IdAutor",
                table: "GenealogiaAnimal",
                column: "IdAutor",
                principalTable: "Usuario",
                principalColumn: "IdUsuario",
                onDelete: ReferentialAction.Restrict);
        }
    }
}
