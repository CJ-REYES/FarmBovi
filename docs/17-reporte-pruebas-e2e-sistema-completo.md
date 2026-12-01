# 17 · Reporte de Suite de Pruebas Automatizadas E2E y Cobertura (Sistema Completo)

- **Repositorio:** `CJ-REYES/FarmBovi`
- **Rama:** `test/full-system-e2e`
- **Fecha de verificación:** 2026-11-29
- **Resultado global:** **487 / 487 pruebas automatizadas aprobadas (0 fallidas, 0 omitidas)**

---

## 1. Resumen Ejecutivo

La suite automatizada demuestra de extremo a extremo que **FarmBovi / GanaBivi** opera correctamente en modo online, offline y multidispositivo **sin utilizar mocks que sustituyan la lógica bajo prueba**:

| Capa de pruebas | Framework / Motor | Archivos | Pruebas ejecutadas | Aprobadas | Fallidas | Omitidas |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **E2E Sistema Completo (Navegador real)** | Playwright + Chromium + IndexedDB real + SW real + API .NET 10 real + MariaDB 13 efímera | 5 | 7 | **7** | 0 | 0 |
| **Frontend (Unit, Integración, IndexedDB, Outbox, PWA, UI)** | Vitest 5.1.2 + Testing Library + fake-indexeddb + v8 coverage | 68 | 302 | **302** | 0 | 0 |
| **Backend (Unit, Contratos, API, Concurrencia y MariaDB real)** | xUnit + `WebApplicationFactory<Program>` + Kestrel HTTP + MariaDB 13 efímera + Coverlet 10.0.1 | 15 | 178 | **178** | 0 | 0 |
| **Total del Sistema** | **Full-Stack Reproducible** | **88** | **487** | **487** | **0** | **0** |

Verificaciones complementarias de calidad de código:
- **TypeScript (`npm --prefix FrontEnd run typecheck` / `tsc -b`):** 0 errores.
- **Compilación PWA (`npm --prefix FrontEnd run build`):** 0 errores, `dist/sw.js` generado con 84 recursos precacheados.
- **ESLint sobre todos los archivos nuevos y modificados:** 0 errores, 0 advertencias.
- **Compilación Backend (`dotnet build BackEnd.Tests/BackEnd.Tests.csproj`):** 0 advertencias, 0 errores.

---

## 2. Arquitectura de Entornos Aislados de Prueba

Ninguna prueba toca bases de datos de producción ni credenciales persistentes. Cada ejecución aprovisiona infraestructura efímera e independiente:

1. **Base de datos relacional real efímera (`MariaDB 13.0.2`):**
   - `FrontEnd/e2e/support/global-setup.mjs` inicializa un directorio temporal `/tmp/farmbovi-e2e-*` con `mariadb-install-db` y levanta `mariadbd` en `127.0.0.1:3319` con usuario dedicado `farmbovi_e2e`.
   - Para pruebas de integración `.NET` contra MariaDB real (`MySqlIntegrationTests` y `MariaDbDatabaseIntegrityIntegrationTests`), se levanta una instancia efímera en `127.0.0.1:3321` con `FARMBOVI_REQUIRE_REAL_DB=true`.
   - Al concluir (`global-teardown.mjs` / `trap EXIT`), todos los procesos y archivos temporales se eliminan por completo.
2. **Backend ASP.NET Core .NET 10 real:**
   - Se ejecuta `FarmBovi.Api.dll` real en `http://127.0.0.1:5189` aplicando automáticamente las 12 migraciones de EF Core sobre la base efímera de MariaDB y validando `GET /health`.
3. **Frontend PWA compilado con Service Worker real:**
   - `FrontEnd/e2e/support/e2e-app-server.mjs` sirve `FrontEnd/dist` en `http://127.0.0.1:4179`, redirige `/api/*` y `/health` por proxy transparente al Backend `.NET 10` real, sirve `/sw.js` y `/manifest.webmanifest` con `Cache-Control: no-cache, no-store, must-revalidate` y expone `/__e2e/sw-version` únicamente para publicar un cambio real de bytes en `/sw.js` durante el escenario L.
4. **Aislamiento por cuenta/rancho en cada prueba:**
   - Cada escenario aprovisiona su propio usuario, dispositivo y rancho únicos vía `POST /api/auth/register`, `POST /api/auth/login` y `POST /api/ranchos` reales (`provisionIsolatedAccount`).

---

## 3. Trazabilidad de los 15 Requisitos

| # | Requisito | Cobertura automatizada verificada |
| :-: | :--- | :--- |
| **1** | Pruebas unitarias frontend | 68 archivos Vitest (`FrontEnd/src/**/*.test.{ts,tsx}`), 302 pruebas aprobadas (validadores, servicios, repositorios, hooks, componentes y páginas). |
| **2** | Pruebas unitarias backend | xUnit en `BackEnd.Tests/` (`SyncPushAndAuditTests`, `SyncConflictAndConcurrencyTests`, `AuthHardeningTests`, `DatabaseIntegrityAuditTests`, etc.). |
| **3** | Pruebas de integración API | `BackEnd.Tests/FullSystemE2EIntegrationTests.cs` (`WebApplicationFactory<Program>`), `BackEnd.Tests/ApiContractUnificationTests.cs` y `SyncPushAndAuditTests.HttpPipelineE2E_ValidaJwtPushIdempotenciaYAuditoria` (Kestrel HTTP real). |
| **4** | Pruebas de contratos | `BackEnd.Tests/ApiContractUnificationTests.cs`, `BackEnd.Tests/FullSystemE2EIntegrationTests.cs` (OpenAPI, DTOs completos, `ProblemDetails`, `GET /api/sync/cambios?idRancho=...`, flujos separados `treatments`/`ranches`). |
| **5** | Pruebas de IndexedDB | Dexie 4 real en Chromium (specs `01`–`05` con `readUserIndexedDb`) + `FrontEnd/src/lib/database/*.test.ts` (migraciones, unicidad, integridad referencial, transacciones). |
| **6** | Pruebas de Outbox | `FrontEnd/src/lib/database/outbox-integrity.test.ts`, `FrontEnd/src/services/sync/sync-retry-classification.e2e.test.ts`, `FrontEnd/src/services/sync/reconciliation.e2e.test.ts` y specs Playwright `01`, `03`, `05`. |
| **7** | Pruebas de Push/Pull | `FrontEnd/src/services/sync/push-pull.e2e.test.ts`, `FrontEnd/src/services/livestock-module-integration.e2e.test.ts`, `BackEnd.Tests/FullSystemE2EIntegrationTests.cs` y Playwright `01`, `02`, `05`. |
| **8** | Pruebas de idempotencia | `BackEnd.Tests/FullSystemE2EIntegrationTests.cs` (`duplicadoIgnorado: true` y `GET /api/sync/operaciones/{id}`), `BackEnd.Tests/SyncPushAndAuditTests.cs` y Playwright `03` (Escenario F). |
| **9** | Pruebas de conflictos | `BackEnd.Tests/FullSystemE2EIntegrationTests.cs` (`VERSION_MISMATCH`, `DELETED_ON_SERVER`), `BackEnd.Tests/SyncConflictAndConcurrencyTests.cs`, `FrontEnd/src/services/sync/conflict-resolver.test.ts` y Playwright `02` (resolución real HTTP 409 en UI con rebase v1→v2→v3). |
| **10** | Pruebas de autenticación | `BackEnd.Tests/FullSystemE2EIntegrationTests.cs` (login con `idDispositivo`, refresh rotation, rechazo `401 AUTH_DEVICE_MISMATCH`, logout), `BackEnd.Tests/AuthHardeningTests.cs`, `FrontEnd/src/components/auth/*.test.tsx` y Playwright `04`. |
| **11** | Pruebas de aislamiento por rancho | `BackEnd.Tests/FullSystemE2EIntegrationTests.cs` (HTTP 403 entre ranchos), `FrontEnd/src/services/sync/offline-resilience.e2e.test.ts` y Playwright `04` (IndexedDB aislada por usuario + HTTP 403 real en Pull cruzado). |
| **12** | Pruebas responsive | Playwright `02` en Desktop (`1440×900`) y Móvil (`390×844`): sin overflow horizontal, apertura de Sidebar móvil, visibilidad de rancho activo y Dashboard sincronizado en ambos viewports. |
| **13** | Pruebas PWA | `FrontEnd/src/pwa/pwa-production-readiness.test.ts` y Playwright `05` (`manifest.webmanifest` real, registro y activación de `/sw.js`, actualización real de bytes + `SKIP_WAITING` + `controllerchange`, y recarga completa 100% offline desde caché del App Shell). |
| **14** | Pruebas de recuperación | `FrontEnd/src/services/sync/sync-lifecycle-recovery.e2e.test.ts` y Playwright `03` & `05` (corte de red antes de commit, pérdida de respuesta post-commit, cierre abrupto de pestaña durante Push activo, trabajo prolongado +6h sin conexión). |
| **15** | Pruebas multidispositivo | `BackEnd.Tests/FullSystemE2EIntegrationTests.cs` (2 sesiones independientes con distintos `idDispositivo`) y Playwright `02` (dos `BrowserContext` independientes: Desktop Web y Móvil contra la misma API `.NET 10` y MariaDB 13). |

---

## 4. Trazabilidad de los 15 Escenarios Obligatorios (`A`–`O`)

Todos los escenarios fueron ejecutados y verificados en navegador Chromium real contra el Backend `.NET 10` y `MariaDB 13` reales:

| Escenario | Descripción | Spec Playwright | Verificación real comprobada | Estado |
| :---: | :--- | :--- | :--- | :---: |
| **A** | Crear un animal offline y sincronizarlo | `FrontEnd/e2e/01-offline-animal-crud-sync.spec.ts` | Alta offline en `/cattle/new` -> registro `pending` en IndexedDB/Outbox -> reconexión -> sincronización automática -> confirmado `versionRegistro: 1` en MariaDB. | PASS |
| **B** | Actualizar un animal offline y sincronizarlo | `FrontEnd/e2e/01-offline-animal-crud-sync.spec.ts` | Edición offline en `/cattle/:id/edit` -> Outbox `UPDATE` -> reconexión -> `versionRegistro: 2` y campos actualizados confirmados en MariaDB. | PASS |
| **C** | Eliminar un animal offline y sincronizarlo | `FrontEnd/e2e/01-offline-animal-crud-sync.spec.ts` | Baja lógica offline desde ficha del bovino -> Outbox `DELETE` -> reconexión -> `eliminadoEn != null` y ausente en listado activo del servidor. | PASS |
| **D** | Crear operaciones en dos dispositivos | `FrontEnd/e2e/02-multidevice-conflicts-responsive.spec.ts` | Desktop (`1440×900`) y Móvil (`390×844`) crean animales distintos offline simultáneamente -> Push + Pull convergen en ambos dispositivos y MariaDB. | PASS |
| **E** | Perder Internet durante un Push | `FrontEnd/e2e/03-network-failure-and-crash-recovery.spec.ts` | Corte `internetdisconnected` en el primer `POST /api/sync/operaciones` antes de llegar al servidor -> conserva animal/Outbox -> reconcilia `404 not_found` y reenvía con mismo `idOperacion` -> 1 único registro en MariaDB. | PASS |
| **F** | Perder respuesta después de guardar en servidor | `FrontEnd/e2e/03-network-failure-and-crash-recovery.spec.ts` | El Backend real responde `201 Created` y guarda en MariaDB, luego se corta la entrega de la respuesta -> cliente marca `unknown_result` -> al reconectar consulta `GET /api/sync/operaciones/{id}` (`aplicada: true`) -> pasa a `synced` sin duplicar en MariaDB ni IndexedDB. | PASS |
| **G** | Recuperar conexión | `FrontEnd/e2e/01-offline-animal-crud-sync.spec.ts` | Transiciones `context.setOffline(true)` -> `false` + eventos `offline`/`online` disparan recuperación automática de `SyncScheduler` sin intervención manual. | PASS |
| **H** | Resolver conflictos | `FrontEnd/e2e/02-multidevice-conflicts-responsive.spec.ts` | Desktop y Móvil editan el mismo animal offline desde v1 -> Desktop sube v2 -> Móvil recibe HTTP `409 VERSION_MISMATCH` real -> persiste en `syncConflicts` (`estadoResolucion: 'pendiente'`) -> usuario resuelve en `/settings?tab=sincronizacion` con *"Conservar cambio local (rebasar a v2)"* -> converge a `versionRegistro: 3` en MariaDB. | PASS |
| **I** | Cambiar de usuario | `FrontEnd/e2e/04-user-switch-and-ranch-isolation.spec.ts` | Usuario A crea animal y cierra sesión -> Usuario B entra en el mismo navegador -> IndexedDB aislada (0 registros de A visibles), API devuelve HTTP `403` ante Pull cruzado al rancho de A -> al volver a Usuario A sus datos siguen íntegros sin mezcla de B. | PASS |
| **J** | Cerrar la app abruptamente durante sincronización | `FrontEnd/e2e/03-network-failure-and-crash-recovery.spec.ts` | `page1.close()` exactamente mientras `POST /api/sync/operaciones` está en vuelo (`processing`). | PASS |
| **K** | Reabrir la app y recuperar | `FrontEnd/e2e/03-network-failure-and-crash-recovery.spec.ts` | Nueva pestaña (`page2`) detecta operación interrumpida, recupera la cola Outbox, sincroniza contra MariaDB y confirma 1 registro único sin pérdida. | PASS |
| **L** | Actualizar Service Worker | `FrontEnd/e2e/05-pwa-sw-update-and-multi-hour-offline.spec.ts` | Valida `manifest.webmanifest`, activa SW real v1, guarda animal offline, publica nueva versión real de bytes de `/sw.js`, detecta `update_available`, pulsa *"Actualizar"* (`SKIP_WAITING` + `controllerchange` + recarga real) -> nuevo SW activo sin `waiting`, IndexedDB intacta y animal confirmado en MariaDB. | PASS |
| **M** | Trabajar varias horas sin Internet | `FrontEnd/e2e/05-pwa-sw-update-and-multi-hour-offline.spec.ts` | Acumula múltiples operaciones relacionales offline (Lote + 2 Bovinos vinculados al nuevo Lote) con antigüedad de 6 horas en Outbox y ejecuta `page.reload()` estando 100% offline servido desde el App Shell del SW. | PASS |
| **N** | Recuperar todas las operaciones al reconectar | `FrontEnd/e2e/05-pwa-sw-update-and-multi-hour-offline.spec.ts` | Al reconectar tras el periodo offline de 6h + recarga offline, el motor Push sincroniza en orden topológico (Lote -> Bovinos) y confirma todos los registros en MariaDB con 0 pendientes. | PASS |
| **O** | Consultar los mismos datos desde Web y Móvil | `FrontEnd/e2e/02-multidevice-conflicts-responsive.spec.ts` | Tras converger, Desktop (`1440×900`) y Móvil (`390×844`) consultan exactamente los mismos animales y el mismo Dashboard (`Hembras: 1 | Machos: 1`) sin desbordamiento horizontal móvil. | PASS |

---

## 5. Defectos Reales Detectados y Corregidos por la Suite

Durante la ejecución de las pruebas reales sin mocks se descubrieron y corrigieron **3 defectos reales de producción**:

1. **Mutación de `idDispositivo` en mitad de sesión (`401 AUTH_DEVICE_MISMATCH` en refresh):**
   - **Archivo:** `FrontEnd/src/services/sync/sync-http.client.ts` (`getOrCreateDeviceId()`).
   - **Causa:** Priorizaba `OfflineUnlockService.getNativeDeviceId()` sobre `localStorage['farmbovi_device_id']`, provocando que el `idDispositivo` cambiara después del primer login e invalidara `POST /api/auth/refresh`.
   - **Corrección:** Se prioriza el identificador persistido en `localStorage['farmbovi_device_id']` manteniendo consistencia exacta en login, refresh y sync.
2. **`SKIP_WAITING` sin `event.waitUntil(...)` en el Service Worker:**
   - **Archivo:** `FrontEnd/src/pwa/sw.ts`.
   - **Causa:** `void sw.skipWaiting()` no extendía el ciclo de vida del `ExtendableMessageEvent` del worker en espera.
   - **Corrección:** Se envolvió en `event.waitUntil(sw.skipWaiting())`.
3. **Recarga omitida tras actualización del Service Worker en la primera sesión SPA:**
   - **Archivo:** `FrontEnd/src/pwa/registerSW.ts`.
   - **Causa:** `const hadInitialController = Boolean(navigator.serviceWorker.controller)` quedaba fijo en `false` durante toda la primera sesión SPA; cuando el usuario actualizaba más tarde el SW sin haber recargado antes, el evento `controllerchange` ignoraba la recarga.
   - **Corrección:** Se cambió a `let hadController` mutable que ignora únicamente la toma de control inicial (`clients.claim()`) y marca `hadController = true` para garantizar recarga limpia ante cualquier actualización posterior.

---

## 6. Reporte Real de Cobertura de Código

### 6.1 Backend ASP.NET Core .NET 10 (`Coverlet 10.0.1`, 178/178 pruebas con MariaDB 13 real)

| Alcance | Líneas cubiertas | % Líneas | Ramas cubiertas | % Ramas |
| :--- | :---: | :---: | :---: | :---: |
| **Total del ensamblado (`FarmBovi.Api`, incl. Migraciones)** | `26,761 / 29,365` | **91.13%** | `3,556 / 5,962` | **59.64%** |
| **Código de aplicación (excl. `Migrations/`)** | `9,528 / 11,997` | **79.42%** | `3,523 / 5,914` | **59.57%** |
| ├─ `Services` (Sync, Auth, Auditoría, Integridad) | `2,937 / 3,639` | **80.71%** | `1,162 / 1,827` | **63.60%** |
| ├─ `Controllers` (API REST + Sync Push/Pull) | `4,408 / 5,777` | **76.30%** | `1,973 / 3,476` | **56.76%** |
| ├─ `Data` (`FarmBoviDbContext` y Fluent API) | `792 / 877` | **90.31%** | `140 / 188` | **74.47%** |
| ├─ `Models` | `475 / 517` | **91.88%** | `121 / 187` | **64.71%** |
| ├─ `DTOs` | `681 / 886` | **76.86%** | `84 / 152` | **55.26%** |
| └─ `Program` / `Root` | `149 / 191` | **78.01%** | `14 / 38` | **36.84%** |

### 6.2 Frontend React 19 + Dexie 4 PWA (`Vitest v8`, 68/68 archivos, 302/302 pruebas)

| Métrica global (`FrontEnd/src`) | Cubierto / Total | Porcentaje |
| :--- | :---: | :---: |
| **Líneas (Lines)** | `12,558 / 16,849` | **74.53%** |
| **Sentencias (Statements)** | `13,262 / 18,176` | **72.96%** |
| **Funciones (Functions)** | `2,416 / 3,482` | **69.38%** |
| **Ramas (Branches)** | `11,385 / 18,530` | **61.44%** |

Desglose de capas críticas del Frontend:
- `src/services/sync` (Push, Pull, Scheduler, Lock, Reconciliación, Conflictos): **77.26% líneas**, **83.69% funciones**, **62.12% ramas**.
- `src/lib/database` (Dexie 4, Migraciones, Repositorios Transaccionales, Outbox): **71.35% líneas**, **74.45% funciones**, **54.62% ramas**.
- `src/services/cattle.service.ts` & `cattle.validation.ts`: **87.50% / 86.69% líneas**, **100% funciones**.
- `src/services/lot.service.ts` & `lot.validation.ts`: **92.31% / 96.55% líneas**, **100% funciones**.
- `src/services/reports.service.ts`: **92.56% líneas**, **96.00% funciones**.
- `src/components/management`: **75.95% líneas**, **68.60% funciones**.
- `src/components/dashboard`: **75.16% líneas**.
- `src/context`: **86.03% líneas**, **92.86% funciones**.

> **Nota:** La cobertura v8 mostrada corresponde exclusivamente a la ejecución de Vitest (`302` pruebas). Los flujos adicionales ejecutados en navegador real por Playwright (`01`–`05`, incluyendo Service Worker `sw.ts`, `registerSW.ts`, `SettingsPage.tsx` y `App.tsx`) ejercitan adicionalmente las capas de ciclo de vida PWA e integración completa.

---

## 7. Comandos de Reproducción

```bash
# 1. Frontend: Verificación de tipos, build PWA y pruebas unitarias/integración con cobertura v8
npm --prefix FrontEnd run typecheck
npm --prefix FrontEnd run build
npm --prefix FrontEnd run test:coverage

# 2. Full-System E2E (levanta automáticamente MariaDB 13 efímera + Backend .NET 10 + PWA dist + Chromium)
npm --prefix FrontEnd run test:e2e

# 3. Backend: Suite completa xUnit + Coverlet (contra MariaDB real si se define FARMBOVI_TEST_CONNECTION)
dotnet test BackEnd.Tests/BackEnd.Tests.csproj --collect:"XPlat Code Coverage"
```
