import { AuthService } from './auth.service';
import { OfflineUnlockService } from './offline-unlock.service';

const DEFAULT_INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;
const CHECK_INTERVAL_MS = 15_000;
const ACTIVITY_THROTTLE_MS = 5_000;

const ACTIVITY_EVENTS: Array<keyof WindowEventMap> = [
  'pointerdown',
  'keydown',
  'touchstart',
  'wheel',
  'focus'
];

let started = false;
let lastActivityAtMs = Date.now();
let intervalId: ReturnType<typeof setInterval> | null = null;
let cleanupListeners: (() => void) | null = null;
let lockInFlight = false;

function resolveTimeoutMs(): number {
  const activeAccount = OfflineUnlockService.getSnapshot().activeAccount;
  const minutes = activeAccount?.inactivityTimeoutMinutes;
  if (typeof minutes === 'number' && Number.isFinite(minutes) && minutes >= 1 && minutes <= 240) {
    return minutes * 60 * 1000;
  }
  return DEFAULT_INACTIVITY_TIMEOUT_MS;
}

/**
 * Servicio de bloqueo automático por inactividad para cuentas con acceso offline
 * configurado en la PWA GanaBivi.
 */
export const InactivityLockService = {
  isStarted(): boolean {
    return started;
  },

  getTimeoutMs(): number {
    return resolveTimeoutMs();
  },

  getLastActivityAtMs(): number {
    return lastActivityAtMs;
  },

  recordActivity(nowMs: number = Date.now()): void {
    if (nowMs - lastActivityAtMs >= ACTIVITY_THROTTLE_MS || nowMs < lastActivityAtMs) {
      lastActivityAtMs = nowMs;
    }
  },

  async checkInactivity(nowMs: number = Date.now()): Promise<boolean> {
    if (lockInFlight) {
      return false;
    }
    const session = AuthService.getSnapshot();
    const offlineSnap = OfflineUnlockService.getSnapshot();
    if (!session || !offlineSnap.hasEnrolledAccount) {
      return false;
    }
    const isEnrolledForCurrent = offlineSnap.enrolledAccounts.some(
      (acc) => acc.userId === session.idUsuario
    );
    if (!isEnrolledForCurrent) {
      return false;
    }

    const timeoutMs = resolveTimeoutMs();
    const elapsedMs = nowMs - lastActivityAtMs;
    if (elapsedMs < timeoutMs) {
      return false;
    }

    lockInFlight = true;
    try {
      await OfflineUnlockService.recordSecurityEvent(
        'INACTIVITY_AUTO_LOCKED',
        `Sesión bloqueada automáticamente tras ${Math.round(elapsedMs / 60_000)} minutos de inactividad.`,
        session.idUsuario
      );
      await AuthService.lockNativeSession();
      return true;
    } finally {
      lockInFlight = false;
    }
  },

  start(): () => void {
    if (started || typeof window === 'undefined') {
      return () => undefined;
    }

    started = true;
    lastActivityAtMs = Date.now();

    const onActivity = () => {
      this.recordActivity();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void this.checkInactivity();
      }
    };

    for (const ev of ACTIVITY_EVENTS) {
      window.addEventListener(ev, onActivity, { passive: true });
    }
    document.addEventListener('visibilitychange', onVisibilityChange);

    intervalId = setInterval(() => {
      // Ahorro de batería en segundo plano: `onVisibilityChange` valida inmediatamente al volver
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void this.checkInactivity();
    }, CHECK_INTERVAL_MS);

    cleanupListeners = () => {
      for (const ev of ACTIVITY_EVENTS) {
        window.removeEventListener(ev, onActivity);
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
      started = false;
    };

    return () => this.stop();
  },

  stop(): void {
    cleanupListeners?.();
    cleanupListeners = null;
    started = false;
    lockInFlight = false;
  },

  __resetForTests(initialNowMs: number = Date.now()): void {
    this.stop();
    lastActivityAtMs = initialNowMs;
  }
};
