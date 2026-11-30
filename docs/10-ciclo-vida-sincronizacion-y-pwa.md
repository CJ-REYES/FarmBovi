# 10. Ciclo de Vida de Sincronización, Recuperación y Limitaciones PWA/Service Worker

Este documento describe la integración completa de `SyncScheduler` con el ciclo de vida de la aplicación, la coordinación entre pestañas, el aislamiento multiusuario y el alcance real del Service Worker (`Background Sync`) en FarmBovi / GanaBivi.

---

## 1. Disparadores del Ciclo de Vida (`SyncScheduler`)

`SyncScheduler` (`FrontEnd/src/services/sync/sync-scheduler.ts`) centraliza todos los eventos que activan sincronización o actualización de indicadores, aplicando límites de frecuencia y coalescencia por prioridad para evitar solicitudes excesivas o ejecuciones simultáneas:

| Disparador (`SyncTriggerReason`) | Fuente de activación | Prioridad | Ventana mínima (Rate Limit) | Reconcilia `unknown_result` sin esperar backoff |
| :--- | :--- | :---: | :---: | :---: |
| `manual` | Botón manual, reintento de fallidas o reconciliación de agotadas | 7 | `0 ms` (nunca bloqueado) | Sí |
| `auth_changed` | Login online, revalidación de sesión offline o renovación de cuenta | 6 | `0 ms` | Sí |
| `online_recovered` | `window.online` y transición `offline -> online` en `ConnectivityService` | 5 | `1.5 s` (omitido si venía de `offline`) | Sí |
| `startup` | Arranque de la app (`SyncScheduler.handleAppStartup`) | 4 | `0 ms` | Sí |
| `app_resumed` | `visibilitychange` (`visible`), `focus` y `pageshow` (`persisted`) | 3 | `5 s` | Sí |
| `background_sync` | Mensaje `BACKGROUND_SYNC_REQUESTED` desde `src/pwa/sw.ts` | 2 | `5 s` | Sí |
| `local_mutation` | Hook `creating` sobre `db.outbox` o `db.media` (debounce `1.5 s`) | 1 | `1.5 s` | No |
| `periodic_poll` | Sondeo periódico en primer plano (`45 s`) y temporizador de backoff | 0 | `30 s` | No |

### Comportamiento clave por evento

1. **Apertura de la aplicación (`handleAppStartup`)**:
   - Ejecuta `StorageMonitor.verifyAndRecoverIntegrity(new Set())` y `MediaSyncEngine.recoverInterruptedUploads()` **incluso si la app reabre sin conexión**.
   - Recupera operaciones `processing` interrumpidas tras un crash (`-> unknown_result` si ya se enviaron a red, o `-> pending` si no alcanzaron a enviarse), trabajos BoviScale en `enviando_analisis`, archivos en `subiendo` y desalineaciones `entidad <-> Outbox <-> conflicto`.
   - Solicita almacenamiento persistente (`StorageMonitor.initPersistenceAndCheck()`).
   - Si existe sesión activa y conectividad real con el backend, dispara `startup`; si está offline con trabajo pendiente, intenta registrar Background Sync progresivo.
2. **Recuperación de conectividad (`online_recovered`)**:
   - Al volver Internet (`window.online` o sonda `ConnectivityService`), dispara recuperación automáticamente sin que el usuario tenga que navegar a otra pantalla.
   - Reconcilia de inmediato operaciones `unknown_result`, despacha pendientes/reintentables y ejecuta Pull incremental.
3. **Regreso desde segundo plano (`app_resumed`)**:
   - Detecta `visibilitychange` a `visible`, `focus` y `pageshow` (`event.persisted`, bfcache en iOS/móviles).
   - Sondea la conectividad real con el backend, actualiza inmediatamente los indicadores UI y ejecuta `app_resumed` tanto si hay trabajo local (`pending`, `retryable`, `unknown_result`, `failed`, archivos) como si Push/Pull están listos (para detectar cambios remotos hechos desde Web u otro dispositivo).
4. **Cambios de autenticación (`handleAuthSessionChanged`)**:
   - Conectado en `AuthService` (`login`, `logout`, `logoutAndRemoveLocalAccess`, `lockNativeSession`, `switchNativeAccount`, `activateOfflineUnlockedAccount`, `revalidateOfflineSessionOnline`, `tryRefreshSession`, `bootstrapSession` y sincronización entre pestañas por `StorageEvent`).
   - Incrementa `sessionEpoch`, limpia temporizadores y seguimientos pendientes, re-enlaza hooks de Dexie a la base de datos aislada de la cuenta activa (`DatabaseManager.getActiveDatabaseName()`) y reinicia el estado derivado del usuario previo.

---

## 2. Protección contra Concurrencia, Estados Obsoletos y Aislamiento Multiusuario

### Exclusión mutua y coordinación entre pestañas (`FrontEnd/src/services/sync/sync-lock.ts`)
- **Web Locks API (`navigator.locks`)**: candado exclusivo no bloqueante (`ifAvailable: true`) que el navegador libera automáticamente si una pestaña muere inesperadamente.
- **Respaldo `localStorage` con TTL y heartbeat**. Para entornos sin Web Locks, cada adquisición genera su identificador de lease y la pestaña lo renueva cada `TTL / 3` mientras siga vigente. El TTL predeterminado es de 60 segundos. Si se cierra la pestaña, otro ciclo puede reclamar el lease al expirar. Una finalización tardía solo libera el lease que adquirió.
- El Push invocado desde un formulario y la recuperación de operaciones interrumpidas al iniciar comparten el candado del ciclo. El cambio de cuenta solo libera el lease de la pestaña propietaria.
- **Contención sin falsos errores**: cuando otra pestaña sostiene el candado vigente, `SyncEngine.getLastSkipReason()` informa `'locked_by_other_tab'` y `SyncScheduler` mantiene los indicadores estables sin marcar error fatal.
- **Difusión entre pestañas (`SyncCrossTabChannel`)**: al completar un ciclo, la pestaña ganadora publica `SYNC_CYCLE_COMPLETED` por `BroadcastChannel` (con respaldo `localStorage` `storage` event). Las demás pestañas abiertas de la misma cuenta actualizan al instante sus indicadores y notifican a las vistas suscritas a `subscribeToDataUpdates`.

### Protección contra sobreescritura por ciclos o lecturas antiguas
- `SyncScheduler` mantiene dos contadores monotónicos: `sessionEpoch` (cambio de sesión/usuario) y `stateReadSeq` / `latestCommittedStateSeq`.
- Cualquier `refreshState()` lento o ciclo de sincronización iniciado antes de un cambio de sesión o antes de un estado más reciente descarta su resultado al finalizar sin sobrescribir el snapshot actual.

### Aislamiento estricto entre cuentas
- Cada cuenta opera en su propia base IndexedDB aislada (`FarmBoviLocalDB_<userId>`).
- `SyncEngine.sync` y `PushSyncEngine.pushPendingOperations` validan `isSessionStillValid()` (comprobando `sessionEpoch`, `!DatabaseManager.isLocked()`, `DatabaseManager.getActiveDatabaseName()` y usuario en sesión) antes y durante Push, Pull y Media.
- Una sesión nueva **nunca ejecuta operaciones pendientes de otro usuario**, y las operaciones pendientes del usuario anterior permanecen intactas en su propia base local.

### Disponibilidad local continua durante la sincronización
- Mientras `isSyncing === true`, los repositorios transaccionales de IndexedDB siguen plenamente operativos para lecturas y escrituras locales. Si el usuario crea o edita registros mientras hay un ciclo en curso, la operación se guarda atómicamente en IndexedDB + Outbox y se programa un único seguimiento (`queuedFollowUpTrigger`) al terminar el ciclo activo.

---

## 3. Service Worker y Background Sync: Limitaciones Reales de Plataforma

Archivo: `FrontEnd/src/pwa/sw.ts` y `FrontEnd/src/services/sync/sync-scheduler.ts`.

### Qué SÍ hace el Service Worker
- Cuando la aplicación está offline con operaciones pendientes, `SyncScheduler` intenta registrar de forma progresiva la etiqueta `farmbovi-sync` vía `ServiceWorkerRegistration.sync.register('farmbovi-sync')`.
- Si el navegador dispara el evento `sync` y existe **al menos una ventana/pestaña abierta**, `sw.ts` elige un único cliente preferido (enfocado o visible primero) y le envía `{ type: 'BACKGROUND_SYNC_REQUESTED', tag, requestedAt }`.
- `SyncScheduler` escucha ese mensaje directamente en `navigator.serviceWorker`, verifica que exista sesión autenticada activa y dispara el ciclo `background_sync` respetando locks y rate limiting.

### Limitaciones explícitas de plataforma (no prometidas como garantizadas)
1. **iOS Safari / WebKit y Firefox**: no implementan la API estándar `Background Sync` (`SyncManager`), por lo que el sistema operativo nunca despertará al Service Worker al volver Internet.
2. **Aplicación completamente cerrada (`windowClients.length === 0`)**:
   - Por diseño de seguridad de FarmBovi, el JWT de acceso reside en memoria/`sessionStorage` (nunca en claro en `localStorage` ni en IndexedDB), y el acceso offline local requiere desbloqueo explícito en la ventana.
   - Por lo tanto, cuando todas las pestañas están cerradas, el Service Worker **no ejecuta peticiones autenticadas de escritura ni promete sincronización garantizada con la app cerrada**. Finaliza limpiamente sin fabricar confirmaciones ni generar errores falsos.

### Comportamiento alternativo garantizado
Para cubrir el 100% de dispositivos (Android, iOS PWA, desktop Chromium/Safari/Firefox):
1. Todas las operaciones locales y sus UUID `idOperacion` persisten de forma atómica en IndexedDB (`db.outbox`) antes de cualquier intento de red.
2. Al reabrir la app (`handleAppStartup`), al volver de segundo plano (`visibilitychange` / `focus` / `pageshow`) o al recuperar conexión (`window.online` / `ConnectivityService`), `SyncScheduler` ejecuta automáticamente la recuperación de integridad, reconciliación de `unknown_result`, Push de pendientes y Pull incremental, actualizando los indicadores con el estado real.
