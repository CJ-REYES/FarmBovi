# Optimización de Rendimiento Móvil en FarmBovi (GanaBivi PWA)

Este documento resume las optimizaciones aplicadas en la rama `perf/mobile-optimization` para teléfonos de gama baja y media, conservando intactas todas las funcionalidades y el comportamiento offline-first, junto con las mediciones **antes y después** reproducibles.

---

## 1. Métricas Medibles: Antes vs Después

### 1.1 Carga inicial, tamaño de bundles y Service Worker Precache

Medido directamente sobre `FrontEnd/dist` generado por `npm run build` (Vite 8.3.4 + `vite-plugin-pwa` `injectManifest`):

| Métrica | Antes (`0adacce`) | Después (`perf/mobile-optimization`) | Variación |
|---|---:|---:|---:|
| **Entry JS (`assets/index-*.js`)** | 2,036.21 KiB raw (531.85 KiB gzip) | **139.91 KiB raw (37.69 KiB gzip)** | **-93.1% raw / -92.9% gzip** |
| **Total JS descargado en carga inicial** (`<script>` + `<link rel="modulepreload">` en `index.html`) | 2,036.21 KiB raw (531.85 KiB gzip) | **862.27 KiB raw (248.46 KiB gzip)** | **-57.7% raw / -53.3% gzip** |
| **Motor de exportación PDF (`reports.pdf` + `jspdf`)** | Incluido en el bundle inicial | **Aislado en `reports.pdf-*.js` (430.54 kB), cargado solo al exportar PDF** | **100% fuera del arranque inicial** |
| **Fuentes web en `dist/`** | 74 archivos (987.26 KiB raw / 986.96 KiB gzip) | **14 archivos (258.05 KiB raw; solo 7 `.woff2` = 125.52 KiB en precache SW)** | **-73.9% dist / -87.3% precache SW** |
| **Service Worker Precache (`dist/sw.js`)** | 126 entradas · **4,513.21 KiB** | **81 entradas · 2,831.45 KiB** | **-1,681.76 KiB (-37.3%)** |
| **Distribución total `dist/`** | 104 archivos · 4,550.29 KiB raw (2,650.24 KiB gzip) | **95 archivos · 3,847.46 KiB raw (1,974.05 KiB gzip)** | **-702.83 KiB raw / -676.19 KiB gzip (-25.5%)** |
| **Chunks JS generados (code splitting)** | 5 archivos (monolito de rutas) | **56 chunks** (18 rutas lazy + `SyncStatusPanel` + `reports.pdf` + vendors) | Carga incremental por ruta |

### 1.2 Consultas IndexedDB, renderizado de listados, memoria y red

Medido mediante la suite reproducible [`FrontEnd/src/perf/mobile-performance.test.tsx`](../FrontEnd/src/perf/mobile-performance.test.tsx) sobre 500 animales, 200 registros multimedia (100 `FotoPerfil` de 30 KB + 100 `BoviScaleVision` de 200 KB = 23,000 KiB), 1,000 registros de alimentación y 100 trabajos BoviScale en Dexie 4 + jsdom:

| Escenario medido | Antes | Después | Mejora |
|---|---:|---:|---:|
| **Hidratación servidor → IndexedDB (500 bovinos)** (`CattleService.getAll`) | 471.79 ms (500 `resolveByIdentifier` N+1) | **49.29 ms** (0 `resolveByIdentifier`; `getIdentifierMap` + `bulkPut`) | **-89.6% tiempo (9.6× más rápido)** |
| **Carga de miniaturas del padrón** (sobre 200 media / 23,000 KiB totales) | 31.85 ms · 200 filas · 23,000 KiB | **2.54 ms · 25 filas · 750 KiB** (solo `FotoPerfil` de página visible) | **-92.0% tiempo · -96.7% volumen media en RAM** |
| **Dashboard alimentación reciente** (sobre 1,000 registros) | 5.37 ms · 1,000 filas leídas y ordenadas | **0.55 ms · 4 filas** vía índice `fecha` (`FeedingRepository.getRecent(4)`) | **-89.8% tiempo · -99.6% filas leídas** |
| **Enriquecimiento de 100 trabajos BoviScale** (`loadEnrichedBoviScaleJobs`) | 48.77 ms · 200 llamadas `db.get()` N+1 | **6.59 ms · 0 `db.get()` (2 `bulkGet()`)** | **-86.5% tiempo (7.4× más rápido)** |
| **Render móvil de 500 animales** (`ResponsiveDataView` móvil) | 474.12 ms · 500 `<article>` · 6,501 nodos DOM | **30.17 ms · 25 `<article>` · 347 nodos DOM** | **-93.6% tiempo · -94.7% nodos DOM** |
| **Render tabla escritorio de 500 animales** (`ResponsiveDataView` desktop) | 205.07 ms · 500 `<tr>` · 2,509 nodos DOM | **7.10 ms · 25 `<tr>` · 156 nodos DOM** | **-96.5% tiempo · -93.8% nodos DOM** |
| **Apertura selector de animales en formularios (500 opciones)** (`AnimalSelectField`) | 259.09 ms · 501 `[role="option"]` | **10.66 ms · 51 `[role="option"]`** + expansión progresiva | **-95.9% tiempo · -89.8% nodos DOM** |
| **Sondas de conectividad concurrentes** (5 invocaciones simultáneas) | 5 peticiones HTTP | **1 petición HTTP** (coalescing en vuelo) | **-80.0% peticiones redundantes** |
| **Alertas no leídas en `Topbar` + `Sidebar`** (`useUnreadAlerts`) | 2 suscripciones, 2 escaneos IDB y 2 timers | **1 tienda compartida, 1 escaneo IDB y 1 timer pausado en segundo plano** | **-50.0% escaneos IDB y timers** |

---

## 2. Decisiones Técnicas y Cambios Aplicados

1. **Code splitting, lazy loading y fuentes Latin WOFF2**:
   - `FrontEnd/src/routes.tsx`: `React.lazy()` + `<Suspense>` en las 18 rutas secundarias y módulos operativos (manteniendo `LandingPage` y `AuthPage` en arranque inmediato para primer pintado veloz).
   - `FrontEnd/src/components/layout/AppShell.tsx`: carga diferida del modal `SyncStatusPanel`.
   - `FrontEnd/src/components/cattle/CattleDetailPage.tsx` y `ReportsPage.tsx`: importación dinámica `await import('../../services/reports.pdf')` únicamente cuando el usuario solicita generar un PDF (el chunk `reports.pdf-*.js` permanece precacheado por el Service Worker para operar 100 % offline).
   - `FrontEnd/src/main.tsx` y `FrontEnd/vite.config.ts`: subconjunto `latin` de `@fontsource/barlow-condensed` y `@fontsource/source-sans-3`, precache SW restringido a `.woff2`, activos de marca realmente usados en UI y exclusión de chunks opcionales jamás invocados (`html2canvas`, `canvg`, `purify`).
   - No se introdujeron Web Workers artificiales porque tras eliminar los bucles N+1 y paginar el DOM todas las operaciones críticas quedaron por debajo de 50 ms sin bloquear el hilo principal.

2. **Eliminación de bucles N+1 y consultas acotadas en IndexedDB**:
   - `BaseTransactionalRepository`: nuevo índice O(1) en memoria `getIdentifierMap()` y reescritura de `upsertFromServer()` con lectura masiva + `bulkPut` protegiendo siempre registros locales `pending`/`conflict`/`error` y Outbox no confirmado.
   - Aplicado a `CattleService`, `LotService`, `MovementService`, `FeedingService` y `HealthService`.
   - `FeedingRepository.getRecent(4)` sobre el índice existente `fecha` para `DashboardPage`.
   - `MediaRepository.getProfilePhotosByCattleIds(ids)` sobre el índice `cattleId` para cargar únicamente `FotoPerfil` de los bovinos visibles en la página actual de `CattleListPage`.
   - `loadEnrichedBoviScaleJobs` con `bulkGet` en lugar de lecturas `get()` por fila.

3. **Paginación, formularios extensos y renderizado fluido**:
   - `ResponsiveDataView`: paginación integrada (25 / 50 / 100 por página, oculta automáticamente si hay <= 25 elementos), columnas memoizadas, `content-visibility: auto` (`.perf-list-card`) en tarjetas móviles y notificación `onVisibleItemsChange`. Beneficia simultáneamente a Bovinos, Alertas, Alimentación, Genealogía, Salud, Lotes, Reproducción y Pesajes.
   - `TraceabilityPage`: búsqueda diferida (`useDeferredValue`) y paginación progresiva del timeline de movimientos (25 en 25).
   - `AnimalSelectField`: búsqueda diferida y ventana progresiva de 50 opciones visibles con expansión manual para formularios con hatos grandes.

4. **Reducción de re-renderizados, memoria, batería y GPU móvil**:
   - `CattleContext`: `useMemo` sobre el valor del proveedor y coalescing de `loadCattle()` concurrente.
   - `useSyncStatus`: acciones estables + `useMemo` + nuevo selector liviano `useIsOnline()` usado en `CattleListPage`, `CattleForm` y `TraceabilityPage`.
   - `DashboardPage`: aislamiento de `useSyncStatus()` en `DashboardSyncBanner` (`React.memo`), cálculo memoizado de población en una sola pasada y `React.memo` en `KpiCard` y `WeightEvolutionChart`.
   - `BlobImage`: carga diferida por viewport (`IntersectionObserver` con `rootMargin: 200px`) para fotos remotas privadas, caché LRU acotada (48 entradas) con deduplicación en vuelo y eliminación de timers `setTimeout(0)` por miniatura.
   - Ahorro de batería: pausa de intervalos en segundo plano (`document.visibilityState === 'hidden'`) en `InactivityLockService`, `useConnectivity`, `useBoviScaleJobs` (que además omite polling sin trabajos activos), `useUnreadAlerts`, `SyncStatusPanel` y `SyncConflictsPanel`.
   - GPU móvil: eliminación de `backdrop-blur` en overlays/barra inferior móvil y desactivación de animaciones decorativas infinitas (`fb-anim-float`, `fb-anim-pulse-ring`) en teléfonos táctiles (`@media (max-width: 767px) and (pointer: coarse)`).

## 3. Ensayo del hato en Chromium y MariaDB

Compila el frontend desde el lockfile y publica el backend en Release. El ensayo inicia la API, MariaDB y el navegador en un entorno desechable, genera bovinos, pesajes y cambios de Sync, y verifica los datos anunciados por la interfaz. Usa un directorio temporal exclusivo y corto para cada ejecución.

```bash
mkdir -p node_modules/.perf
TMPDIR="$PWD/node_modules/.perf" \
E2E_BACKEND_DLL="$PWD/artifacts/publish/FarmBovi.Api.dll" \
node FrontEnd/e2e/support/measure-herd.mjs 100 1000 5000
```

El JSON incluye tiempos de las rutas y operaciones, llamadas instrumentadas de IndexedDB y Web Crypto, y memoria JS del proceso de la página. Los tiempos acumulados de operaciones asíncronas pueden solaparse. Repite con la misma versión de Chromium, los mismos volúmenes y la compilación de cada SHA. Estas mediciones corresponden a un laboratorio local. El rendimiento físico de campo requiere una ejecución separada.
