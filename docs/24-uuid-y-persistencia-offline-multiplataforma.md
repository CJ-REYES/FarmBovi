# Corrección de UUID y Persistencia Offline Multiplataforma

Este documento detalla la resolución del error `crypto.randomUUID is not a function` y el blindaje de la generación de identificadores y transacciones offline en **GanaBivi**.

---

## 1. Causa raíz técnica

La API `crypto.randomUUID()` exige un **Contexto Seguro** (`window.isSecureContext === true`: `https://`, `http://localhost` o PWA HTTPS). Cuando un productor abre GanaBivi desde un dispositivo móvil Android/iOS accediendo a una IP de red local por HTTP (`http://192.168.x.x:5173`), los navegadores modernos marcan `isSecureContext = false` y **omiten `crypto.randomUUID`**, mientras que **`crypto.getRandomValues()`** (CSPRNG del SO) sí permanece disponible.

En la auditoría del código fuente se encontraron **38 llamadas directas a `crypto.randomUUID()`** repartidas en 23 archivos de producción (incluyendo `cattle.service.ts`, repositorios Dexie, `Outbox`, motores Push/Pull y servicios de dominio), además de respaldos heredados con `Math.random()` en `lib/uuid.ts`, `sync-lock.ts` y `system-notifications.service.ts`.

---

## 2. Servicio centralizado basado en `uuid`

- **Biblioteca evaluada e integrada:** `uuid` (`uuid@14.0.3`, estándar RFC 9562 / RFC 4122, tipos TypeScript incluidos, sin dependencias).
- **Implementación centralizada:** [`FrontEnd/src/lib/uuid.ts`](../FrontEnd/src/lib/uuid.ts):
  - `generateUuid()` delega en `v4()` de `uuid`:
    - Usa `crypto.randomUUID()` cuando está disponible en contextos seguros.
    - Usa `crypto.getRandomValues()` (CSPRNG) automáticamente en contextos HTTP por IP local donde `crypto.randomUUID` no existe.
    - **Nunca usa `Math.random()`** ni generadores criptográficos propios.
    - Si un entorno carece totalmente de Web Crypto (CSPRNG), lanza explícitamente `UuidGenerationError`.
  - `isValidUuid()` delega en `validate()` de `uuid` manteniendo compatibilidad total con todos los UUID existentes en IndexedDB y el Backend `.NET 10`.
  - `getUuidEnvironmentDiagnostics()` expone el estado de `isSecureContext`, `randomUUID`, `getRandomValues` y la estrategia activa.

---

## 3. Atomicidad, pre-generación de IDs e idempotencia

1. **Identificadores antes de persistir:**
   - En [`base-transactional.repository.ts`](../FrontEnd/src/lib/database/repositories/base-transactional.repository.ts), tanto `preparedRecordId` como `preparedOperationId` se generan y validan **antes** de iniciar `db.transaction('rw', ...)`. Si falla la generación del UUID, IndexedDB no se toca.
   - [`outbox.repository.ts`](../FrontEnd/src/lib/database/repositories/outbox.repository.ts) acepta `idOperacion` pre-generado validado con `isValidUuid()`.
   - [`media.repository.ts`](../FrontEnd/src/lib/database/repositories/media.repository.ts) y [`weighing.repository.ts`](../FrontEnd/src/lib/database/repositories/weighing.repository.ts) pre-generan sus UUID antes de escribir en Dexie.
2. **Rollback atómico en IndexedDB:**
   - La escritura de la entidad y el registro correspondiente en `db.outbox` ocurren dentro de la misma transacción `rw` de Dexie. Si falla `db.outbox.put` (por ejemplo, `QuotaExceededError`), IndexedDB revierte la entidad completamente y el error se propaga a la UI sin mostrar confirmación de éxito.
3. **Prevención de duplicados e idempotencia en Push:**
   - Reintentar una operación `CREATE` con el mismo `idEntidad` (incluso si la operación previa quedó en `pendiente`, `en_proceso` o `fallido`) reutiliza la operación existente sin duplicar filas en `db.outbox`, preservando el `idOperacion` permanente para que el Backend responda `DuplicadoIdempotente` al recuperar Internet.

---

## 4. Auditoría de APIs con requisito de Contexto Seguro

| API utilizada | Requiere Contexto Seguro | Estado en GanaBivi |
| :--- | :---: | :--- |
| `crypto.randomUUID()` | Sí | Eliminadas todas las llamadas directas; reemplazada por `generateUuid()` (`uuid` + `crypto.getRandomValues`) |
| `crypto.getRandomValues()` | No | Disponible en HTTP LAN, HTTPS y PWA (usado internamente por `uuid`) |
| `crypto.subtle.digest()` | Sí | Protegido en `media.repository.ts` con degradación controlada (`checksumSha256 = null`) |
| `navigator.mediaDevices.getUserMedia()` | Sí | Protegido en `permissions-manager.service.ts` verificando `window.isSecureContext` |
| `navigator.serviceWorker` | Sí | Protegido en `registerSW.ts`, `update-manager.ts` y `sync-scheduler.ts` |
| `PublicKeyCredential` (WebAuthn) | Sí | Protegido en `biometric.adapter.ts` verificando `window.isSecureContext` |
| `navigator.clipboard.writeText()` | Sí | Protegido con `try/catch` en `DownloadPage.tsx` |

---

## 5. Verificación automatizada

La suite [`FrontEnd/src/services/uuid-and-persistence.multiplatform.test.ts`](../FrontEnd/src/services/uuid-and-persistence.multiplatform.test.ts) valida:
- Chrome Android sobre IP local HTTP (`isSecureContext = false`, `crypto.randomUUID = undefined`).
- Safari iOS móvil offline (lote, animal, traslado y pesaje).
- Navegadores de escritorio y PWA instalada (contexto seguro).
- Ausencia total de CSPRNG: rechazo explícito sin usar `Math.random()` y `0` registros huérfanos.
- Rollback atómico ante `QuotaExceededError` en `db.outbox`.
- Guardado simultáneo (5 animales concurrentes con UUIDs y `idOperacion` únicos).
- Reintento de operación sin duplicados + recuperación de red e idempotencia en `PushSyncEngine`.
