import { useMemo, useSyncExternalStore } from 'react';
import {
  SyncScheduler,
  type SyncSchedulerSnapshot
} from '../services/sync/sync-scheduler';

const triggerManualSync = () => SyncScheduler.triggerManualSync();
const retryFailedOperations = () => SyncScheduler.retryFailedOperations();
const reconcileExhaustedOperations = () => SyncScheduler.reconcileExhaustedOperations();
const refreshStatus = () => SyncScheduler.refreshState();

const getIsOnlineSnapshot = () => SyncScheduler.getSnapshot().isOnline;

/**
 * Selector liviano de conectividad: evita re-renderizar pantallas o formularios
 * extensos cuando cambian contadores internos de sincronización sin cambiar `isOnline`.
 */
export function useIsOnline(): boolean {
  return useSyncExternalStore(
    SyncScheduler.subscribe,
    getIsOnlineSnapshot,
    getIsOnlineSnapshot
  );
}

export function useSyncStatus(): SyncSchedulerSnapshot & {
  triggerManualSync: () => ReturnType<typeof SyncScheduler.triggerManualSync>;
  retryFailedOperations: () => ReturnType<typeof SyncScheduler.retryFailedOperations>;
  reconcileExhaustedOperations: () => ReturnType<typeof SyncScheduler.reconcileExhaustedOperations>;
  refreshStatus: () => ReturnType<typeof SyncScheduler.refreshState>;
} {
  const snapshot = useSyncExternalStore(
    SyncScheduler.subscribe,
    SyncScheduler.getSnapshot,
    SyncScheduler.getSnapshot
  );

  return useMemo(
    () => ({
      ...snapshot,
      triggerManualSync,
      retryFailedOperations,
      reconcileExhaustedOperations,
      refreshStatus
    }),
    [snapshot]
  );
}
