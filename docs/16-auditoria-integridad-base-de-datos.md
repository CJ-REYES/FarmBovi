# Auditoría e Integridad del Modelo de Datos — FarmBovi (MariaDB / EF Core 10)

**Rama:** `fix/database-integrity-audit`  
**Migración incremental aplicada:** `20261129070643_HardenDatabaseIntegrityAndAudit` (migración #12 sobre el historial intacto de 11 migraciones previas).  
**Motor validado:** MariaDB `13.0.2-MariaDB` + `MySql.EntityFrameworkCore` 10.0.12 + EF Core 10.

---

## 1. Resumen Ejecutivo de la Auditoría

Se auditaron las **20 entidades** de `FarmDbContext`, sus configuraciones Fluent API, las 11 migraciones históricas, índices, claves primarias/foráneas, políticas de borrado, auditoría, concurrencia optimista y sincronización offline-first:

| Área auditada | Resultado | Acción aplicada |
|---|---|---|
| Entidades duplicadas | 0 tablas duplicadas (20 entidades con responsabilidades separadas). | Verificado mediante prueba automatizada sobre `FarmDbContext.Model`. |
| Identificadores UUID | 100% PKs y FKs de identidad usan `Guid` con `char(36)` y `ValueGeneratedNever()`. | Blindado con prueba de modelo relacional. |
| Cascadas destructivas | 0 relaciones con `DeleteBehavior.Cascade` (100% `DeleteBehavior.Restrict`). | Blindado con prueba de modelo y prueba de rechazo `DELETE` en MariaDB real. |
| Claves foráneas faltantes | `EventoSeguridadSesion` carecía de FKs hacia `SesionDispositivo` y `DispositivoUsuario` y de índice en `IdDispositivoUsuario`. | Añadidas `FK_EventoSeguridadSesion_SesionDispositivo_IdSesion`, `FK_EventoSeguridadSesion_DispositivoUsuario_IdDispositivoUsuario`, índice `IX_EventoSeguridadSesion_IdDispositivoUsuario`, saneamiento no destructivo en migración y ajuste en `AuthController`/`DeviceSessionService`. |
| Auditoría y Concurrencia | Ninguna entidad persistía `ActualizadoEn`; `Usuario` y `UsuarioRancho` carecían de `VersionRegistro` (`IsConcurrencyToken`). | Añadido `ActualizadoEn` (`datetime(6)`, estampado automáticamente en `SaveChanges`/`SaveChangesAsync`) en las 14 entidades de negocio/administración y `VersionRegistro` en `Usuario` y `UsuarioRancho` con backfill no destructivo. |
| Índices críticos | Faltaban índices compuestos para Pull/Auditoría por entidad, autorización de membresías, filtros por borrado lógico y consultas cronológicas por animal. | Añadidos 12 índices compuestos y convertida `IX_CambioServidor_IdOperacion` a `UNIQUE` (relación 1:1 Push, múltiples `NULL` permitidos para origen `API`). |
| Restricciones `CHECK` | El esquema carecía de restricciones `CHECK` a nivel de motor. | Añadidas 29 restricciones `CHECK` de versiones positivas, cantidades/dosis/pesos positivos, rangos de fechas, exclusividad animal/lote y validez genealógica. |
| Historial de migraciones | 11 migraciones previas conservadas íntegras (sin eliminar ni reescribir historial). | Nueva migración incremental reversible `20261129070643_HardenDatabaseIntegrityAndAudit` con `HasPendingModelChanges() == false`. |

---

## 2. Hallazgos Corregidos en Detalle

### 2.1 Integridad Referencial en Seguridad de Sesiones
- **`EventoSeguridadSesion`**:
  - Se añadieron las claves foráneas `FK_EventoSeguridadSesion_SesionDispositivo_IdSesion` y `FK_EventoSeguridadSesion_DispositivoUsuario_IdDispositivoUsuario` (`ON DELETE RESTRICT`) junto con el índice `IX_EventoSeguridadSesion_IdDispositivoUsuario`.
  - Se corrigieron `AuthController.Revalidate` y `DeviceSessionService.RevokeAllUserSessionsAsync` para pasar `null` en `IdSesion` cuando el identificador recibido no corresponde a una sesión persistida en `SesionDispositivo`.
  - En la migración `Up()`, cualquier referencia huérfana existente se normaliza a `NULL` antes de crear las FKs (cero registros de auditoría eliminados).

### 2.2 Auditoría (`ActualizadoEn`) y Concurrencia Optimista (`VersionRegistro`)
- Se añadió `ActualizadoEn` (`datetime(6) NOT NULL`) en `Usuario`, `UsuarioRancho`, `Rancho`, `Lote`, `Animal`, `Alimentacion`, `MovimientoAnimal`, `EventoSanitario`, `Tratamiento`, `Recordatorio`, `GenealogiaAnimal`, `ArchivoMultimedia`, `Pesaje` y `EventoReproductivo`.
- `FarmDbContext.StampAuditTimestamps()` actualiza automáticamente `ActualizadoEn` en UTC en cada `Added` o `Modified` (tanto vía REST como vía Sync Push) sin modificar `CreadoEn`.
- Se añadió `VersionRegistro` (`bigint NOT NULL`, `IsConcurrencyToken()`) a `Usuario` y `UsuarioRancho`, incrementado explícitamente en `UsuarioController` y `UsuarioRanchosController`.
- Backfill seguro en migración para datos existentes: `ActualizadoEn = COALESCE(EliminadoEn, CreadoEn)` (`COALESCE(FechaBaja, FechaAlta)` en `UsuarioRancho`) y `VersionRegistro = GREATEST(VersionRegistro, 1)`.

### 2.3 Índices Compuestos y Unicidad en Sincronización
- `CambioServidor`:
  - Nuevo índice `IX_CambioServidor_IdRancho_Entidad_OcurrioEn_IdCambio` para paginación `cursorOpaco` filtrada por entidad en `GET /api/sync/cambios` y `GET /api/sync/auditoria`.
  - `IX_CambioServidor_IdOperacion` promovido a `UNIQUE` (garantiza unicidad 1:1 entre operación Push y cambio del servidor, manteniendo múltiples `NULL` para operaciones REST). En la migración `Up()`/`Down()` se suelta y recrea `FK_CambioServidor_RegistroSyncServidor_IdOperacion` en orden seguro para MariaDB/MySQL.
- `RegistroSyncServidor`:
  - `IX_RegistroSyncServidor_IdUsuario_AplicadoEn` (creado antes de retirar `IX_RegistroSyncServidor_IdUsuario` para preservar el respaldo de la FK en MariaDB/MySQL) e `IX_RegistroSyncServidor_IdRancho_IdDispositivo_AplicadoEn`.
- Consultas operativas multi-rancho:
  - `UsuarioRancho`: `IX_UsuarioRancho_IdUsuario_Estado_FechaBaja`.
  - `Animal`: `IX_Animal_IdRancho_EliminadoEn`, `IX_Animal_IdRancho_Estado`.
  - `Lote`: `IX_Lote_IdRancho_EliminadoEn`.
  - `Recordatorio`: `IX_Recordatorio_IdRancho_EliminadoEn_FechaProgramada`.
  - `MovimientoAnimal`: `IX_MovimientoAnimal_IdAnimal_Fecha`.
  - `Pesaje`: `IX_Pesaje_IdAnimal_Fecha`.
  - `EventoSanitario`: `IX_EventoSanitario_IdAnimal_Fecha`.
  - `ArchivoMultimedia`: `IX_ArchivoMultimedia_EntidadRelacionada_IdEntidadRelacionada`, `IX_ArchivoMultimedia_IdRancho_ChecksumSha256`.

### 2.4 Restricciones `CHECK` en Motor MariaDB / MySQL
- Versiones positivas (`>= 1`) en todas las entidades versionadas + `CambioServidor.Version` + `RegistroSyncServidor.VersionResultante`.
- `Alimentacion`: `Cantidad > 0`, `Fin IS NULL OR Fin >= Inicio`, y exclusividad `((IdAnimal IS NOT NULL AND IdLote IS NULL) OR (IdAnimal IS NULL AND IdLote IS NOT NULL))`.
- `Pesaje`: `PesoRealKg > 0` y `ConfianzaModelo IS NULL OR (ConfianzaModelo >= 0 AND ConfianzaModelo <= 1)`.
- `Tratamiento`: `Dosis > 0` y `FechaFin IS NULL OR FechaFin >= FechaInicio`.
- `Recordatorio`: `NOT (IdAnimal IS NOT NULL AND IdLote IS NOT NULL)`.
- `GenealogiaAnimal`: al menos un progenitor, sin auto-parentesco y `IdPadre <> IdMadre`.
- `EventoReproductivo`: `IdSemental IS NULL OR IdSemental <> IdAnimal`.
- `ArchivoMultimedia`: `TamanoBytes >= 0`.
- `UsuarioRancho`: `FechaBaja IS NULL OR FechaBaja >= FechaAlta`.

### 2.5 Observaciones Documentadas sobre Propiedades Existentes
- **`CambioServidor.Despues` vs `CambioServidor.Datos`:** Se conservan ambas columnas intencionalmente porque `Despues` preserva el estado final completo en auditoría (incluso para `Operacion = 'Eliminar'`) mientras `Datos` se mantiene en `NULL` para tombstones consumidos por Pull (`GET /api/sync/cambios`).

---

## 3. Verificación y Pruebas Ejecutadas

- **Suite de auditoría estructural (`BackEnd.Tests/DatabaseIntegrityAuditTests.cs`):** 4/4 pruebas unitarias sobre el modelo relacional (`HasPendingModelChanges() == false`, 12 migraciones ordenadas, 20 tablas sin duplicados, 100% UUID `char(36)`, 0 cascadas destructivas, FKs/índices/`CHECK`s completos y `ActualizadoEn` automático).
- **Suite real contra MariaDB `13.0.2-MariaDB` (`MariaDbDatabaseIntegrityIntegrationTests` + `MySqlIntegrationTests`):** **9/9 pruebas superadas (0 fallos, 0 omitidas)**:
  1. Instalación limpia desde cero (`MigrateAsync()`) con 0 cambios pendientes.
  2. Actualización desde `20261127085725_ExpandAnimalProcedenciaCatalog` con datos reales + referencias huérfanas → conservación del 100% de registros, backfill correcto y **paridad exacta de `INFORMATION_SCHEMA`** (tablas, columnas, índices, FKs y `CHECK`s) frente a instalación nueva.
  3. Actualización completa desde la primera migración `20261116071310_InitialMySqlModels` (IDs `int` → `char(36)` + normalización de procedencia + auditoría) → conservación de datos y **paridad exacta de `INFORMATION_SCHEMA`** frente a instalación nueva.
  4. Rollback real (`Down`) hacia `20261127085725_ExpandAnimalProcedenciaCatalog` y re-aplicación (`Up`) sin pérdida de información.
  5. Validación directa en motor MariaDB de rechazo ante violaciones de `CHECK` y `FK RESTRICT`.
  6. Ejecución íntegra de las 5 pruebas existentes de `MySqlIntegrationTests` (concurrencia optimista, idempotencia concurrente, genealogía y unicidad de correo).
