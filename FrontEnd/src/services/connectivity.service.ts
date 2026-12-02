import { apiProbeEndpoint, buildApiUrl } from '../lib/api';

export type ConnectivityState = 'online' | 'offline' | 'backend_unreachable';

export const CONNECTIVITY_LABELS: Record<ConnectivityState, string> = {
  online: 'En línea',
  offline: 'Sin Internet',
  backend_unreachable: 'Sin conexión al servidor'
};

export interface ConnectivityProbeResult {
  state: ConnectivityState;
  isOnline: boolean;
  backendReachable: boolean;
  checkedEndpoint: string;
  httpStatus: number | null;
  checkedAt: string;
}

type ConnectivityListener = (result: ConnectivityProbeResult) => void;

const RETRY_DELAY_MS = 750;
const listeners = new Set<ConnectivityListener>();
let lastKnownResult: ConnectivityProbeResult | null = null;
let inFlightProbe: { controller: AbortController; result: Promise<ConnectivityProbeResult | null> } | null = null;

function publish(state: ConnectivityState, httpStatus: number | null): ConnectivityProbeResult {
  const isOnline = state === 'online';
  const result = {
    state, isOnline, backendReachable: isOnline, httpStatus,
    checkedEndpoint: ConnectivityService.getProbeEndpoint(),
    checkedAt: new Date().toISOString()
  };
  const changed = lastKnownResult?.state !== result.state;
  lastKnownResult = result;
  if (changed) {
    for (const listener of listeners) {
      try {
        listener(result);
      } catch (err) {
        console.error('Error en suscriptor de conectividad:', err);
      }
    }
  }
  return result;
}

function deviceIsOffline(): boolean {
  return globalThis.navigator?.onLine === false;
}

async function probeServer(signal: AbortSignal, timeoutMs: number): Promise<ConnectivityProbeResult | null> {
  let httpStatus: number | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await apiProbeEndpoint(ConnectivityService.getProbeEndpoint(), timeoutMs, signal);
      if (signal.aborted) return null;
      if (deviceIsOffline()) return publish('offline', null);
      httpStatus = response.status;
      if (response.ok && /^text\/plain(?:;|$)/i.test(response.headers.get('Content-Type') ?? '')) {
        return publish('online', httpStatus);
      }
    } catch {
      if (signal.aborted) return null;
      if (deviceIsOffline()) return publish('offline', null);
      httpStatus = null;
    }
    if (attempt === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      if (signal.aborted) return null;
      if (deviceIsOffline()) return publish('offline', null);
    }
  }
  return publish('backend_unreachable', httpStatus);
}

export const ConnectivityService = {
  getProbeEndpoint(): string {
    return buildApiUrl('/health');
  },

  getLastResult(): ConnectivityProbeResult | null {
    return lastKnownResult;
  },

  subscribe(listener: ConnectivityListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  discardPendingProbe(): void {
    const stale = inFlightProbe;
    inFlightProbe = null;
    stale?.controller.abort();
  },

  async checkBackendAvailability(timeoutMs = 5000): Promise<ConnectivityProbeResult | null> {
    if (deviceIsOffline()) {
      this.discardPendingProbe();
      return publish('offline', null);
    }

    if (inFlightProbe) return await inFlightProbe.result;
    const controller = new AbortController();
    const result = probeServer(controller.signal, timeoutMs).finally(() => {
      if (inFlightProbe?.controller === controller) inFlightProbe = null;
    });
    inFlightProbe = { controller, result };
    return await result;
  }
};
