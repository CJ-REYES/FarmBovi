import { SyncScheduler } from '../services/sync/sync-scheduler';

export type ServiceWorkerLifecycleState =
  | 'unsupported'
  | 'unregistered'
  | 'registering'
  | 'registered'
  | 'update_available'
  | 'error';

export interface PwaUpdateSnapshot {
  swState: ServiceWorkerLifecycleState;
  swVersion: string | null;
  updateAvailable: boolean;
  offlineReady: boolean;
  /** True cuando el usuario solicitó actualizar durante una sincronización activa y la activación se difirió al fin del ciclo. */
  pendingApplyAfterSync: boolean;
  lastCheckedAt: string | null;
  errorMessage: string | null;
}

type UpdateListener = () => void;

function createInitialSnapshot(): PwaUpdateSnapshot {
  return {
    swState:
      typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? 'unregistered'
        : 'unsupported',
    swVersion: null,
    updateAvailable: false,
    offlineReady: false,
    pendingApplyAfterSync: false,
    lastCheckedAt: null,
    errorMessage: null
  };
}

let snapshot: PwaUpdateSnapshot = createInitialSnapshot();
let currentRegistration: ServiceWorkerRegistration | null = null;
let pendingSyncUnsubscribe: (() => void) | null = null;
const listeners = new Set<UpdateListener>();

function emit(next: PwaUpdateSnapshot): void {
  snapshot = next;
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      console.error('Error en suscriptor de actualización PWA:', err);
    }
  }
}

function clearDeferredSyncListener(): void {
  pendingSyncUnsubscribe?.();
  pendingSyncUnsubscribe = null;
}

function sendSkipWaitingNow(): boolean {
  if (!currentRegistration?.waiting) {
    return false;
  }
  currentRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
  if (snapshot.pendingApplyAfterSync) {
    emit({
      ...snapshot,
      pendingApplyAfterSync: false
    });
  }
  return true;
}

export const PwaUpdateManager = {
  subscribe(listener: UpdateListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  getSnapshot(): PwaUpdateSnapshot {
    return snapshot;
  },

  setRegistering(): void {
    emit({
      ...snapshot,
      swState: 'registering',
      errorMessage: null
    });
  },

  setRegistered(registration: ServiceWorkerRegistration, version: string | null): void {
    currentRegistration = registration;
    const hasWaiting = Boolean(registration.waiting);
    emit({
      ...snapshot,
      swState: hasWaiting ? 'update_available' : 'registered',
      swVersion: version ?? snapshot.swVersion,
      updateAvailable: hasWaiting,
      offlineReady: true,
      pendingApplyAfterSync: hasWaiting ? snapshot.pendingApplyAfterSync : false,
      errorMessage: null
    });
  },

  setUpdateAvailable(registration: ServiceWorkerRegistration): void {
    currentRegistration = registration;
    emit({
      ...snapshot,
      swState: 'update_available',
      updateAvailable: true,
      errorMessage: null
    });
  },

  setSwVersion(version: string): void {
    emit({
      ...snapshot,
      swVersion: version
    });
  },

  setRegistrationError(message: string): void {
    emit({
      ...snapshot,
      swState: 'error',
      errorMessage: message
    });
  },

  async checkForUpdates(): Promise<void> {
    if (!currentRegistration) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return;
    }
    try {
      await currentRegistration.update();
      emit({
        ...snapshot,
        lastCheckedAt: new Date().toISOString()
      });
      if (currentRegistration.waiting && !snapshot.updateAvailable) {
        this.setUpdateAvailable(currentRegistration);
      }
    } catch {
      // Sin conexión o backend no alcanzable momentáneamente; no degradar estado offlineReady
    }
  },

  /**
   * Activa la nueva versión del Service Worker conservando IndexedDB intacta.
   * - Si hay una sincronización activa (`SyncScheduler.getSnapshot().isSyncing === true`),
   *   difiere `SKIP_WAITING` automáticamente hasta que concluya el ciclo para nunca
   *   interrumpir operaciones locales ni transacciones de Outbox.
   * - Advierte si existen formularios con datos sin guardar antes de recargar.
   */
  applyPendingUpdate(forceWithoutPrompt = false): boolean {
    if (!currentRegistration?.waiting) {
      return false;
    }

    if (!forceWithoutPrompt && typeof document !== 'undefined') {
      const hasDirtyFields = Array.from(
        document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')
      ).some((el) => {
        if (el instanceof HTMLInputElement) {
          if (
            el.type === 'hidden' ||
            el.type === 'search' ||
            el.type === 'checkbox' ||
            el.type === 'radio'
          ) {
            return false;
          }
        }
        return el.value.trim().length > 0;
      });
      if (hasDirtyFields) {
        const confirmed = window.confirm(
          'Hay campos editados en pantalla. Tus registros guardados en IndexedDB se conservarán, pero la vista se recargará para aplicar la actualización. ¿Continuar?'
        );
        if (!confirmed) {
          return false;
        }
      }
    }

    // INVARIANTE: nunca interrumpir una sincronización activa con SKIP_WAITING + reload
    if (SyncScheduler.getSnapshot().isSyncing) {
      clearDeferredSyncListener();
      emit({
        ...snapshot,
        pendingApplyAfterSync: true
      });
      pendingSyncUnsubscribe = SyncScheduler.subscribe(() => {
        if (!SyncScheduler.getSnapshot().isSyncing) {
          clearDeferredSyncListener();
          sendSkipWaitingNow();
        }
      });
      return true;
    }

    return sendSkipWaitingNow();
  },

  __resetForTests(): void {
    clearDeferredSyncListener();
    currentRegistration = null;
    emit(createInitialSnapshot());
  }
};
