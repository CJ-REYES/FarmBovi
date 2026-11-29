import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
  type PrecacheEntry
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkOnly, StaleWhileRevalidate } from 'workbox-strategies';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';
import { ExpirationPlugin } from 'workbox-expiration';
import {
  isCacheableFontRequest,
  isCacheablePublicStaticAsset,
  isPrivateOrApiRequest,
  type SwRequestDescriptor
} from './cache-policy';

declare global {
  interface Window {
    __WB_MANIFEST: Array<PrecacheEntry | string>;
  }
}

interface SwExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface SwMessageEvent extends SwExtendableEvent {
  readonly data: unknown;
  readonly ports: ReadonlyArray<MessagePort>;
}

interface SwSyncEvent extends SwExtendableEvent {
  readonly tag: string;
}

interface SwNotificationEvent extends SwExtendableEvent {
  readonly notification: Notification;
}

interface SwWindowClient {
  readonly url: string;
  readonly focused?: boolean;
  readonly visibilityState?: DocumentVisibilityState;
  postMessage(message: unknown): void;
  focus?(): Promise<SwWindowClient>;
}

interface SwClients {
  claim(): Promise<void>;
  matchAll(options?: {
    type?: 'window' | 'worker' | 'sharedworker' | 'all';
    includeUncontrolled?: boolean;
  }): Promise<SwWindowClient[]>;
  openWindow?(url: string): Promise<SwWindowClient | null>;
}

interface CustomServiceWorkerScope {
  readonly location: Location;
  readonly clients: SwClients;
  skipWaiting(): Promise<void>;
  addEventListener(type: 'activate', listener: (event: SwExtendableEvent) => void): void;
  addEventListener(type: 'message', listener: (event: SwMessageEvent) => void): void;
  addEventListener(type: 'sync', listener: (event: SwSyncEvent) => void): void;
  addEventListener(
    type: 'notificationclick',
    listener: (event: SwNotificationEvent) => void
  ): void;
}

const SW_VERSION = 'ganabivi-sw-4.1.0';
const STATIC_ASSETS_CACHE = 'ganabivi-static-assets-v4';
const FONT_ASSETS_CACHE = 'ganabivi-fonts-v4';
const EXPECTED_CACHES = new Set<string>([STATIC_ASSETS_CACHE, FONT_ASSETS_CACHE]);

const sw = self as unknown as CustomServiceWorkerScope;

function toDescriptor(url: URL, request: Request): SwRequestDescriptor {
  return {
    url,
    method: request.method,
    destination: request.destination,
    hasAuthorizationHeader: request.headers.has('authorization')
  };
}

// 1. Precache del App Shell, tipografías locales, iconos y marca inyectados por vite-plugin-pwa
precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

// 2. Fallback de navegación SPA offline para React Router (excluye API, auth, sonda y control PWA).
//    Garantiza que la PWA abra sin conexión tras la primera carga precacheada.
const appShellHandler = createHandlerBoundToURL('/index.html');
const resilientNavigationHandler: ConstructorParameters<typeof NavigationRoute>[0] = async (
  options
) => {
  try {
    return await appShellHandler(options);
  } catch {
    return new Response(
      '<!doctype html><html lang="es-MX"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" /><title>GanaBivi · Sin conexión</title></head><body style="margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;background:#143A2E;color:#fff;font-family:system-ui,sans-serif;padding:24px;text-align:center"><div><h1 style="margin:0 0 8px">GanaBivi sin conexión</h1><p style="margin:0 0 16px;opacity:.85">Tus registros locales siguen seguros en IndexedDB. Recarga cuando tengas señal para actualizar la aplicación.</p><button onclick="location.reload()" style="padding:10px 18px;border:0;border-radius:8px;background:#E8B24D;color:#143A2E;font-weight:700;cursor:pointer">Reintentar</button></div></body></html>',
      {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      }
    );
  }
};

const navigationRoute = new NavigationRoute(resilientNavigationHandler, {
  denylist: [
    /^\/api\//,
    /^\/auth\//,
    /^\/uploads\//,
    /^\/private\//,
    /^\/health$/,
    /^\/sw\.js$/,
    /^\/manifest\.webmanifest$/
  ]
});
registerRoute(navigationRoute);

// 3. Política estricta NetworkOnly para /api/*, /auth/*, /uploads/* y toda solicitud con credenciales/mutación.
//    Nunca se cachean respuestas 401, 403 ni datos privados del backend en Cache Storage.
registerRoute(
  ({ url, request }) => isPrivateOrApiRequest(toDescriptor(url, request)),
  new NetworkOnly()
);

// 4. Caché controlada para fuentes tipográficas públicas (solo respuestas 200 válidas)
registerRoute(
  ({ request, url }) => isCacheableFontRequest(toDescriptor(url, request)),
  new CacheFirst({
    cacheName: FONT_ASSETS_CACHE,
    plugins: [
      new CacheableResponsePlugin({ statuses: [200] }),
      new ExpirationPlugin({
        maxEntries: 24,
        maxAgeSeconds: 60 * 60 * 24 * 180
      })
    ]
  })
);

// 5. Caché controlada únicamente para imágenes y hojas de estilo públicas del mismo origen (solo HTTP 200)
registerRoute(
  ({ request, url }) =>
    isCacheablePublicStaticAsset(toDescriptor(url, request), sw.location.origin),
  new StaleWhileRevalidate({
    cacheName: STATIC_ASSETS_CACHE,
    plugins: [
      new CacheableResponsePlugin({ statuses: [200] }),
      new ExpirationPlugin({
        maxEntries: 80,
        maxAgeSeconds: 60 * 60 * 24 * 30
      })
    ]
  })
);

// 6. Limpieza de cachés obsoletos (incluidos cachés heredados farmbovi-*) sin tocar IndexedDB ni Outbox
sw.addEventListener('activate', (event: SwExtendableEvent) => {
  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys();
      await Promise.all(
        cacheNames
          .filter(
            (cacheName) =>
              !cacheName.startsWith('workbox-precache') &&
              !EXPECTED_CACHES.has(cacheName)
          )
          .map((cacheName) => caches.delete(cacheName))
      );
      await sw.clients.claim();
    })()
  );
});

// 7. Control explícito de actualizaciones seguras (SKIP_WAITING solo cuando la app confirma que no interrumpe trabajo)
sw.addEventListener('message', (event: SwMessageEvent) => {
  const data = event.data as { type?: string } | undefined;
  if (!data?.type) return;

  if (data.type === 'SKIP_WAITING') {
    event.waitUntil(sw.skipWaiting());
    return;
  }

  if (data.type === 'GET_SW_VERSION' && event.ports[0]) {
    event.ports[0].postMessage({
      type: 'SW_VERSION',
      version: SW_VERSION
    });
  }
});

// 8. Delegación progresiva de Background Sync hacia una ventana activa de SyncScheduler.
// LIMITACIÓN DE PLATAFORMA:
// - Background Sync (`SyncManager`) solo está soportado en navegadores Chromium (NO en iOS Safari ni Firefox).
// - Con todas las pestañas cerradas (`windowClients.length === 0`), el Service Worker no posee el JWT en
//   memoria/sessionStorage ni la llave de desbloqueo local, por lo que NO ejecuta mutaciones autenticadas
//   en segundo plano ni promete sincronización garantizada con la app cerrada.
// - Cuando existe al menos una ventana activa, notifica a un único cliente preferido (enfocado/visible)
//   para evitar contención entre pestañas; si la app está cerrada, la recuperación garantizada se ejecuta
//   al reabrirla (`SyncScheduler.handleAppStartup`) o al recuperar conectividad/foco.
sw.addEventListener('sync', (event: SwSyncEvent) => {
  if (event.tag !== 'farmbovi-sync' && event.tag !== 'ganabivi-sync') return;

  event.waitUntil(
    (async () => {
      const windowClients = await sw.clients.matchAll({
        type: 'window',
        includeUncontrolled: false
      });
      if (windowClients.length === 0) {
        return;
      }

      const preferredClient =
        windowClients.find((client) => client.focused) ??
        windowClients.find((client) => client.visibilityState === 'visible') ??
        windowClients[0];

      preferredClient.postMessage({
        type: 'BACKGROUND_SYNC_REQUESTED',
        tag: event.tag,
        requestedAt: new Date().toISOString()
      });
    })()
  );
});

// 9. Apertura o enfoque de la PWA al pulsar una notificación persistente
sw.addEventListener('notificationclick', (event: SwNotificationEvent) => {
  event.notification.close();
  const rawData = event.notification.data as { url?: unknown } | undefined;
  const targetUrl = typeof rawData?.url === 'string' ? rawData.url : '/';

  event.waitUntil(
    (async () => {
      const windowClients = await sw.clients.matchAll({
        type: 'window',
        includeUncontrolled: true
      });
      for (const client of windowClients) {
        if (client.focus) {
          await client.focus();
          return;
        }
      }
      if (sw.clients.openWindow) {
        await sw.clients.openWindow(targetUrl);
      }
    })()
  );
});
