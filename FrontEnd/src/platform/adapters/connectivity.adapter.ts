import { ConnectivityService } from '../../services/connectivity.service';
import type { ConnectivityAdapter, ConnectivityStateSnapshot } from '../types';

/**
 * Adaptador unificado de conectividad para Web y PWA (navigator.onLine + sonda real /health).
 * No asume que `navigator.onLine` sea suficiente: delega la verificación real en la sonda
 * centralizada `ConnectivityService.checkBackendAvailability`.
 */
export function createConnectivityAdapter(): ConnectivityAdapter {
  return {
    getNavigatorOnline(): boolean {
      return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    },

    async checkBackendAvailability(timeoutMs = 5000): Promise<ConnectivityStateSnapshot> {
      const probe = await ConnectivityService.checkBackendAvailability(timeoutMs);
      return {
        isOnline: probe.isOnline,
        backendReachable: probe.backendReachable,
        httpStatus: probe.httpStatus,
        checkedAt: probe.checkedAt
      };
    },

    subscribe(listener: (state: ConnectivityStateSnapshot) => void): () => void {
      const unsubProbe = ConnectivityService.subscribe((probe) => {
        listener({
          isOnline: probe.isOnline,
          backendReachable: probe.backendReachable,
          httpStatus: probe.httpStatus,
          checkedAt: probe.checkedAt
        });
      });

      if (typeof window === 'undefined') {
        return unsubProbe;
      }

      const handleOnline = () => {
        void ConnectivityService.checkBackendAvailability();
      };
      const handleOffline = () => {
        listener({
          isOnline: false,
          backendReachable: false,
          httpStatus: null,
          checkedAt: new Date().toISOString()
        });
      };

      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);

      return () => {
        unsubProbe();
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      };
    }
  };
}
