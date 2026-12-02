import { ConnectivityService, type ConnectivityProbeResult } from '../../services/connectivity.service';
import type { ConnectivityAdapter, ConnectivityStateSnapshot } from '../types';

function toSnapshot(probe: ConnectivityProbeResult | null): ConnectivityStateSnapshot {
  return {
    isOnline: navigator.onLine !== false,
    backendReachable: probe?.backendReachable ?? false,
    httpStatus: probe?.httpStatus ?? null,
    checkedAt: probe?.checkedAt ?? null
  };
}

export function createConnectivityAdapter(): ConnectivityAdapter {
  return {
    getNavigatorOnline(): boolean {
      return typeof navigator === 'undefined' || navigator.onLine !== false;
    },

    async checkBackendAvailability(timeoutMs = 5000): Promise<ConnectivityStateSnapshot> {
      return toSnapshot(await ConnectivityService.checkBackendAvailability(timeoutMs));
    },

    subscribe(listener: (state: ConnectivityStateSnapshot) => void): () => void {
      return ConnectivityService.subscribe((probe) => listener(toSnapshot(probe)));
    }
  };
}
