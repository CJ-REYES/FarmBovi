import { PwaUpdateManager } from './update-manager';
import { SyncScheduler } from '../services/sync/sync-scheduler';

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hora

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

function reloadSafelyAfterSync(): void {
  if (!SyncScheduler.getSnapshot().isSyncing) {
    window.location.reload();
    return;
  }
  const unsubscribe = SyncScheduler.subscribe(() => {
    if (!SyncScheduler.getSnapshot().isSyncing) {
      unsubscribe();
      window.location.reload();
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

  // Capturar si ya existía un controlador previo antes de registrar:
  // evita recargar inesperadamente la página durante la PRIMERA instalación (`clients.claim()`),
  // pero marca `hadController = true` al primer control para que una actualización posterior
  // dentro de la misma sesión SPA SÍ recargue limpiamente la nueva versión.
  let hadController = Boolean(navigator.serviceWorker.controller);

  // Recargar una única vez cuando un nuevo Service Worker reemplaza al controlador anterior,
  // esperando a que termine cualquier sincronización activa para no interrumpir operaciones locales.
  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) {
      hadController = true;
      return;
    }
    if (refreshing) return;
    refreshing = true;
    reloadSafelyAfterSync();
  });

  const performRegistration = () => {
    void (async () => {
      PwaUpdateManager.setRegistering();
      try {
        const registration = await navigator.serviceWorker.register('/sw.js', {
          scope: '/',
          updateViaCache: 'none'
        });

        const publishActiveWorker = (worker: ServiceWorker) => {
          PwaUpdateManager.setRegistered(registration, null);
          void queryWorkerVersion(worker).then((version) => {
            if (version && registration.active === worker) {
              PwaUpdateManager.setSwVersion(version);
            }
          });
        };

        const watchInstallation = (worker: ServiceWorker) => {
          const publishState = () => {
            if (worker.state === 'installed' && registration.active && registration.active !== worker) {
              PwaUpdateManager.setUpdateAvailable(registration);
            } else if (worker.state === 'activated') {
              publishActiveWorker(worker);
            } else if (worker.state === 'redundant' && !registration.active) {
              PwaUpdateManager.setRegistrationError('La copia offline de GanaBivi no se pudo preparar.');
            }
          };
          worker.addEventListener('statechange', publishState);
          publishState();
        };

        registration.addEventListener('updatefound', () => {
          if (registration.installing) watchInstallation(registration.installing);
        });

        if (registration.active?.state === 'activated') {
          publishActiveWorker(registration.active);
        } else if (registration.active) {
          watchInstallation(registration.active);
        }
        if (registration.installing) watchInstallation(registration.installing);

        // Verificar actualizaciones de forma discreta al regresar a primer plano,
        // al recuperar conectividad y periódicamente para impedir versiones obsoletas indefinidas.
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            void PwaUpdateManager.checkForUpdates();
          }
        });

        window.addEventListener('online', () => {
          void PwaUpdateManager.checkForUpdates();
        });

        window.setInterval(() => {
          if (document.visibilityState === 'visible' && navigator.onLine) {
            void PwaUpdateManager.checkForUpdates();
          }
        }, UPDATE_CHECK_INTERVAL_MS);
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
