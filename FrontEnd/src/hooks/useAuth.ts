import { useSyncExternalStore } from 'react';
import { AuthService, isSessionExpired } from '../services/auth.service';
import {
  OfflineUnlockService,
  type OfflineGateState,
  type OfflineUnlockSnapshot
} from '../services/offline-unlock.service';
import type { AuthSession, LoginRanchoDto } from '../types/auth';

export function useAuth(): {
  session: AuthSession | null;
  isAuthenticated: boolean;
  isOnlineAuthenticated: boolean;
  isOfflineUnlocked: boolean;
  needsOnlineRevalidation: boolean;
  offlineGateState: OfflineGateState;
  offlineSnapshot: OfflineUnlockSnapshot;
  isExpired: boolean;
  hasRanch: boolean;
  activeRanchId: string | null;
  activeRanch: LoginRanchoDto | null;
  setActiveRanchId: (ranchId: string) => boolean;
  lockSession: () => Promise<void>;
  logoutAndRemoveLocalAccess: () => Promise<void>;
  logout: () => void;
} {
  const session = useSyncExternalStore(
    AuthService.subscribe,
    AuthService.getSnapshot,
    AuthService.getSnapshot
  );
  const activeRanchId = useSyncExternalStore(
    AuthService.subscribe,
    AuthService.getActiveRanchId,
    AuthService.getActiveRanchId
  );
  const needsRevalFlag = useSyncExternalStore(
    AuthService.subscribe,
    AuthService.needsOnlineRevalidation,
    AuthService.needsOnlineRevalidation
  );
  const offlineSnapshot = useSyncExternalStore(
    OfflineUnlockService.subscribe,
    OfflineUnlockService.getSnapshot,
    OfflineUnlockService.getSnapshot
  );

  const hasSession = Boolean(
    session &&
      (session.token || session.authMode === 'cookie' || session.authMode === 'offline-local')
  );
  const isExpired = hasSession && isSessionExpired(session);
  const isAuthenticated = hasSession && !isExpired;
  const isOfflineUnlocked = isAuthenticated && session?.authMode === 'offline-local';
  const isOnlineAuthenticated = isAuthenticated && session?.authMode !== 'offline-local';
  const hasRanch = isAuthenticated && Boolean(session && session.ranchos.length > 0);
  const activeRanch =
    isAuthenticated && session && activeRanchId
      ? session.ranchos.find((r) => r.idRancho === activeRanchId) ?? session.ranchos[0] ?? null
      : isAuthenticated && session
        ? session.ranchos[0] ?? null
        : null;

  return {
    session: isAuthenticated ? session : null,
    isAuthenticated,
    isOnlineAuthenticated,
    isOfflineUnlocked,
    needsOnlineRevalidation:
      needsRevalFlag || offlineSnapshot.gateState === 'revalidation_required',
    offlineGateState: offlineSnapshot.gateState,
    offlineSnapshot,
    isExpired,
    hasRanch,
    activeRanchId: isAuthenticated ? (activeRanch?.idRancho ?? activeRanchId) : null,
    activeRanch,
    setActiveRanchId: (ranchId: string) => AuthService.setActiveRanchId(ranchId),
    lockSession: () => AuthService.lockNativeSession(),
    logoutAndRemoveLocalAccess: () => AuthService.logoutAndRemoveLocalAccess(),
    logout: () => AuthService.logout()
  };
}
