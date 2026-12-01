# 13. Preparación de Producción PWA y Matriz de Compatibilidad Multiplataforma

FarmBovi / GanaBivi es una **Progressive Web App (PWA) pura**, sin dependencias de Tauri, Electron ni wrappers nativos, construida con Vite + `vite-plugin-pwa` (`strategies: 'injectManifest'`) y Workbox.

---

## 1. Manifiesto, Iconos y Splash Screens

- **Manifiesto** (`FrontEnd/public/manifest.webmanifest`):
  - `id: "/"`, `start_url: "/"`, `scope: "/"`, `display: "standalone"`, `display_override: ["window-controls-overlay", "standalone", "minimal-ui"]`, `orientation: "any"`.
  - `theme_color: "#143A2E"` y `background_color: "#143A2E"` alineados con el splash inicial de `FrontEnd/index.html` (`.pwa-boot-splash`), eliminando destellos blancos en el arranque en frío.
  - `prefer_related_applications: false` para no suprimir la instalación PWA en Android/Chrome/Edge.
- **Iconos verificados**:
  - `/icons/pwa-192.png` (`192x192`, `purpose: "any"`)
  - `/icons/pwa-maskable-192.png` (`192x192`, `purpose: "maskable"`)
  - `/icons/pwa-512.png` (`512x512`, `purpose: "any"`)
  - `/icons/pwa-maskable-512.png` (`512x512`, `purpose: "maskable"`)
  - `/favicon.svg` (`sizes: "any"`, SVG vectorial para escritorios HiDPI)
  - `/apple-touch-icon.png` (`180x180`, iOS / iPadOS)

---

## 2. Políticas de Caché y Arranque Offline (`src/pwa/sw.ts` y `src/pwa/cache-policy.ts`)

| Tipo de recurso | Estrategia Workbox | Política de seguridad / expiración |
| :--- | :--- | :--- |
| App Shell (`index.html`, JS, CSS, iconos, fuentes locales, manifiesto) | Precache (`injectManifest`) | Versionado por hash; `cleanupOutdatedCaches()` elimina versiones previas sin tocar IndexedDB. |
| Navegación SPA (`/dashboard`, `/cattle`, `/unlock`, etc.) | `NavigationRoute` -> `/index.html` | Fallback HTML offline de respaldo si el precache falla; excluye `/api/*`, `/auth/*`, `/uploads/*`, `/private/*`, `/health`, `/sw.js`, `/manifest.webmanifest`. |
| API (`/api/*`), Auth (`/auth/*`), `/uploads/*`, `/private/*`, `/health`, mutaciones (`POST/PUT/DELETE/PATCH`), `Authorization` o query `?token=` | **`NetworkOnly`** | **Nunca** se cachean respuestas privadas ni códigos `401`/`403` en Cache Storage. |
| Fuentes públicas (`GET`, `destination === 'font'`) | `CacheFirst` | Solo HTTP `200`, máx. 24 entradas, 180 días. |
| Imágenes y CSS públicos del mismo origen | `StaleWhileRevalidate` | Solo HTTP `200`, máx. 80 entradas, 30 días. |

---

## 3. Ciclo de Actualización Seguro sin Pérdida de Datos

Archivos: `FrontEnd/src/pwa/registerSW.ts` y `FrontEnd/src/pwa/update-manager.ts`.

1. **Detección continua (evita versiones obsoletas indefinidas)**:
   - Registro con `updateViaCache: 'none'` (ignora caché HTTP para `/sw.js`).
   - Comprobación automática al volver a primer plano (`visibilitychange`), al recuperar red (`online`) y periódicamente cada 60 minutos mientras está visible y online.
2. **Sin recarga disruptiva en la primera instalación**:
   - `registerSW.ts` verifica `hadInitialController = Boolean(navigator.serviceWorker.controller)` antes de registrar; la reclamación inicial (`clients.claim()`) en la primera visita nunca recarga inesperadamente la pantalla.
3. **Protección de operaciones locales y formularios**:
   - Al aplicar una actualización (`PwaUpdateManager.applyPendingUpdate`), si `SyncScheduler.getSnapshot().isSyncing === true`, se difiere `SKIP_WAITING` (`pendingApplyAfterSync: true`) hasta que concluye el ciclo activo.
   - Del mismo modo, `controllerchange` espera a que `isSyncing === false` antes de recargar la ventana.
   - IndexedDB (`FarmBoviLocalDB*`, `GanaBiviSecurityVault`) jamás se modifica ni limpia durante actualizaciones del Service Worker.

---

## 4. Compatibilidad y Limitaciones por Plataforma

| Plataforma / Navegador | Instalación PWA | Apertura Offline | Background Sync (app cerrada) | Limitaciones y comportamiento alternativo |
| :--- | :--- | :--- | :--- | :--- |
| **Android (Chrome / Edge / Samsung Internet)** | Automática vía `beforeinstallprompt` + icono maskable y splash nativo | Completa tras 1.ª carga HTTPS | Parcial (solo si hay ventana abierta con sesión; con app cerrada no existe JWT en SW) | Recuperación garantizada en primer plano (`handleAppStartup`, `online`, `visibilitychange`). |
| **iOS / iPadOS (Safari 16.4+)** | Manual guiada (`Compartir -> Añadir a pantalla de inicio`, detectada por `PwaInstallManager`) | Completa en modo standalone | **No soportado por WebKit** | Safari puede purgar almacenamiento de sitios no instalados tras ~7 días de inactividad; instalar en pantalla de inicio + solicitar `navigator.storage.persist()` mitiga la evicción. Safe-areas manejadas con `viewport-fit=cover` y `env(safe-area-inset-*)`. |
| **Windows / Linux / macOS (Chrome / Edge)** | Prompt nativo en barra de direcciones / `PwaInstallCard` | Completa | Solo con ventana abierta | Soporte de `window-controls-overlay` y accesos directos (`shortcuts`). |
| **Firefox (Desktop / Android)** | Android: menú instalar; Desktop: uso web completo | Completa vía Service Worker + IndexedDB | **No soportado** | No se asume `SyncManager`; `SyncScheduler` garantiza sincronización en primer plano. |
| **Safari macOS (17+)** | Manual (`Archivo -> Agregar al Dock`) | Completa | **No soportado** | Misma recuperación garantizada en primer plano. |
