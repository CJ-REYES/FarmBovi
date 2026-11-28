# 28. Implementación PWA-First, Instalación Multiplataforma y Despliegue HTTPS de GanaBivi

> GanaBivi se distribuye como una **única Progressive Web App (PWA)** instalable directamente desde el navegador, sin Tauri 2 ni instaladores nativos duplicados.

---

## 1. Auditoría Inicial (Problemas Detectados Antes de Implementar)

1. **Acoplamiento previo a Tauri 2:** `OfflineUnlockService`, `OfflineUnlockPage`, `OfflineUnlockSetupCard`, `RouteGuards`, `App.tsx`, `vite.config.ts` y `package.json` dependían de `@tauri-apps/*`, bloqueando el acceso offline en navegadores web y orientando `/download` a instaladores nativos.
2. **Pérdida temprana de `beforeinstallprompt`:** El listener solo se registraba dentro de `shared/PwaStatus.tsx` (montado tras iniciar sesión en `AppShell`), perdiendo el evento si el navegador lo emitía en `/` o `/login`.
3. **Ausencia de botón de instalación en vistas clave:** No existía un componente consistente en Dashboard, Configuración, Menú principal y página dedicada de instalación con guía visual para iOS Safari y navegadores no compatibles.
4. **MIME type `.webmanifest` sin declarar explícitamente en `BackEnd/Program.cs`:** Al hospedar el build en ASP.NET Core, `.webmanifest` requería mapeo explícito a `application/manifest+json` para evitar fallos de instalabilidad en Chromium.
5. **Dependencia externa de Google Fonts en `index.html`:** Pese a tener `@fontsource/barlow-condensed` y `@fontsource/source-sans-3` instalados, se solicitaban fuentes remotas que fallaban al abrir por primera vez sin red.
6. **Inconsistencias menores de PWA:** Faltaba `display_override` y `pwa-maskable-192.png` en `manifest.webmanifest`; `permissions-manager.service.ts` referenciaba `/icons/icon-192x192.png` inexistente; `shared/PwaStatus.tsx` mostraba `FB` en lugar del símbolo de GanaBivi; existía un archivo huérfano duplicado `src/components/PwaStatus.tsx`.

---

## 2. Arquitectura PWA Final

- **Manifiesto oficial:** [FrontEnd/public/manifest.webmanifest](../FrontEnd/public/manifest.webmanifest) con `id`, `name: "GanaBivi"`, `short_name: "GanaBivi"`, `start_url: "/"`, `scope: "/"`, `display: "standalone"`, `display_override`, `theme_color: "#143A2E"`, `background_color: "#143A2E"`, `shortcuts` e iconos `192x192` (`any` + `maskable`), `512x512` (`any` + `maskable`), más `apple-touch-icon.png` (180x180) y `favicon.svg`.
- **Service Worker (`ganabivi-sw-4.0.0`):** [FrontEnd/src/pwa/sw.ts](../FrontEnd/src/pwa/sw.ts)
  - Precache de App Shell, tipografías `@fontsource` (`.woff2`), iconos y SVG de marca.
  - `NavigationRoute` con fallback a `/index.html` para todas las rutas de React Router.
  - Política estricta `NetworkOnly` para `/api/*`, `/auth/*`, `/health`, peticiones no-GET y cabeceras `Authorization` (nunca cachea respuestas 401/403 ni datos privados).
  - `CacheableResponsePlugin({ statuses: [200] })` en cachés de fuentes y activos estáticos.
  - Limpieza automática de cachés obsoletos (`farmbovi-*`) en `activate` sin tocar IndexedDB ni la cola Outbox.
- **Actualizaciones seguras:** [FrontEnd/src/pwa/update-manager.ts](../FrontEnd/src/pwa/update-manager.ts) detecta `updatefound`/`waiting`, avisa al usuario sin recargar abruptamente, comprueba si hay campos editados en pantalla antes de enviar `SKIP_WAITING` y preserva intactas las tablas de Dexie/IndexedDB y Outbox.
- **Experiencia de instalación en 4 ubicaciones:**
  - **Dashboard:** [DashboardPage.tsx](../FrontEnd/src/components/dashboard/DashboardPage.tsx) (`<PwaInstallCard variant="banner" hideWhenInstalled />`).
  - **Configuración:** [SettingsPage.tsx](../FrontEnd/src/components/management/SettingsPage.tsx) (pestañas *Instalación y App (PWA)* y *Acceso Offline (Passkey / PIN)*).
  - **Menú principal:** [Sidebar.tsx](../FrontEnd/src/components/layout/Sidebar.tsx) y [LandingPage.tsx](../FrontEnd/src/components/public/LandingPage.tsx).
  - **Página dedicada:** [InstallPage.tsx](../FrontEnd/src/components/public/InstallPage.tsx) (`/install`, con alias `/instalar`, `/download`, `/descargar`, `/descargas`).

---

## 3. Despliegue HTTPS en Producción y Desarrollo Local con Teléfonos Físicos

> **Regla crítica:** Ninguna prueba de instalación PWA, Service Worker o WebAuthn es válida sobre una IP local HTTP no segura (ej. `http://192.168.1.25:4173`). Los navegadores requieren **HTTPS** (o `http://localhost` en el mismo equipo).

### Producción
- **Nginx reverse proxy + TLS:** ver plantilla lista en [deploy/nginx-ganabivi-pwa.conf](../deploy/nginx-ganabivi-pwa.conf):
  - Redirección `301` de HTTP (80) a HTTPS (443) con TLS 1.2/1.3 y `Strict-Transport-Security`.
  - MIME types explícitos (`application/manifest+json` para `.webmanifest`, `font/woff2` para `.woff2`).
  - `Cache-Control: no-cache, no-store, must-revalidate` y `Service-Worker-Allowed: /` en `/sw.js`.
  - `Cache-Control: public, max-age=31536000, immutable` en `/assets/*`.
  - Fallback SPA `try_files $uri $uri/ /index.html` y proxy `/api/` con `Cache-Control: no-store`.
- **ASP.NET Core (`BackEnd/Program.cs`):** ya incluye `FileExtensionContentTypeProvider` para `.webmanifest`/`.svg`/`.woff2`, cabeceras de seguridad (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`) y `MapFallbackToFile("index.html")`.

### Desarrollo local HTTPS para probar desde Android / iPhone físicos
1. Instala `mkcert` en tu equipo de desarrollo y genera una CA local confiable:
   ```bash
   mkcert -install
   mkcert -key-file ./certs/dev-key.pem -cert-file ./certs/dev-cert.pem localhost 127.0.0.1 <TU_IP_LAN>
   ```
2. Instala el certificado raíz de `mkcert` (`mkcert -CAROOT`) en el teléfono Android/iOS para que el navegador confíe en la conexión TLS.
3. Compila y sirve la PWA real con HTTPS usando el soporte integrado en `FrontEnd/vite.config.ts`:
   ```bash
   cd FrontEnd
   npm run build
   VITE_DEV_HOST=0.0.0.0 VITE_HTTPS_KEY=../certs/dev-key.pem VITE_HTTPS_CERT=../certs/dev-cert.pem npm run preview
   ```
4. Abre `https://<TU_IP_LAN>:4173` en el teléfono y verifica la instalación PWA, el Service Worker y Passkeys/WebAuthn.

---

## 4. Matriz de Compatibilidad Multiplataforma

| Plataforma | Navegador | Instalación PWA | Offline (SW + IndexedDB) | Desbloqueo Offline Local | Estado de validación |
|---|---|---|---|---|---|
| **Windows 10/11** | Chrome / Edge | Prompt nativo (`beforeinstallprompt`) | Completo | Passkey (Windows Hello) + PIN PBKDF2 | Código/pruebas unitarias verificados; prueba manual en host Windows pendiente |
| **Linux** | Chrome / Edge / Brave | Prompt nativo (`beforeinstallprompt`) | Completo | Passkey (llave/gestor) + PIN PBKDF2 | Build, SW y pruebas automatizadas verificados en Linux x86_64 |
| **Linux / Windows / macOS** | Firefox | Uso web completo (sin `beforeinstallprompt` en escritorio); guía manual en UI | Completo | Passkey (FIDO2) + PIN PBKDF2 | Detectado y cubierto en UI y tests |
| **macOS** | Safari 17+ / Chrome | `Archivo → Añadir al Dock` (Safari) / Prompt nativo (Chrome) | Completo | Touch ID (Passkey) + PIN PBKDF2 | Guía específica implementada; prueba manual en macOS pendiente |
| **Android** | Chrome / Edge / Samsung Internet | Prompt nativo (`beforeinstallprompt`) o menú `Instalar aplicación` | Completo | Biometría (Passkey) + PIN PBKDF2 | Pendiente prueba manual en dispositivo físico Android vía HTTPS |
| **iOS / iPadOS** | Safari | Guía visual paso a paso (`Compartir → Añadir a pantalla de inicio`) | Completo (sujeto a cuota WebKit) | Face ID / Touch ID (Passkey) + PIN PBKDF2 | Guía visual verificada en tests; pendiente prueba manual en iPhone/iPad físico vía HTTPS |
