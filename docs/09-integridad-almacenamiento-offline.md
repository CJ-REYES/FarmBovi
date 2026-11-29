# Integridad de Almacenamiento Local Offline (IndexedDB / Dexie 4)

Documentación del esquema, migraciones, atomicidad transaccional, manejo de cuota y política de limpieza segura implementados en `FarmBoviLocalDB`.

## 1. Esquema e Índices (Dexie v8)

`FarmBoviLocalDB` ([db.ts](../FrontEnd/src/lib/database/db.ts)) opera con aislamiento físico por cuenta (`FarmBoviLocalDB_<userId>` vía `DatabaseManager`) y versión actual **`CURRENT_LOCAL_SCHEMA_VERSION = 8`** ([migrations.ts](../FrontEnd/src/lib/database/migrations.ts)).

### Índices y restricciones de unicidad clave

| Tabla | Llave primaria | Índices de unicidad y consulta |
| --- | --- | --- |
| `outbox` | `id` | `&idOperacion` (único), `[entidad+idEntidad]`, `[entidad+estado]`, `idRancho`, `estado`, `fechaCreacion`, `proximoIntento` |
| `syncConflicts` | `idConflicto` | `idOperacion` (deduplicado en migración v8 + unicidad aplicada por `ConflictRepository`), `[entidad+idEntidad]`, `estadoResolucion`, `fechaDeteccion` |
| `media` | `id` | `remoteId`, `ranchId`, `cattleId`, `estadoArchivo`, `idOperacionSubida`, `checksumSha256` (v8) |
| `syncCheckpoints` | `entidad` | `cursorOpaco`, `actualizadoEn` (cursores aislados por rancho en `cursorsByRanch`) |
| Entidades de negocio (`ranches`, `lots`, `cattle`, `genealogy`, `movements`, `weighings`, `healthRecords`, `treatments`, `feedingRecords`, `reproductionRecords`, `alerts`) | `id` (UUID v4) | `localNumericId`, `remoteId`, `ranchId`, `syncStatus`, `updatedAt` + índices de relación (`cattleId`, `loteId`, `eventoSanitarioId`, `padreId`, `madreId`) |

### Migración no destructiva v6 → v7 → v8

- **v7:** Migra estados legados en español del Outbox al ciclo canónico de 7 estados (`pending`, `processing`, `confirmed`, `retryable`, `failed`, `conflict`, `unknown_result`) e inicializa trazabilidad (`ultimoEnvioEn`, `ultimaReconciliacionEn`, `intentosReconciliacion`).
- **v8:**
  1. Deduplica cualquier conflicto repetido por `idOperacion` (conservando el conflicto pendiente/más reciente) antes de aplicar el índice único `&idOperacion`.
  2. Realiza backfill no destructivo de `localNumericId` estable en todas las entidades de negocio.
  3. Realiza backfill de `idRancho`, `requiereIntervencion` y `reintentosAgotados` en `outbox` sin eliminar ni modificar operaciones no confirmadas.

## 2. Garantías Transaccionales y Estabilidad de UUID

1. **Atomicidad entidad + Outbox:** Toda mutación (`CREATE`, `UPDATE`, `DELETE`) pasa por `BaseTransactionalRepository.executeOutboxTransaction` ([base-transactional.repository.ts](../FrontEnd/src/lib/database/repositories/base-transactional.repository.ts)) o transacciones `'rw'` dedicadas (`MovementRepository.createMovementWithSideEffects`, `WeighingRepository.confirmFromAnalysisJob`, `MediaRepository.saveCapture`, `ReproductionRepository.updateRecoverable`), garantizando rollback total si falla la escritura del registro o del Outbox.
2. **Sin persistencia alternativa:** Todos los módulos CRUD —incluido `RanchService` ([ranch.service.ts](../FrontEnd/src/services/ranch.service.ts)) y la hidratación de ranchos en `AuthService` ([auth.service.ts](../FrontEnd/src/services/auth.service.ts))— delegan a sus repositorios transaccionales (`RanchRepository`, `AlertRepository`, etc.).
3. **UUID estables y sin colisiones:** Los UUID (`id` e `idOperacion`) se generan antes de abrir la transacción Dexie. Reutilizar un UUID activo con datos distintos lanza `DuplicateEntityUuidError`, las operaciones duplicadas idénticas se deduplican sin crear entradas repetidas en `db.outbox` y la inserción con `db.outbox.add` impone unicidad estricta de `&idOperacion`.
4. **Protección contra sobrescritura:** `BaseTransactionalRepository.upsertFromServer`, `GenealogyRepository.reconcileServerSnapshot`, `ReproductionRepository.reconcileServerSnapshot` y `AuthService.reconcileLocalCacheForUser` verifican tanto `syncStatus` como la presencia de operaciones no confirmadas en `db.outbox`.

## 3. Manejo de Cuota (`QuotaExceededError`), Recuperación y Limpieza Segura

Implementado en [storage-monitor.ts](../FrontEnd/src/lib/database/storage-monitor.ts):

- **Manejo de cuota:** `isQuotaExceededError` detecta fallos de cuota en todos los navegadores y wrappers Dexie; la transacción hace rollback atómico y lanza `StorageQuotaExceededError` sin eliminar operaciones pendientes.
- **Recuperación tras cierre inesperado (`StorageMonitor.verifyAndRecoverIntegrity`):**
  - Recupera operaciones atascadas en `processing` (`unknown_result` si ya tenían `ultimoEnvioEn`, `pending` si no se enviaron) y trabajos BoviScale en `enviando_analisis`.
  - Repara inconsistencias entre `syncStatus` de las entidades, el Outbox activo y los conflictos pendientes sin borrar registros.
- **Política de limpieza segura (`StorageMonitor.runSafeCleanup`):**
  - **Nunca elimina:** operaciones Outbox con `estado !== 'confirmed'`, conflictos pendientes (`estadoResolucion === 'pendiente'`), checkpoints, entidades sin confirmar ni `blobData` de fotos pendientes de subida.
  - **Únicamente depura:** historial `confirmed` de Outbox (> 7 días), conflictos resueltos (> 14 días), trabajos IA finalizados/cancelados (> 14 días) y `blobData` de fotografías ya confirmadas en servidor (`subido` + `synced` + `urlRemota`/`remoteId`, conservando sus metadatos y URL remota). Se ejecuta automáticamente bajo presión de cuota (≥ 85%).
