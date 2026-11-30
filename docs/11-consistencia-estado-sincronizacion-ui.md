# 11. Consistencia de Indicadores de Sincronización en Interfaz

Este documento describe la arquitectura de fuente única de verdad que unifica el estado de sincronización y conectividad en toda la aplicación (Topbar, Dashboard, `SyncStatusBadge`, `SyncStatusPanel`, `MobileBottomNav`, `NativeStatusBanners`, `PwaStatus`, `PermissionsAndCapabilitiesPanel` y pantallas internas).

---

## 1. Única Fuente de Verdad

- **Motor y store único**: `SyncScheduler` (`FrontEnd/src/services/sync/sync-scheduler.ts`) expuesto a React mediante `useSyncStatus()` (`FrontEnd/src/hooks/useSyncStatus.ts`) y `useConnectivity()` (`FrontEnd/src/hooks/useConnectivity.ts`, unificado sobre `useSyncStatus()` para eliminar estados locales divergentes de conectividad).
- **Contadores y derivados calculados en un solo lugar (`SyncSchedulerSnapshot`)**:
  - `connectivityState` / `connectivityLabel` (`online` / `offline` / `backend_unreachable`), estrictamente separado de `syncState` / `syncStateLabel`.
  - `counts`:
    - `queuedPendingOperationsCount` (`pending`)
    - `processingOperationsCount` (`processing`)
    - `retryableOperationsCount` (`retryable`)
    - `unknownResultOperationsCount` (`unknown_result`)
    - `pendingOperationsCount` = suma de los 4 estados pendientes/recuperables anteriores (nunca omite `retryable`, `processing` ni `unknown_result`).
    - `confirmedOperationsCount` (`confirmed`)
    - `failedOperationsCount` (`failed`)
    - `conflictOperationsCount` (`conflict`) y `pendingConflictsCount`
    - `pendingFilesCount` / `failedFilesCount`. Cada subida activa se cuenta una sola vez como archivo, aunque su operación aparezca en la cola. Los fallos con reintento automático aún disponible cuentan como pendientes. La baja de un archivo sigue contando como una operación de la cola.
  - `totalPendingWork = pendingOperationsCount + pendingFilesCount`
  - `totalAttentionCount = failedOperationsCount + failedFilesCount + pendingConflictsCount`
  - `totalBadgeCount = totalPendingWork + totalAttentionCount` (insignia idéntica en `Topbar`, `MobileBottomNav`, `SyncStatusBadge` y `DashboardPage`).
  - `hasActionableIssue = authRequired || totalAttentionCount > 0`
  - `statusRevision`: revisión monotónica que dispara actualización instantánea de `SyncStatusPanel` tras cada transición de estado (sin depender de sondeos de 4 s).

---

## 2. Eliminación de Errores Obsoletos y Explicaciones Comprensibles

- **Limpieza automática de errores obsoletos**:
  - Cuando las operaciones fallidas o `unknown_result` se confirman o reconcilian contra el servidor (`APPLIED` / `ACCEPTED` / `ALREADY_PROCESSED`) o se descartan y ya no quedan fallos/conflictos/401 activos, `SyncScheduler` limpia `lastErrorMessage` automáticamente y `SyncMetadataRepository.reconcileStalePushErrors(...)` limpia los errores persistidos de fase `push` de las entidades resueltas.
  - Si un ciclo deja solo operaciones recuperables (`unknown_result` o `retryable`) sin fallos permanentes, no se fija un mensaje de error falso; los indicadores reflejan el estado real (`Verificando con servidor` o `Reintento programado`).
- **Presentador unificado** (`FrontEnd/src/services/sync/sync-status-presenter.ts`):
  - `explainSyncError(op)`: traduce códigos HTTP (`401`, `403`, `404`, `409`, `422`, `429`, `5xx`), `TIMEOUT`, `NETWORK_ERROR`, `UNKNOWN_RESULT` y `reintentosAgotados` a título, explicación clara y acción recomendada para el usuario, junto con un bloque desplegable de detalle técnico (`idOperacion`, `idEntidad`, intentos, código HTTP y campos de validación).
  - `formatLastConfirmedSync(lastCompletedSyncAt)`: formato único de última sincronización confirmada compartido por Dashboard, SyncStatusPanel, SyncStatusBadge y Topbar.

---

## 3. Consistencia por Registro Individual (`RecordSyncBadge`)

- Componente compartido: `FrontEnd/src/components/shared/RecordSyncBadge.tsx` respaldado por `resolveRecordSyncPresentation(syncStatus, outboxState)`.
- **Invariante**: nunca marca un registro como `Sincronizado` si `syncStatus !== 'synced'` o si existe una operación Outbox no confirmada (`pending`, `processing`, `retryable`, `unknown_result`, `failed`, `conflict`).
- Integrado en Dashboard (`Actividad Reciente`), `CattleListPage`, `CattleDetailPage`, `BoviScalePage` (ambas vistas), `RanchesPage` y `SettingsPage`.
