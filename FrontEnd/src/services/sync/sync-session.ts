import { PERSISTED_SESSION_META_KEY } from '../../lib/api';
import { readAuthSessionContext } from '../../lib/auth-session-context';
import { DatabaseManager } from '../../lib/database/db';
import { isValidGuid } from '../cattle.validation';

interface SyncSession {
  userId: string;
  ranchIds: string[];
  preferredRanchId?: string;
}

export function canSyncActiveAccount(): boolean {
  const userId = DatabaseManager.getActiveUserId();
  const session = readAuthSessionContext();
  // La base de cuenta puede estar abierta antes de terminar de autorizar la sesión.
  return session?.authMode !== 'offline-local' && (!userId || session?.idUsuario === userId);
}

function readStorage(storage: 'sessionStorage' | 'localStorage', key: string): string | null {
  try {
    return typeof window === 'undefined' ? null : window[storage]?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function readSyncSession(): SyncSession | null {
  const activeDbUser = DatabaseManager.getActiveUserId();
  const inMemory = readAuthSessionContext();
  // La sesión en memoria solo tiene autoridad si se abrió su base de cuenta.
  const activeSession = inMemory?.idUsuario === activeDbUser ? inMemory : null;
  const stored = [
    readStorage('sessionStorage', 'farmbovi_session_user'),
    readStorage('localStorage', PERSISTED_SESSION_META_KEY)
  ].map((raw): unknown => {
    try {
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });

  for (const candidate of [activeSession, ...stored]) {
    if (!candidate || typeof candidate !== 'object') continue;
    const session = candidate as {
      idUsuario?: unknown;
      ranchos?: Array<{ idRancho?: unknown }>;
      configuracion?: { ranchoPredeterminadoId?: string | null };
    };
    const userId = typeof session.idUsuario === 'string' ? session.idUsuario.trim() : '';
    if (!userId || (activeDbUser && activeDbUser !== userId)) continue;
    const ranchIds = Array.isArray(session.ranchos)
      ? [...new Set(session.ranchos.map((ranch) => (
          typeof ranch?.idRancho === 'string' ? ranch.idRancho.trim() : ''
        )).filter(isValidGuid))]
      : [];
    const preference = readStorage('localStorage', `farmbovi_active_ranch_${userId}`) ??
      session.configuracion?.ranchoPredeterminadoId;
    return {
      userId,
      ranchIds,
      preferredRanchId: preference && ranchIds.includes(preference) ? preference : undefined
    };
  }

  return null;
}
