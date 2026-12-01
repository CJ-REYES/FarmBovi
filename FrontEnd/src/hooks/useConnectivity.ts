import { useEffect, useCallback } from 'react';
import { ConnectivityService } from '../services/connectivity.service';
import { SyncScheduler } from '../services/sync/sync-scheduler';
import { useSyncStatus } from './useSyncStatus';

export type ConnectionStatus = 'online' | 'offline' | 'checking';

/**
 * Hook de conectividad unificado sobre la única fuente de verdad (`SyncScheduler` / `useSyncStatus`).
 * Garantiza que todas las pantallas públicas y privadas compartan exactamente el mismo estado
 * de conectividad real sin estados locales divergentes.
 */
export function useConnectivity(pollIntervalMs = 30000) {
  const { isOnline, connectivityState, connectivityLabel } = useSyncStatus();

  const checkRealConnectivity = useCallback(async () => {
    const probe = await ConnectivityService.checkBackendAvailability();
    await SyncScheduler.refreshState(probe.isOnline);
    return probe.isOnline;
  }, []);

  useEffect(() => {
    // Si SyncScheduler ya está gestionando el ciclo de vida global, solo sincronizamos
    // una sonda inicial en caso de que aún no haya resultado conocido.
    const handleOnline = () => {
      void checkRealConnectivity();
    };
    const handleOffline = () => {
      void SyncScheduler.refreshState(false);
    };

    if (!SyncScheduler.isStarted()) {
      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);
      void checkRealConnectivity();
    } else if (!ConnectivityService.getLastResult()) {
      void checkRealConnectivity();
    }

    const interval = !SyncScheduler.isStarted()
      ? window.setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            return;
          }
          void checkRealConnectivity();
        }, pollIntervalMs)
      : null;

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (interval !== null) {
        window.clearInterval(interval);
      }
    };
  }, [pollIntervalMs, checkRealConnectivity]);

  const status: ConnectionStatus = isOnline ? 'online' : 'offline';

  return {
    isOnline,
    status,
    connectivityState,
    connectivityLabel,
    recheck: checkRealConnectivity
  };
}
