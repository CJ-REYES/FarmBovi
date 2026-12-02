/**
 * Exclusión mutua y coordinación ligera entre pestañas/ventanas del navegador
 * para evitar ciclos simultáneos conflictivos de Push/Pull sobre la misma base IndexedDB
 * y mantener actualizados los indicadores de sincronización en todas las pestañas abiertas.
 *
 * - Usa la API estándar Web Locks (`navigator.locks`) cuando está disponible (el navegador
 *   libera el candado automáticamente ante cierre inesperado de la pestaña).
 * - Usa respaldo de lease con TTL acotado y renovación automática por heartbeat en `localStorage`
 *   para entornos sin Web Locks (navegadores antiguos o JSDOM en pruebas), evitando robo prematuro
 *   de candado en ciclos largos y garantizando expiración/recuperación segura tras un crash.
 * - Coordina notificaciones entre pestañas mediante `BroadcastChannel` con respaldo por evento
 *   `storage` de `localStorage`.
 */

import { generateUuid } from '../../lib/uuid';

export const CROSS_TAB_LOCK_KEY = 'farmbovi_sync_cross_tab_lock_v1';
export const CROSS_TAB_EVENT_KEY = 'farmbovi_sync_cross_tab_event_v1';
const CROSS_TAB_CHANNEL_NAME = 'farmbovi-sync-events-v1';
const LOCK_NAME = 'farmbovi-offline-sync-cycle';
const DEFAULT_LEASE_TTL_MS = 60_000;

export interface StoredLease {
  ownerId: string;
  leaseId?: string;
  userId: string | null;
  acquiredAt: number;
  renewedAt: number;
  expiresAt: number;
}

export interface RunExclusiveOptions {
  userId?: string | null;
  leaseTtlMs?: number;
  waitSignal?: AbortSignal;
}

export interface ExclusiveLockResult<T> {
  acquired: boolean;
  value: T | null;
}

export interface CrossTabSyncEvent {
  type: 'SYNC_CYCLE_COMPLETED' | 'SYNC_STATE_UPDATED';
  senderTabId: string;
  userId: string | null;
  finishedAt: string;
  hasDataChanges: boolean;
  allTasksCompleted: boolean;
  emittedAt: number;
}

const TAB_OWNER_ID = generateUuid();

function readStoredLease(): StoredLease | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(CROSS_TAB_LOCK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredLease>;
    if (
      typeof parsed.ownerId !== 'string' ||
      typeof parsed.expiresAt !== 'number' ||
      typeof parsed.acquiredAt !== 'number'
    ) {
      return null;
    }
    return {
      ownerId: parsed.ownerId,
      leaseId: typeof parsed.leaseId === 'string' ? parsed.leaseId : undefined,
      userId: typeof parsed.userId === 'string' ? parsed.userId : null,
      acquiredAt: parsed.acquiredAt,
      renewedAt: typeof parsed.renewedAt === 'number' ? parsed.renewedAt : parsed.acquiredAt,
      expiresAt: parsed.expiresAt
    };
  } catch {
    return null;
  }
}

function writeStoredLease(lease: StoredLease): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    window.localStorage.setItem(CROSS_TAB_LOCK_KEY, JSON.stringify(lease));
    const confirmed = readStoredLease();
    return confirmed?.ownerId === lease.ownerId && confirmed.leaseId === lease.leaseId;
  } catch {
    return true;
  }
}

function tryAcquireLocalStorageLease(userId: string | null, leaseTtlMs: number): string | null {
  const now = Date.now();
  const existing = readStoredLease();
  if (existing && existing.expiresAt > now) {
    return null;
  }
  const leaseId = generateUuid();
  const lease: StoredLease = {
    ownerId: TAB_OWNER_ID,
    leaseId,
    userId,
    acquiredAt: now,
    renewedAt: now,
    expiresAt: now + leaseTtlMs
  };
  return writeStoredLease(lease) ? leaseId : null;
}

function renewLocalStorageLease(leaseId: string, leaseTtlMs: number): void {
  const existing = readStoredLease();
  const now = Date.now();
  if (!existing || existing.ownerId !== TAB_OWNER_ID || existing.leaseId !== leaseId || existing.expiresAt <= now) return;
  writeStoredLease({
    ...existing,
    renewedAt: now,
    expiresAt: now + leaseTtlMs
  });
}

function releaseLocalStorageLease(leaseId?: string): void {
  try {
    const existing = readStoredLease();
    if (existing?.ownerId === TAB_OWNER_ID && (!leaseId || existing.leaseId === leaseId)) {
      window.localStorage.removeItem(CROSS_TAB_LOCK_KEY);
    }
  } catch {
    // Ignorar errores de acceso a localStorage
  }
}

export const SyncCrossTabLock = {
  getOwnerId(): string {
    return TAB_OWNER_ID;
  },

  getActiveLease(nowMs = Date.now()): StoredLease | null {
    const lease = readStoredLease();
    if (!lease) return null;
    if (lease.expiresAt <= nowMs) {
      return null;
    }
    return lease;
  },

  isHeldByOtherTab(nowMs = Date.now()): boolean {
    const lease = this.getActiveLease(nowMs);
    return lease !== null && lease.ownerId !== TAB_OWNER_ID;
  },

  /**
   * Ejecuta `task` solo si esta pestaña adquiere el candado exclusivo de sincronización.
   * Con una señal de espera, Web Locks encola el trabajo y lo cancela al cambiar de cuenta.
   * Los intentos habituales devuelven el resultado de contención de inmediato.
   */
  async runExclusive<T>(
    task: () => Promise<T>,
    options?: RunExclusiveOptions
  ): Promise<ExclusiveLockResult<T>> {
    const userId = options?.userId ?? null;
    const leaseTtlMs = Math.max(150, options?.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS);

    const webLocks =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & {
            locks?: {
              request: <R>(
                name: string,
                options: { ifAvailable?: boolean; mode?: 'exclusive' | 'shared'; signal?: AbortSignal },
                callback: (lock: unknown | null) => Promise<R> | R
              ) => Promise<R>;
            };
          }).locks
        : undefined;

    if (webLocks && typeof webLocks.request === 'function') {
      return await webLocks.request(
        LOCK_NAME,
        options?.waitSignal
          ? { mode: 'exclusive', signal: options.waitSignal }
          : { ifAvailable: true, mode: 'exclusive' },
        async (lock) => {
          if (!lock) {
            return { acquired: false, value: null };
          }
          const value = await task();
          return { acquired: true, value };
        }
      );
    }

    const leaseId = tryAcquireLocalStorageLease(userId, leaseTtlMs);
    if (!leaseId) {
      return { acquired: false, value: null };
    }

    // Heartbeat de renovación de lease mientras el ciclo está en curso
    const heartbeatIntervalMs = Math.max(50, Math.floor(leaseTtlMs / 3));
    const heartbeatId =
      typeof window !== 'undefined'
        ? window.setInterval(() => {
            renewLocalStorageLease(leaseId, leaseTtlMs);
          }, heartbeatIntervalMs)
        : null;

    try {
      const value = await task();
      return { acquired: true, value };
    } finally {
      if (heartbeatId !== null && typeof window !== 'undefined') {
        window.clearInterval(heartbeatId);
      }
      releaseLocalStorageLease(leaseId);
    }
  },

  releaseOwnedLocalLease(): void {
    releaseLocalStorageLease();
  },

  /** Restablece el almacenamiento del lease entre casos de prueba. */
  forceReleaseLocalLease(): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      window.localStorage.removeItem(CROSS_TAB_LOCK_KEY);
    } catch {
      // Ignorar
    }
  }
};

type CrossTabEventListener = (event: CrossTabSyncEvent) => void;

function parseCrossTabEvent(raw: unknown): CrossTabSyncEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Partial<CrossTabSyncEvent>;
  if (
    (data.type !== 'SYNC_CYCLE_COMPLETED' && data.type !== 'SYNC_STATE_UPDATED') ||
    typeof data.senderTabId !== 'string' ||
    typeof data.finishedAt !== 'string' ||
    typeof data.emittedAt !== 'number'
  ) {
    return null;
  }
  return {
    type: data.type,
    senderTabId: data.senderTabId,
    userId: typeof data.userId === 'string' ? data.userId : null,
    finishedAt: data.finishedAt,
    hasDataChanges: Boolean(data.hasDataChanges),
    allTasksCompleted: Boolean(data.allTasksCompleted),
    emittedAt: data.emittedAt
  };
}

export const SyncCrossTabChannel = {
  publish(
    payload: Omit<CrossTabSyncEvent, 'senderTabId' | 'emittedAt'>
  ): void {
    if (typeof window === 'undefined') return;
    const message: CrossTabSyncEvent = {
      ...payload,
      senderTabId: TAB_OWNER_ID,
      emittedAt: Date.now()
    };

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const channel = new BroadcastChannel(CROSS_TAB_CHANNEL_NAME);
        channel.postMessage(message);
        channel.close();
      } catch {
        // Respaldo mediante localStorage debajo
      }
    }

    if (window.localStorage) {
      try {
        window.localStorage.setItem(CROSS_TAB_EVENT_KEY, JSON.stringify(message));
      } catch {
        // Ignorar errores de cuota o modo privado
      }
    }
  },

  subscribe(listener: CrossTabEventListener): () => void {
    if (typeof window === 'undefined') return () => undefined;

    const recentKeys = new Set<string>();
    const dispatchIfForeign = (raw: unknown) => {
      const parsed = parseCrossTabEvent(raw);
      if (!parsed || parsed.senderTabId === TAB_OWNER_ID) return;

      const dedupeKey = `${parsed.senderTabId}:${parsed.emittedAt}:${parsed.finishedAt}:${parsed.type}`;
      if (recentKeys.has(dedupeKey)) return;
      recentKeys.add(dedupeKey);
      if (recentKeys.size > 30) {
        const oldest = recentKeys.values().next().value;
        if (oldest) recentKeys.delete(oldest);
      }

      try {
        listener(parsed);
      } catch (err) {
        console.error('Error procesando evento de sincronización entre pestañas:', err);
      }
    };

    let broadcastChannel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        broadcastChannel = new BroadcastChannel(CROSS_TAB_CHANNEL_NAME);
        broadcastChannel.addEventListener('message', (event: MessageEvent) => {
          dispatchIfForeign(event.data);
        });
      } catch {
        broadcastChannel = null;
      }
    }

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== CROSS_TAB_EVENT_KEY || !event.newValue) return;
      try {
        dispatchIfForeign(JSON.parse(event.newValue));
      } catch {
        // Ignorar JSON malformado
      }
    };

    window.addEventListener('storage', handleStorage);

    return () => {
      window.removeEventListener('storage', handleStorage);
      if (broadcastChannel) {
        try {
          broadcastChannel.close();
        } catch {
          // Ignorar
        }
      }
    };
  }
};
