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
- **Service Worker (`ganabivi-sw-4.2.0`):** [FrontEnd/src/pwa/sw.ts](../FrontEnd/src/pwa/sw.ts)
  - Precache de App Shell, tipografías `@fontsource` (`.woff2`), iconos y SVG de marca.
  - `NavigationRoute` sirve la copia de `/index.html` para abrir rutas de React Router offline. Sanidad usa `/sanidad` y la sonda de ASP.NET Core usa `/health`.
  - Las solicitudes privadas con GET tienen prioridad sobre el precache y se envían por `NetworkOnly`. Las mutaciones pasan directamente a la red. Las cachés dinámicas aceptan fuentes, imágenes y hojas de estilo de rutas públicas del build del mismo origen.
  - `CacheableResponsePlugin({ statuses: [200] })` en cachés de fuentes y activos estáticos.
  - `activate` limpia las cachés obsoletas de GanaBivi (`farmbovi-*` y `ganabivi-*`). El Service Worker no escribe en las tablas de dominio ni en la cola Outbox.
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
- Incluye la [plantilla Nginx](../deploy/nginx-ganabivi-pwa.conf) dentro del contexto `http`, con la tabla `mime.types` de Nginx habilitada. Sirve el directorio `FrontEnd/dist` en `/var/www/ganabivi/dist` y mantiene la API en loopback (`127.0.0.1:5080`). Ambas rutas comparten el mismo origen HTTPS.
- HTTPS aplica CSP, HSTS y las cabeceras de seguridad también a recursos, errores y respuestas del proxy. La CSP permite scripts y estilos del mismo origen y vistas previas de imagen `blob:` o `data:`. El proxy establece las cabeceras de origen con la conexión que recibe directamente, y la API debe confiar únicamente en la dirección del proxy.
- El HTML, el Service Worker y el manifiesto se revalidan, y `/assets/` conserva caché inmutable para archivos versionados. Nginx envía `/api/` con `Cache-Control: no-store`. El acceso a fotografías privadas pasa por los endpoints autorizados de `/api/media/`. Nginx admite solicitudes multipart de hasta 12 MiB en ese endpoint y 5 MiB más 64 KiB en la foto de perfil.
- La plantilla enruta a una instancia de API. Sus cuotas de autenticación, sincronización y medios se aplican en memoria por instancia. Si el despliegue incorpora réplicas, valida una cuota compartida en el perímetro, los proxies de confianza y el comportamiento de `Retry-After` antes de habilitar el balanceo.
- Con el build listo, ejecuta `bash deploy/test-nginx-ganabivi-pwa.sh`. Usa Nginx, OpenSSL, Node.js, curl y ripgrep. La prueba corre `nginx -t`, inicia un proxy HTTPS con un certificado desechable y verifica MIME, redirección, CSP, HSTS, caché, fallback SPA, aislamiento del directorio privado y límites de subida. `NGINX_BIN` y `NGINX_MIME_TYPES` permiten señalar una instalación alternativa.
- **ASP.NET Core (`BackEnd/Program.cs`):** ya incluye `FileExtensionContentTypeProvider` para `.webmanifest`/`.svg`/`.woff2`, cabeceras de seguridad (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`) y `MapFallbackToFile("index.html")`.

### Áreas seguras y teclado

Las cabeceras públicas y privadas y la navegación de escritorio reservan su propio inset superior con `viewport-fit=cover`. El marco de página aplica los insets laterales e inferior. La barra del sistema sigue visible en Safari y en la PWA instalada. Al enfocar un campo táctil, `VisualViewport` ajusta la altura y el desplazamiento del área visible cuando aparece el teclado. Los diálogos se desplazan dentro de esa área para mantener accesibles los campos y las acciones. El zoom sigue habilitado. Las pruebas WebKit y Chromium simulan insets y teclado. Confirma la posición de los controles en Safari de iPhone y en la PWA instalada con el mismo build, en vertical y horizontal. [Metadatos de Safari](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariHTMLRef/Articles/MetaTags.html)

### Cámara y selector

En BoviScale, **Iniciar Cámara** solicita permiso para la captura en vivo en un contexto HTTPS confiable. **Seleccionar Fotografía** abre el selector del navegador. En iOS, el sistema puede ofrecer su propia opción para capturar una foto desde ese selector. Comprueba que cancelar ambas acciones regresa al expediente y que una foto confirmada reaparece tras recargar y sincronizar.

### Ensayo sintético de restauración

Publica la API y compila el frontend. Con Nginx y un motor desechable accesibles en loopback, define `GANABIVI_TEST_DB_PORT` y `GANABIVI_TEST_DB_PASSWORD`. Ejecuta `bash deploy/test-restore-ganabivi.sh artifacts/publish/FarmBovi.Api.dll FrontEnd/dist`. La prueba crea y retira exclusivamente dos esquemas con nombres aleatorios y comprueba HTTPS, sesión, reserva de arete, historial EF, triggers, bytes de la fotografía privada y recuperación del sobre con el material restaurado. Activa `GANABIVI_TEST_BROWSER=1` para probar navegación y Service Worker con Chromium.

Usa el cliente de volcado nativo del mismo motor. Para MySQL en Docker, indica `GANABIVI_TEST_SQL_DUMP=mysqldump` y `GANABIVI_TEST_DUMP_CONTAINER` con el contenedor desechable. El volcado de MariaDB sobre MySQL puede incluir valores de columnas generadas que MySQL rechaza durante la restauración.

Para un ensayo operativo autorizado, detén escrituras o toma una instantánea consistente de la base y los medios. Respalda la configuración de versión y orígenes y conserva el anillo de Data Protection y los secretos necesarios en almacenamiento cifrado con acceso restringido. Verifica sumas de integridad y restaura en un ambiente aislado con cuentas autorizadas. Desde la API restaurada, ejecuta el preflight y consulta el historial, el expediente, una foto privada y un sobre originado antes del respaldo. Registra solo identificadores de prueba, estados y hashes de medios. [Guía de autenticación local](27-autenticacion-offline-pwa-y-webauthn.md)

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
| **Windows, Linux, macOS y Android** | Firefox | Windows admite aplicaciones web en versiones compatibles. En Android usa el menú del navegador. En Linux y macOS usa la versión web. | Depende del almacenamiento local del navegador | Passkey compatible o PIN | Guía de instalación, prueba física pendiente |
| **macOS** | Safari 17+ / Chrome | `Archivo → Añadir al Dock` (Safari) / Prompt nativo (Chrome) | Completo | Touch ID (Passkey) + PIN PBKDF2 | Guía específica implementada; prueba manual en macOS pendiente |
| **Android** | Chrome / Edge / Samsung Internet | Prompt nativo (`beforeinstallprompt`) o menú `Instalar aplicación` | Completo | Biometría (Passkey) + PIN PBKDF2 | Pendiente prueba manual en dispositivo físico Android vía HTTPS |
| **iOS / iPadOS** | Safari y navegadores que ofrecen «Añadir a pantalla de inicio» | Desde Compartir, habilita «Abrir como app web» si aparece | Sujeto a cuota WebKit | Passkey compatible o PIN | Guía verificada en pruebas. Revalidación en iPhone/iPad físico pendiente |
