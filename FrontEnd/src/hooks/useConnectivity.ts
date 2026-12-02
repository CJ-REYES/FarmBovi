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
    const probe = await SyncScheduler.checkConnectivity();
    return probe?.isOnline ?? SyncScheduler.getSnapshot().isOnline;
  }, []);

  useEffect(() => {
    if (SyncScheduler.isStarted()) return;

    const handleNetworkChange = () => {
      void checkRealConnectivity();
    };
    window.addEventListener('online', handleNetworkChange);
    window.addEventListener('offline', handleNetworkChange);
    if (!ConnectivityService.getLastResult()) void checkRealConnectivity();
    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void checkRealConnectivity();
    }, pollIntervalMs);

    return () => {
      window.removeEventListener('online', handleNetworkChange);
      window.removeEventListener('offline', handleNetworkChange);
      window.clearInterval(interval);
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
