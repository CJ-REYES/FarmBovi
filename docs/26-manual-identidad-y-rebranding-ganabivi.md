# Manual de Identidad Visual y Rebranding Integral: GanaBivi

A partir de esta versión, la marca oficial del producto es **GanaBivi** (anteriormente *FarmBovi*). Este documento consolida el sistema de identidad visual, paleta cromática definitiva, tipografía, inventario gráfico, compatibilidad técnica conservada y riesgos de actualización.

---

## 1. Concepto visual y sistema de logotipos

El símbolo de **GanaBivi** representa **Tecnología + Ganadería + Inteligencia + Confianza + Gestión profesional**:

- **Cabeza bovina estilizada geométrica bifacetada:** simetría arquitectónica limpia, legible desde `16px` hasta pantallas de alta resolución.
- **Esquinas de enfoque (viewfinder):** 4 brackets geométricos que aluden a captura, identificación y monitoreo inteligente del hato.
- **Marca dorada en la oreja (`#E8B24D`):** detalle distintivo de identificación individual (arete inteligente).
- **Componente React unificado:** [`FrontEnd/src/components/brand/GanaBiviLogo.tsx`](../FrontEnd/src/components/brand/GanaBiviLogo.tsx) con variantes `horizontal`, `vertical`, `symbol`, `compact` y tonos `color`, `white`, `dark`, `mono`.

### Las 10 variantes generadas (`FrontEnd/public/brand/` y `FrontEnd/public/`)

| # | Variante | Archivo | Uso recomendado |
| :-: | :--- | :--- | :--- |
| 1 | Logotipo principal horizontal | `public/brand/ganabivi-logo-horizontal.svg` | Header, Landing, Login, documentación |
| 2 | Logotipo vertical | `public/brand/ganabivi-logo-vertical.svg` | Pantallas de carga, arranque y presentaciones |
| 3 | Símbolo independiente | `public/brand/ganabivi-symbol.svg` | App icons, tarjetas de seguridad y desbloqueo |
| 4 | Versión monocromática | `public/brand/ganabivi-logo-mono.svg` | Impresiones, sellos y reportes monocromos |
| 5 | Versión blanca (fondos oscuros) | `public/brand/ganabivi-logo-white.svg` | Splash screen, headers oscuros, banners |
| 6 | Versión oscura (fondos claros) | `public/brand/ganabivi-logo-dark.svg` | Fondos claros minimalistas y documentos PDF |
| 7 | Versión simplificada / compacta | `public/brand/ganabivi-symbol-compact.svg` | Topbar móvil, badges `16px–32px`, botones |
| 8 | Icono de aplicación | `public/brand/ganabivi-app-icon.svg` + `ganabivi-app-icon-512.png` | Instaladores escritorio/móvil y tiendas |
| 9 | Favicon vectorial | `public/favicon.svg` | Pestañas de navegador y marcadores |
| 10 | Avatar corporativo | `public/brand/ganabivi-avatar.svg` + `ganabivi-avatar-512.png` | Perfiles institucionales, GitHub y soporte |

---

## 2. Paleta cromática definitiva (HEX) y tipografía

Definida en [`FrontEnd/src/index.css`](../FrontEnd/src/index.css) con consistencia entre fondos claros y oscuros:

| Token | Color HEX | Rol |
| :--- | :---: | :--- |
| `--color-brand-primary` | `#1F6B4E` | Primario Agritech (botones, énfasis principal, focus) |
| `--color-brand-forest` | `#143A2E` | Verde bosque oscuro (splash, fondos oscuros, headers) |
| `--color-brand-dark` | `#0E4D36` | Hover primario y acentos profundos |
| `--color-brand-petroleum` / `--color-brand-slate` | `#163B4D` | Secundario azul petróleo (texto principal, tarjetas oscuras) |
| `--color-brand-petroleum-deep` | `#0F2A38` | Azul petróleo profundo (degradados oscuros, contraste alto) |
| `--color-brand-gold` / `--color-brand-yellow` | `#E8B24D` | Acento dorado (marca en oreja, badges, progreso, alertas de foco) |
| `--color-surface-app` | `#F4F8FA` | Superficie base clara |
| `--color-surface-secondary` | `#E8F1F5` | Superficie secundaria clara |
| `--color-surface-white` | `#FFFFFF` | Tarjetas y formularios |
| `--color-surface-dark` | `#0F1F29` | Superficie base oscura |
| `--color-border-light` / `--color-border-dark` | `#DCE5EB` / `#B8C7CE` | Bordes y separadores |
| Estados (`success` / `warning` / `error` / `info`) | `#16A34A` / `#D97706` / `#DC2626` / `#0284C7` | Feedback semántico accesible |

### Tipografías oficiales (auto-alojadas vía `@fontsource`, 100% offline)
- **Display, títulos, wordmark y KPIs:** `Barlow Condensed` (pesos 400, 600, 700).
- **Interfaz, formularios, tablas y lectura:** `Source Sans 3` (pesos 400, 500, 600, 700).

---

## 3. Referencias antiguas conservadas por compatibilidad (y justificación)

| Identificador técnico conservado | Ubicación | Justificación de compatibilidad |
| :--- | :--- | :--- |
| `FarmBoviLocalDB` / `FarmBoviLocalDB_<userId>` | `FrontEnd/src/lib/database/db.ts` | Preserva el 100% de animales, pesajes y cola `Outbox` pendiente en IndexedDB de productores ya registrados. |
| Claves `farmbovi_*` en `sessionStorage` / `localStorage` | `auth-storage.ts`, `auth.service.ts` | Evita cerrar sesiones activas o perder preferencias de rancho activo durante la actualización. |
| Namespaces `FarmBovi.Api`, `FarmBovi.sln`, `FarmDbContext` y tablas SQL | `BackEnd/`, `BackEnd.Tests/` | Cumple la política de no renombrar entidades, DTOs, tablas ni contratos API únicamente por rebranding; `Program.cs` acepta `ConnectionStrings:GanaBivi` con fallback a `ConnectionStrings:FarmBovi`. |

---

## 4. Riesgos de actualización para usuarios existentes y mitigación

1. **Instalaciones PWA previas:** al recibir el nuevo `sw.js` y `manifest.webmanifest`, el navegador actualiza el nombre visible a **GanaBivi** e iconos automáticamente sin borrar IndexedDB ni `Outbox`. En iOS Safari el icono en pantalla de inicio puede requerir re-anclar el acceso directo si el SO cachea el icono antiguo.
2. **Transición futura de JWT Issuer:** si en el futuro se migra `Jwt:Issuer` de `FarmBovi.Api` a `GanaBivi.Api`, debe activarse validación dual (`ValidIssuers = ["FarmBovi.Api", "GanaBivi.Api"]`) durante al menos una ventana completa de expiración de sesiones antes de retirar el emisor legado.
