import { PwaUpdateManager } from './update-manager';
import { SyncScheduler } from '../services/sync/sync-scheduler';

let registeredOnce = false;

async function queryWorkerVersion(worker: ServiceWorker | null): Promise<string | null> {
  if (!worker) return null;

  return await new Promise<string | null>((resolve) => {
    const channel = new MessageChannel();
    const timeoutId = window.setTimeout(() => resolve(null), 1500);

    channel.port1.onmessage = (event: MessageEvent<{ type?: string; version?: string }>) => {
      window.clearTimeout(timeoutId);
      if (event.data?.type === 'SW_VERSION' && typeof event.data.version === 'string') {
        resolve(event.data.version);
      } else {
        resolve(null);
      }
    };

    try {
      worker.postMessage({ type: 'GET_SW_VERSION' }, [channel.port2]);
    } catch {
      window.clearTimeout(timeoutId);
      resolve(null);
    }
  });
}

export function registerGanaBiviServiceWorker(): void {
  if (
    registeredOnce ||
    typeof window === 'undefined' ||
    !('serviceWorker' in navigator)
  ) {
    return;
  }

  // En desarrollo (`npm run dev`), VitePWA solo sirve el SW si `VITE_ENABLE_DEV_SW=true`.
  const isDev = Boolean(import.meta.env.DEV);
  const forceDevSw = import.meta.env.VITE_ENABLE_DEV_SW === 'true';
  if (isDev && !forceDevSw) {
    return;
  }

  // Los navegadores solo permiten Service Worker en contextos seguros (HTTPS o localhost).
  if (!window.isSecureContext) {
    PwaUpdateManager.setRegistrationError(
      'Service Worker requiere HTTPS (o localhost). Accede mediante un dominio seguro para habilitar modo offline e instalación PWA.'
    );
    return;
  }

  registeredOnce = true;

  // Escuchar mensajes enviados desde src/pwa/sw.ts (ej. solicitud de Background Sync)
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent<{ type?: string }>) => {
    if (event.data?.type === 'BACKGROUND_SYNC_REQUESTED') {
      void SyncScheduler.triggerSync('online_recovered');
    }
  });

  // Recargar una única vez cuando el nuevo Service Worker toma el control tras SKIP_WAITING
  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (refreshing) return;
    refreshing = true;
    window.location.reload();
  });

  const performRegistration = () => {
    void (async () => {
      PwaUpdateManager.setRegistering();
      try {
        const registration = await navigator.serviceWorker.register('/sw.js', {
          scope: '/'
        });

        const activeVersion = await queryWorkerVersion(
          registration.active ?? navigator.serviceWorker.controller
        );
        PwaUpdateManager.setRegistered(registration, activeVersion);

        if (registration.waiting) {
          PwaUpdateManager.setUpdateAvailable(registration);
        }

        registration.addEventListener('updatefound', () => {
          const installingWorker = registration.installing;
          if (!installingWorker) return;

          installingWorker.addEventListener('statechange', () => {
            if (
              installingWorker.state === 'installed' &&
              navigator.serviceWorker.controller
            ) {
              PwaUpdateManager.setUpdateAvailable(registration);
            }
          });
        });

        // Verificar actualizaciones de forma discreta al regresar a primer plano
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            void PwaUpdateManager.checkForUpdates();
          }
        });
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'No fue posible registrar el Service Worker.';
        PwaUpdateManager.setRegistrationError(msg);
      }
    })();
  };

  if (document.readyState === 'complete') {
    performRegistration();
  } else {
    window.addEventListener('load', performRegistration, { once: true });
  }
}

/** Alias de compatibilidad hacia atrás. */
export const registerFarmBoviServiceWorker = registerGanaBiviServiceWorker;
