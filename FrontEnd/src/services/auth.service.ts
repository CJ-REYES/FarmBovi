import {
  ApiError,
  PERSISTED_SESSION_META_KEY,
  authApi,
  notifyAuthenticatedSessionEstablished,
  ranchesApi,
  registerTokenRefreshHandler,
  registerUnauthorizedHandler,
  usuariosApi
} from '../lib/api';
import {
  AuthTokenStore,
  isTokenOrExpiryExpired
} from '../lib/auth-storage';
import { DatabaseManager, db, LocalDatabaseLockedError } from '../lib/database/db';
import {
  getOnlineDomainKey, linkOnlineDomainKey, LocalStorageKeyRecoveryError, requireSecureStorage
} from '../lib/security/domain-data-key';
import { setAuthSessionContext } from '../lib/auth-session-context';
import { MigrationService } from '../lib/database/migration-service';
import { CheckpointRepository } from '../lib/database/repositories/checkpoint.repository';
import { OutboxRepository } from '../lib/database/repositories/outbox.repository';
import { RanchRepository } from '../lib/database/repositories/ranch.repository';
import { SyncMetadataRepository } from '../lib/database/repositories/sync-metadata.repository';
import { sanitizeErrorForLog } from '../lib/security/log-sanitizer';
import type { LocalRanch } from '../lib/database/schema';
import {
  OfflineUnlockService,
  buildOfflineLocalSession,
  type OfflineUnlockOutcome
} from './offline-unlock.service';
import {
  DEFAULT_USER_CONFIG,
  type AuthSession,
  type ChangePasswordRequestDto,
  type LoginRanchoDto,
  type LoginResponseDto,
  type RegisterUserInput,
  type SessionInfoResponseDto,
  type UpdateProfileRequestDto,
  type UserConfig,
  type UsuarioResponseDto
} from '../types/auth';
import { ConnectivityService } from './connectivity.service';
import { SyncCrossTabLock } from './sync/sync-lock';
import { getOrCreateDeviceId } from './sync/sync-http.client';
import { SyncScheduler } from './sync/sync-scheduler';

const SESSION_STORAGE_KEY = 'farmbovi_session_user';
const SESSION_ACTIVITY_PREFIX = 'farmbovi_session_activity:';
const ACTIVE_RANCH_PREFIX = 'farmbovi_active_ranch_';
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_REFRESH_RETRY_MS = 60_000;
const REVOKED_OFFLINE_SESSION_CODES = new Set(['AUTH_ACCOUNT_INACTIVE', 'AUTH_DEVICE_REVOKED', 'AUTH_SESSION_REVOKED']);

type PersistedSessionMeta = Pick<AuthSession, 'expiraEn' | 'idUsuario'>;

type AuthListener = () => void;
const listeners = new Set<AuthListener>();
let expirationTimerId: ReturnType<typeof setTimeout> | null = null;
let bootstrapInFlight: { epoch: number; task: Promise<AuthSession | null> } | null = null;
let accountEpoch = 0;
let offlineRevalidationInFlight: {
  epoch: number;
  attempt: { retryAfterRecovery: boolean };
  task: Promise<boolean>;
} | null = null;
let serverLogout: Promise<unknown> | null = null;
let sessionRefreshInFlight: { token: string; task: Promise<boolean> } | null = null;
let refreshThrottle: { token: string; retryAt: number; error: ApiError } | null = null;
let downloadedLocalRanchIds = new Set<string>();
let needsOnlineRevalidationFlag = false;
let localStorageRecoveryMessage: string | null = null;

function normalizeUserConfig(raw?: Partial<UserConfig> | null): UserConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_USER_CONFIG };
  return {
    unidadPeso: raw.unidadPeso === 'lb' ? 'lb' : 'kg',
    diasAvisoAlertas:
      typeof raw.diasAvisoAlertas === 'number' &&
      raw.diasAvisoAlertas >= 1 &&
      raw.diasAvisoAlertas <= 90
        ? Math.round(raw.diasAvisoAlertas)
        : DEFAULT_USER_CONFIG.diasAvisoAlertas,
    sincronizacionAutomatica:
      typeof raw.sincronizacionAutomatica === 'boolean'
        ? raw.sincronizacionAutomatica
        : DEFAULT_USER_CONFIG.sincronizacionAutomatica,
    formatoFecha: raw.formatoFecha === 'yyyy-MM-dd' ? 'yyyy-MM-dd' : 'dd/MM/yyyy',
    ranchoPredeterminadoId:
      typeof raw.ranchoPredeterminadoId === 'string' && raw.ranchoPredeterminadoId.trim()
        ? raw.ranchoPredeterminadoId
        : null
  };
}

function clearPersistedMeta(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(PERSISTED_SESSION_META_KEY);
  } catch {
    // Ignorar si localStorage no está disponible
  }
}

function readPersistedMeta(): PersistedSessionMeta | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const rawMeta = window.localStorage.getItem(PERSISTED_SESSION_META_KEY);
    if (!rawMeta) return null;
    const parsed = JSON.parse(rawMeta) as Partial<PersistedSessionMeta>;
    if (
      typeof parsed.idUsuario !== 'string' ||
      typeof parsed.expiraEn !== 'string'
    ) {
      return null;
    }
    const expiresMs = Date.parse(parsed.expiraEn);
    if (!Number.isNaN(expiresMs) && expiresMs <= Date.now()) {
      clearPersistedMeta();
      return null;
    }
    return { expiraEn: parsed.expiraEn, idUsuario: parsed.idUsuario };
  } catch {
    return null;
  }
}

function readPersistedActiveRanchId(userId: string): string | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const val = window.localStorage.getItem(`${ACTIVE_RANCH_PREFIX}${userId}`);
    return val && val.trim().length > 0 ? val.trim() : null;
  } catch {
    return null;
  }
}

function writePersistedActiveRanchId(userId: string, ranchId: string | null): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const key = `${ACTIVE_RANCH_PREFIX}${userId}`;
    if (ranchId) {
      window.localStorage.setItem(key, ranchId);
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignorar si localStorage no está disponible
  }
}

function resolveValidActiveRanchId(
  session: AuthSession | null,
  candidateRanchId?: string | null
): string | null {
  if (!session || !Array.isArray(session.ranchos) || session.ranchos.length === 0) {
    return null;
  }
  const authorizedIds = new Set(session.ranchos.map((r) => r.idRancho));
  if (candidateRanchId && authorizedIds.has(candidateRanchId)) {
    return candidateRanchId;
  }
  const persisted = readPersistedActiveRanchId(session.idUsuario);
  if (persisted && authorizedIds.has(persisted)) {
    return persisted;
  }
  const configuredDefault = session.configuracion?.ranchoPredeterminadoId;
  if (configuredDefault && authorizedIds.has(configuredDefault)) {
    return configuredDefault;
  }
  return session.ranchos[0]?.idRancho ?? null;
}

function readStoredSession(): AuthSession | null {
  if (typeof window === 'undefined') return null;

  // 1. Sesión activa vía AuthTokenStore (memoria / sessionStorage / adaptador nativo)
  const storedToken = AuthTokenStore.getAccessToken();
  if (storedToken && window.sessionStorage) {
    try {
      const rawUser = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (rawUser) {
        const parsed = JSON.parse(rawUser) as Partial<AuthSession>;
        if (
          typeof parsed.idUsuario === 'string' &&
          typeof parsed.nombre === 'string' &&
          typeof parsed.expiraEn === 'string'
        ) {
          if (isTokenOrExpiryExpired(storedToken, parsed.expiraEn)) {
            AuthTokenStore.clearAccessToken();
            window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
            clearPersistedMeta();
            return null;
          }
          return {
            token: storedToken,
            authMode: 'bearer',
            expiraEn: parsed.expiraEn,
            idUsuario: parsed.idUsuario,
            nombre: parsed.nombre,
            correo: typeof parsed.correo === 'string' ? parsed.correo : '',
            ranchos: Array.isArray(parsed.ranchos) ? parsed.ranchos : [],
            fotoPerfilUrl: typeof parsed.fotoPerfilUrl === 'string' ? parsed.fotoPerfilUrl : null,
            configuracion: normalizeUserConfig(parsed.configuracion)
          };
        }
      }
    } catch {
      // Continuar con respaldo de metadatos persistentes
    }
  }

  // 2. Sesión persistida al reabrir la PWA / nueva pestaña (cookie HttpOnly + metadatos NO sensibles)
  const meta = readPersistedMeta();
  if (meta) {
    return {
      token: storedToken ?? '',
      authMode: storedToken ? 'bearer' : 'cookie',
      nombre: '',
      correo: '',
      ranchos: [],
      ...meta
    };
  }

  return null;
}

export function isSessionExpired(session: AuthSession | null): boolean {
  if (!session) return true;
  if (session.authMode === 'offline-local') {
    const expMs = Date.parse(session.expiraEn);
    return Number.isNaN(expMs) || expMs <= Date.now();
  }
  if (!session.token && session.authMode !== 'cookie') return true;
  return isTokenOrExpiryExpired(session.token, session.expiraEn);
}

function clearExpirationTimer(): void {
  if (expirationTimerId !== null) {
    clearTimeout(expirationTimerId);
    expirationTimerId = null;
  }
}

function refreshRetryDelay(error: ApiError): number {
  return Math.min(MAX_TIMEOUT_MS, Math.max(1_000, error.retryAfterMs ?? DEFAULT_REFRESH_RETRY_MS));
}

async function refreshExpiredSession(): Promise<boolean | null> {
  const sessionWhenRequested = currentSession;
  const token = AuthTokenStore.getRefreshToken();
  try {
    return await AuthService.tryRefreshSession();
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429) throw error;
    if (token && AuthTokenStore.getRefreshToken() === token && currentSession === sessionWhenRequested) {
      clearExpirationTimer();
      expirationTimerId = setTimeout(() => {
        expirationTimerId = null;
        if (AuthTokenStore.getRefreshToken() === token) {
          void AuthService.tryRefreshSession().catch(() => undefined);
        }
      }, refreshRetryDelay(error));
    }
    return null;
  }
}

function scheduleExpirationTimer(next: AuthSession | null): void {
  clearExpirationTimer();
  if (!next || typeof window === 'undefined') return;
  const expiresMs = Date.parse(next.expiraEn);
  if (Number.isNaN(expiresMs)) return;

  const remainingMs = expiresMs - Date.now();
  if (remainingMs <= 0) {
    if (next.authMode === 'offline-local') {
      void OfflineUnlockService.markRevalidationRequired(
        'Tu autorización de acceso offline ha caducado. Conéctate a Internet para revalidar.'
      ).catch((error) => console.error('No fue posible conservar el bloqueo local.', sanitizeErrorForLog(error)));
      AuthService.logout({ skipServerCall: true });
      return;
    }
    AuthService.logout({ skipServerCall: true });
    return;
  }

  const delay = Math.min(remainingMs + 250, MAX_TIMEOUT_MS);
  expirationTimerId = setTimeout(() => {
    expirationTimerId = null;
    if (currentSession && isSessionExpired(currentSession)) {
      if (currentSession.authMode === 'offline-local') {
        void OfflineUnlockService.markRevalidationRequired(
          'Tu autorización de acceso offline ha caducado. Conéctate a Internet para revalidar.'
        ).catch((error) => console.error('No fue posible conservar el bloqueo local.', sanitizeErrorForLog(error)));
        AuthService.logout({ skipServerCall: true });
        return;
      }
      if (
        (typeof navigator === 'undefined' || navigator.onLine) &&
        AuthTokenStore.getRefreshToken()
      ) {
        const expiredSession = currentSession;
        void refreshExpiredSession().then((renewed) => {
          if (renewed === false && currentSession === expiredSession) {
            AuthService.logout({ skipServerCall: true });
          }
        });
        return;
      }
      AuthService.logout({ skipServerCall: true });
    } else if (currentSession) {
      scheduleExpirationTimer(currentSession);
    }
  }, delay);
}

function persistSessionToStorage(next: AuthSession | null): void {
  if (typeof window === 'undefined') return;

  // INVARIANTE DE SEGURIDAD: el modo 'offline-local' NUNCA persiste en localStorage ni
  // sessionStorage ni escribe un token falso en AuthTokenStore; al reabrir la PWA
  // siempre debe pasar nuevamente por desbloqueo local (PIN/Passkey).
  if (next?.authMode === 'offline-local') {
    AuthTokenStore.clearAccessToken();
    return;
  }

  if (next && next.token) {
    AuthTokenStore.setAccessToken(next.token);
  } else if (!next) {
    AuthTokenStore.clearAccessToken();
  }

  // El JWT crudo reside únicamente en AuthTokenStore; no duplicar el secreto en `farmbovi_session_user`.
  if (window.sessionStorage) {
    try {
      if (next && next.token) {
        const sanitizedSession: PersistedSessionMeta = { idUsuario: next.idUsuario, expiraEn: next.expiraEn };
        window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(sanitizedSession));
      } else {
        window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
      }
    } catch {
      // Ignorar si sessionStorage no está disponible
    }
  }

  // Persistir ÚNICAMENTE metadatos no sensibles en localStorage en Web/PWA (nunca el JWT crudo).
  if (window.localStorage) {
    try {
      if (next) {
        const meta: PersistedSessionMeta = {
          expiraEn: next.expiraEn,
          idUsuario: next.idUsuario
        };
        window.localStorage.setItem(PERSISTED_SESSION_META_KEY, JSON.stringify(meta));
      } else {
        window.localStorage.removeItem(PERSISTED_SESSION_META_KEY);
      }
    } catch {
      // Ignorar si localStorage no está disponible
    }
  }
}

let currentSession: AuthSession | null = null;
let activeRanchId: string | null = null;

function notifyAuthListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      console.error('Error en suscriptor de autenticación:', sanitizeErrorForLog(err));
    }
  }
}

function emit(next: AuthSession | null, persist = true): void {
  const previousUserId = currentSession?.idUsuario ?? null;
  currentSession = next;
  setAuthSessionContext(next);
  if (next && next.authMode !== 'offline-local') {
    needsOnlineRevalidationFlag = false;
  }
  if (!next) {
    downloadedLocalRanchIds = new Set<string>();
    needsOnlineRevalidationFlag = false;
  }
  activeRanchId = resolveValidActiveRanchId(
    next,
    previousUserId && next?.idUsuario === previousUserId ? activeRanchId : null
  );
  if (next) {
    if (next.authMode !== 'offline-local') {
      notifyAuthenticatedSessionEstablished();
    }
    if (activeRanchId) {
      writePersistedActiveRanchId(next.idUsuario, activeRanchId);
    }
  }
  if (persist) persistSessionToStorage(next);
  scheduleExpirationTimer(next);
  notifyAuthListeners();
}

function closeAccountContext(persist = true): number {
  const epoch = ++accountEpoch;
  localStorageRecoveryMessage = null;
  AuthTokenStore.clearAllTokens();
  OfflineUnlockService.clearUnlockedAccountData();
  if (typeof window !== 'undefined') {
    try { window.sessionStorage.removeItem(SESSION_STORAGE_KEY); } catch { /* El contexto en memoria también se invalida. */ }
  }
  refreshThrottle = null;
  DatabaseManager.lockActiveDatabase();
  SyncScheduler.handleAuthSessionChanged({ userId: null, hasOnlineSession: false, authMode: null });
  emit(null, persist);
  return epoch;
}

function assertAccountEpoch(epoch: number): void {
  if (epoch !== accountEpoch) throw new LocalDatabaseLockedError();
}

function endServerSession(refreshToken: string | null): Promise<unknown> {
  const request = authApi.logout(refreshToken).catch(() => undefined).finally(() => {
    if (serverLogout === request) serverLogout = null;
  });
  serverLogout = request;
  return request;
}

async function prepareOnlineAccount(session: AuthSession, epoch: number, retainedKey?: CryptoKey | null): Promise<void> {
  assertAccountEpoch(epoch);
  const userId = session.idUsuario;
  try {
    const key = DatabaseManager.getDataKey(userId) ??
      await getOnlineDomainKey(userId, session.token || undefined, retainedKey ?? undefined, () => accountEpoch === epoch);
    assertAccountEpoch(epoch);
    const target = DatabaseManager.activateForUser(userId, key);
    await target.protectExistingRows();
    await MigrationService.importOwnedHistory(target, userId);
    await MigrationService.protectOwnedArchive(target, userId);
  } catch (error) {
    if (epoch === accountEpoch) {
      DatabaseManager.lockActiveDatabase();
      if (error instanceof LocalStorageKeyRecoveryError) {
        localStorageRecoveryMessage = error.message;
        notifyAuthListeners();
      }
    }
    throw error;
  }
  assertAccountEpoch(epoch);
  localStorageRecoveryMessage = null;
}

function buildSessionFromLoginResponse(
  res: LoginResponseDto,
  fallbackEmail: string
): AuthSession {
  return {
    token: res.token,
    authMode: 'bearer',
    expiraEn: res.expiraEn,
    idUsuario: res.idUsuario,
    nombre: res.nombre,
    correo: (res.correo || fallbackEmail).trim().toLowerCase(),
    ranchos: Array.isArray(res.ranchos) ? res.ranchos : [],
    fotoPerfilUrl: typeof res.fotoPerfilUrl === 'string' ? res.fotoPerfilUrl : null,
    configuracion: normalizeUserConfig(res.configuracion)
  };
}

function buildSessionFromServerInfo(info: SessionInfoResponseDto): AuthSession {
  const token = AuthTokenStore.getAccessToken() ?? '';
  return {
    token,
    authMode: token ? 'bearer' : 'cookie',
    expiraEn: info.expiraEn,
    idUsuario: info.idUsuario,
    nombre: info.nombre,
    correo: (info.correo || '').trim().toLowerCase(),
    ranchos: Array.isArray(info.ranchos) ? info.ranchos : [],
    fotoPerfilUrl: typeof info.fotoPerfilUrl === 'string' ? info.fotoPerfilUrl : null,
    configuracion: normalizeUserConfig(info.configuracion)
  };
}

function mergeProfileIntoSession(profile: UsuarioResponseDto): AuthSession | null {
  if (!currentSession) return null;
  const updated: AuthSession = {
    ...currentSession,
    nombre: profile.nombre,
    correo: profile.correo,
    fotoPerfilUrl: typeof profile.fotoPerfilUrl === 'string' ? profile.fotoPerfilUrl : null,
    configuracion: normalizeUserConfig(profile.configuracion)
  };
  emit(updated);
  return updated;
}

/**
 * Aísla la caché local de IndexedDB para el usuario autenticado actual:
 * - Elimina ranchos `synced` que ya no pertenecen a los ranchos autorizados del usuario
 *   (evita arrastrar ranchos de una cuenta anterior en el mismo navegador y disparar 403 en Pull).
 * - Si cambió de cuenta o se purgaron ranchos no autorizados, reinicia checkpoints de Pull
 *   y purga registros `synced` en caché de esos ranchos ajenos (conservando datos locales pendientes).
 */
async function reconcileLocalCacheForUser(
  authorizedRanches: readonly LoginRanchoDto[]
): Promise<void> {
  const authorizedIds = new Set(authorizedRanches.map((r) => r.idRancho));
  await db.transaction(
    'rw',
    [
      db.ranches,
      db.lots,
      db.pastures,
      db.cattle,
      db.weighings,
      db.healthRecords,
      db.treatments,
      db.feedingRecords,
      db.reproductionRecords,
      db.movements,
      db.genealogy,
      db.alerts,
      db.media,
      db.weighingAnalysisJobs,
      db.syncCheckpoints,
      db.syncMetadata,
      db.syncConflicts,
      db.outbox
    ],
    async () => {
      const cachedRanches = await db.ranches.toArray();
      const unauthorizedRanchIds = cachedRanches
        .filter((r) => r.syncStatus === 'synced' && !authorizedIds.has(r.id))
        .map((r) => r.id);

      if (unauthorizedRanchIds.length > 0) {
        await db.ranches.bulkDelete(unauthorizedRanchIds);
      }

      if (unauthorizedRanchIds.length > 0) {
        await db.syncCheckpoints.clear();
        await db.syncMetadata.clear();
        SyncCrossTabLock.releaseOwnedLocalLease();

        const unauthorizedSet = new Set(unauthorizedRanchIds);
        const cattleRanchLookup = new Map<string, string | undefined>();
        const allCattle = await db.cattle.toArray();
        for (const animal of allCattle) {
          cattleRanchLookup.set(animal.id, animal.ranchId);
        }

        const unconfirmedOutboxOps = await db.outbox
          .filter((op) => op.estado !== 'confirmed')
          .toArray();
        const protectedEntityKeys = new Set(
          unconfirmedOutboxOps.map((op) => `${op.entidad}:${op.idEntidad}`)
        );

        const shouldPruneRow = (
          entityName: string,
          row: {
            id: string;
            syncStatus: string;
            ranchId?: string | null;
            cattleId?: string | null;
          }
        ): boolean => {
          // Nunca perder datos locales pendientes, en conflicto, con error o con operaciones en Outbox
          if (row.syncStatus !== 'synced' || protectedEntityKeys.has(`${entityName}:${row.id}`)) {
            return false;
          }
          const effectiveRanchId =
            row.ranchId || (row.cattleId ? cattleRanchLookup.get(row.cattleId) : undefined);
          return Boolean(effectiveRanchId && unauthorizedSet.has(effectiveRanchId));
        };

        const [
          staleLots,
          stalePastures,
          staleCattle,
          staleWeighings,
          staleHealth,
          staleTreatments,
          staleFeeding,
          staleReproduction,
          staleMovements,
          staleGenealogy,
          staleAlerts,
          staleMedia,
          staleJobs
        ] = await Promise.all([
          db.lots.filter((x) => shouldPruneRow('lots', x)).primaryKeys(),
          db.pastures.filter((x) => shouldPruneRow('pastures', x)).primaryKeys(),
          db.cattle.filter((x) => shouldPruneRow('cattle', x)).primaryKeys(),
          db.weighings.filter((x) => shouldPruneRow('weighings', x)).primaryKeys(),
          db.healthRecords.filter((x) => shouldPruneRow('healthRecords', x)).primaryKeys(),
          db.treatments.filter((x) => shouldPruneRow('treatments', x)).primaryKeys(),
          db.feedingRecords.filter((x) => shouldPruneRow('feedingRecords', x)).primaryKeys(),
          db.reproductionRecords.filter((x) => shouldPruneRow('reproductionRecords', x)).primaryKeys(),
          db.movements.filter((x) => shouldPruneRow('movements', x)).primaryKeys(),
          db.genealogy.filter((x) => shouldPruneRow('genealogy', x)).primaryKeys(),
          db.alerts.filter((x) => shouldPruneRow('alerts', x)).primaryKeys(),
          db.media.filter((x) => shouldPruneRow('media', x)).primaryKeys(),
          db.weighingAnalysisJobs
            .filter(
              (j) =>
                (j.estado === 'confirmado' || j.estado === 'cancelado') &&
                Boolean(j.ranchId && unauthorizedSet.has(j.ranchId))
            )
            .primaryKeys()
        ]);

        if (staleLots.length > 0) await db.lots.bulkDelete(staleLots);
        if (stalePastures.length > 0) await db.pastures.bulkDelete(stalePastures);
        if (staleCattle.length > 0) await db.cattle.bulkDelete(staleCattle);
        if (staleWeighings.length > 0) await db.weighings.bulkDelete(staleWeighings);
        if (staleHealth.length > 0) await db.healthRecords.bulkDelete(staleHealth);
        if (staleTreatments.length > 0) await db.treatments.bulkDelete(staleTreatments);
        if (staleFeeding.length > 0) await db.feedingRecords.bulkDelete(staleFeeding);
        if (staleReproduction.length > 0) await db.reproductionRecords.bulkDelete(staleReproduction);
        if (staleMovements.length > 0) await db.movements.bulkDelete(staleMovements);
        if (staleGenealogy.length > 0) await db.genealogy.bulkDelete(staleGenealogy);
        if (staleAlerts.length > 0) await db.alerts.bulkDelete(staleAlerts);
        if (staleMedia.length > 0) await db.media.bulkDelete(staleMedia);
        if (staleJobs.length > 0) await db.weighingAnalysisJobs.bulkDelete(staleJobs);

      }
    }
  );
}

/**
 * Aplica la revocación de membresías sobre ranchos cuando el servidor confirma que el usuario
 * ya no tiene permisos sobre ellos:
 * - Limpia checkpoints de los ranchos revocados.
 * - Marca operaciones Outbox no confirmadas del mismo usuario sobre esos ranchos como
 *   `FORBIDDEN` (`requiereIntervencion: true`) SIN borrar datos locales.
 * - Registra evento de auditoría local `RANCH_MEMBERSHIP_REVOKED`.
 */
async function applyRevokedRanchMemberships(
  userId: string,
  revokedRanchIds: readonly string[]
): Promise<number> {
  const isCurrent = DatabaseManager.captureContext();
  const revokedSet = new Set(revokedRanchIds.filter((id) => id && id.trim().length > 0));
  if (revokedSet.size === 0 || DatabaseManager.isLocked()) {
    return 0;
  }

  for (const ranchId of revokedSet) {
    if (!isCurrent()) return 0;
    await CheckpointRepository.clearForRanch(ranchId).catch(() => undefined);
  }

  const unconfirmed = await OutboxRepository.getUnconfirmedOrdered().catch(() => []);
  let flaggedCount = 0;
  for (const op of unconfirmed) {
    if (!isCurrent()) return flaggedCount;
    if (op.idUsuario && op.idUsuario !== userId) {
      continue;
    }
    const opRanchId = op.idRancho ?? (op.entidad === 'ranches' ? op.idEntidad : null);
    if (!opRanchId || !revokedSet.has(opRanchId)) {
      continue;
    }
    const message =
      'Perdiste permisos o membresía sobre este rancho. Tus cambios locales siguen resguardados en este dispositivo hasta que recuperes acceso o decidas descartarlos.';
    await OutboxRepository.markInterventionRequired({
      idOperacion: op.idOperacion,
      categoriaError: 'FORBIDDEN',
      codigoHttp: 403,
      mensaje: message
    });
    if (!isCurrent()) return flaggedCount;
    await SyncMetadataRepository.recordError(op.entidad, {
      phase: 'push',
      message,
      code: 403,
      category: 'FORBIDDEN',
      idOperacion: op.idOperacion,
      ranchId: opRanchId
    });
    flaggedCount++;
  }

  await OfflineUnlockService.recordSecurityEvent(
    'RANCH_MEMBERSHIP_REVOKED',
    `Membresía revocada para ${revokedSet.size} rancho(s); ${flaggedCount} operación(es) local(es) marcadas como FORBIDDEN sin pérdida de datos.`,
    userId
  ).catch(() => undefined);

  return flaggedCount;
}

async function hydrateRanchesToIndexedDb(ranchos: LoginRanchoDto[], userId: string): Promise<void> {
  const isCurrent = DatabaseManager.captureContext();
  const authorizedIds = new Set(ranchos.map((r) => r.idRancho));
  const existingRanches = await db.ranches.toArray();
  if (!isCurrent()) throw new LocalDatabaseLockedError();
  const revoked = existingRanches.filter((r) => r.syncStatus === 'synced' && !authorizedIds.has(r.id));
  await reconcileLocalCacheForUser(ranchos);
  if (!isCurrent()) throw new LocalDatabaseLockedError();
  if (revoked.length > 0) {
    await applyRevokedRanchMemberships(userId, revoked.map((r) => r.id));
    if (!isCurrent()) throw new LocalDatabaseLockedError();
  }
  if (ranchos.length === 0) return;
  const now = new Date().toISOString();
  const existingMap = new Map((await db.ranches.toArray()).map((r) => [r.id, r]));
  if (!isCurrent()) throw new LocalDatabaseLockedError();
  const itemsToHydrate: LocalRanch[] = ranchos.map((r) => {
    const existing = existingMap.get(r.idRancho);
    return {
      id: r.idRancho,
      remoteId: r.idRancho,
      ranchId: r.idRancho,
      nombre: r.nombre,
      ubicacionGeneral: existing?.ubicacionGeneral || 'Registrado en servidor',
      estado: existing?.estado || 'Activo',
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: existing?.serverVersion ?? 1,
      deletedAt: null
    };
  });
  await RanchRepository.upsertFromServer(itemsToHydrate);
}

export function getUserInitials(nombre?: string | null): string {
  if (!nombre || !nombre.trim()) return 'FB';
  const parts = nombre.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export interface LoginFlowResult {
  session: AuthSession;
  hasRanch: boolean;
}

export interface RegisterUserResult {
  ok: boolean;
  requiresAdminAuth?: boolean;
  correo?: string;
  message: string;
  session?: AuthSession;
  hasRanch?: boolean;
}

// Un fallo transitorio permite un reintento si la recuperación se confirmó durante la consulta.
async function revalidateOfflineSession(
  offlineSession: AuthSession,
  isCurrent: () => boolean
): Promise<boolean | null> {
  const knownRanchIds = offlineSession.ranchos.map((r) => r.idRancho);

  try {
    let info: SessionInfoResponseDto | null = null;
    let revokedRanches: string[] = [];

    // Intentar primero el endpoint oficial de revalidación de permisos y ranchos
    try {
      const reval = await authApi.revalidate({
        ranchosConocidosCliente: knownRanchIds
      });
      if (!isCurrent()) return false;

      if (reval && typeof reval.autorizado === 'boolean') {
        if (!reval.autorizado || !reval.permitirSincronizacion) {
          AuthTokenStore.clearAccessToken();
          needsOnlineRevalidationFlag = true;
          await OfflineUnlockService.recordSecurityEvent(
            'ONLINE_REVALIDATION_DENIED',
            `El servidor denegó la revalidación de la sesión (${reval.estadoSesion}/${reval.estadoDispositivo}). El Outbox local permanece intacto.`,
            offlineSession.idUsuario
          );
          if (isCurrent()) notifyAuthListeners();
          return false;
        }
        if (reval.idUsuario !== offlineSession.idUsuario) {
          AuthTokenStore.clearAccessToken();
          needsOnlineRevalidationFlag = true;
          await OfflineUnlockService.recordSecurityEvent(
            'ONLINE_REVALIDATION_USER_MISMATCH',
            'La sesión del servidor no corresponde a la cuenta desbloqueada localmente; se exige login online.',
            offlineSession.idUsuario
          );
          if (isCurrent()) notifyAuthListeners();
          return false;
        }
        revokedRanches = Array.isArray(reval.ranchosRevocados) ? reval.ranchosRevocados : [];
        info = {
          expiraEn: reval.expiraEn ?? offlineSession.expiraEn,
          idUsuario: reval.idUsuario,
          nombre: reval.nombre,
          correo: reval.correo,
          ranchos: Array.isArray(reval.ranchos) ? reval.ranchos : [],
          fotoPerfilUrl: offlineSession.fotoPerfilUrl ?? null,
          configuracion: offlineSession.configuracion
        };
      }
    } catch (revalErr) {
      if (!isCurrent()) return false;
      if (revalErr instanceof ApiError && (revalErr.status === 401 || revalErr.status === 403)) {
        throw revalErr;
      }
      // Fallback compatible hacia GET /api/auth/session si el entorno/test solo expone /session
    }

    if (!info) {
      info = await authApi.getSession();
    }
    if (!isCurrent()) return false;

    if (info.idUsuario !== offlineSession.idUsuario) {
      AuthTokenStore.clearAccessToken();
      needsOnlineRevalidationFlag = true;
      await OfflineUnlockService.recordSecurityEvent(
        'ONLINE_REVALIDATION_USER_MISMATCH',
        'La sesión del servidor no corresponde a la cuenta desbloqueada localmente; se exige login online.',
        offlineSession.idUsuario
      );
      if (isCurrent()) notifyAuthListeners();
      return false;
    }

    const refreshed = buildSessionFromServerInfo(info);
    const key = DatabaseManager.getDataKey(refreshed.idUsuario);
    if (!key) return false;
    await linkOnlineDomainKey(refreshed.idUsuario, key, isCurrent);
    if (!isCurrent()) return false;
    await hydrateRanchesToIndexedDb(refreshed.ranchos, refreshed.idUsuario);
    if (!isCurrent()) return false;
    if (revokedRanches.length > 0) {
      await applyRevokedRanchMemberships(refreshed.idUsuario, revokedRanches);
    }
    if (!isCurrent()) return false;
    await AuthService.refreshDownloadedRanchIds();
    if (!isCurrent()) return false;
    await OfflineUnlockService.refreshOnlineAuthorization(refreshed);
    if (!isCurrent()) return false;
    emit(refreshed);
    if (currentSession !== refreshed) return false;
    SyncScheduler.handleAuthSessionChanged({
      userId: refreshed.idUsuario,
      hasOnlineSession: true,
      authMode: refreshed.authMode,
      triggerSyncIfOnline: true
    });
    return true;
  } catch (err) {
    if (isCurrent() && err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      if (err.errorCode && REVOKED_OFFLINE_SESSION_CODES.has(err.errorCode)) {
        const revoked = OfflineUnlockService.markRevalidationRequired(
          'El servidor revocó la autorización de acceso de este dispositivo.', offlineSession.idUsuario
        );
        closeAccountContext();
        await revoked;
        return false;
      }
      AuthTokenStore.clearAccessToken();
      needsOnlineRevalidationFlag = true;
      await OfflineUnlockService.recordSecurityEvent(
        'ONLINE_REVALIDATION_REQUIRED',
        `Se requiere inicio de sesión online para sincronizar (HTTP ${err.status}). El Outbox local permanece intacto.`,
        offlineSession.idUsuario
      );
      if (isCurrent()) notifyAuthListeners();
      return false;
    }
    return isCurrent() ? null : false;
  }
}

export const AuthService = {
  subscribe(listener: AuthListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  getSnapshot(): AuthSession | null {
    return currentSession;
  },

  getLocalStorageRecoveryMessage(): string | null {
    return localStorageRecoveryMessage;
  },

  getLastActivityAt(userId: string): number | null {
    try {
      const value = Number(window.sessionStorage.getItem(`${SESSION_ACTIVITY_PREFIX}${userId}`));
      return Number.isFinite(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  },

  rememberLastActivityAt(userId: string, timestamp: number): void {
    try {
      window.sessionStorage.setItem(`${SESSION_ACTIVITY_PREFIX}${userId}`, String(timestamp));
    } catch {
      // El temporizador permanece activo en memoria si el navegador bloquea sessionStorage.
    }
  },

  getActiveRanchId(): string | null {
    return activeRanchId;
  },

  isOnlineAuthenticated(): boolean {
    return Boolean(
      currentSession &&
        currentSession.authMode !== 'offline-local' &&
        !isSessionExpired(currentSession)
    );
  },

  isOfflineUnlocked(): boolean {
    return Boolean(
      currentSession &&
        currentSession.authMode === 'offline-local' &&
        !isSessionExpired(currentSession)
    );
  },

  needsOnlineRevalidation(): boolean {
    return needsOnlineRevalidationFlag;
  },

  canAccessRanchLocally(ranchId: string): boolean {
    if (!currentSession) return false;
    const trimmed = ranchId.trim();
    const isAuthorized = currentSession.ranchos.some((r) => r.idRancho === trimmed);
    if (!isAuthorized) return false;
    if (currentSession.authMode === 'offline-local') {
      return downloadedLocalRanchIds.has(trimmed);
    }
    return true;
  },

  async refreshDownloadedRanchIds(): Promise<Set<string>> {
    const isCurrent = DatabaseManager.captureContext();
    try {
      const rows = await db.ranches.toArray();
      if (!isCurrent()) return new Set();
      downloadedLocalRanchIds = new Set(
        rows.filter((r) => !r.deletedAt).map((r) => r.id)
      );
    } catch {
      if (isCurrent()) downloadedLocalRanchIds = new Set<string>();
    }
    return new Set(downloadedLocalRanchIds);
  },

  getAuthorizedRanchIds(): string[] {
    if (!currentSession || !Array.isArray(currentSession.ranchos)) {
      return [];
    }
    return currentSession.ranchos.map((r) => r.idRancho);
  },

  getPreferredRanchId(): string | null {
    if (!currentSession) return null;
    if (activeRanchId && this.canAccessRanchLocally(activeRanchId)) {
      return activeRanchId;
    }
    const configured = currentSession.configuracion?.ranchoPredeterminadoId ?? null;
    if (configured && this.canAccessRanchLocally(configured)) {
      return configured;
    }
    if (currentSession.authMode === 'offline-local') {
      const firstDownloaded = currentSession.ranchos.find((r) =>
        downloadedLocalRanchIds.has(r.idRancho)
      );
      return firstDownloaded?.idRancho ?? null;
    }
    return currentSession.ranchos[0]?.idRancho ?? null;
  },

  /**
   * Cambia el rancho activo en cliente validando estrictamente:
   * 1. Que pertenezca a los ranchos autorizados devueltos por el Backend para la sesión vigente.
   * 2. En modo offline local, que además exista descargado localmente en la base aislada de esta cuenta.
   */
  setActiveRanchId(ranchId: string): boolean {
    if (!currentSession) return false;
    const trimmed = ranchId.trim();
    const isAuthorized = currentSession.ranchos.some((r) => r.idRancho === trimmed);
    if (!isAuthorized) {
      void OfflineUnlockService.recordSecurityEvent(
        'UNAUTHORIZED_RANCH_BLOCKED',
        `Intento bloqueado de cambiar a rancho no autorizado (${trimmed}).`,
        currentSession.idUsuario
      );
      return false;
    }
    if (currentSession.authMode === 'offline-local' && !downloadedLocalRanchIds.has(trimmed)) {
      void OfflineUnlockService.recordSecurityEvent(
        'OFFLINE_RANCH_NOT_DOWNLOADED',
        `Intento bloqueado en modo offline de cambiar a rancho sin datos descargados (${trimmed}).`,
        currentSession.idUsuario
      );
      return false;
    }
    if (activeRanchId === trimmed) {
      return true;
    }
    activeRanchId = trimmed;
    writePersistedActiveRanchId(currentSession.idUsuario, trimmed);
    notifyAuthListeners();
    void SyncScheduler.refreshState();
    return true;
  },

  /**
   * Desbloquea acceso LOCAL offline en la app instalada usando PIN verificado en Rust.
   * Nunca crea ni simula un JWT; abre exclusivamente la base aislada del usuario y sus
   * ranchos autorizados descargados localmente.
   */
  async unlockOfflineWithPin(pin: string, userId?: string): Promise<OfflineUnlockOutcome> {
    const epoch = closeAccountContext(false);
    const outcome = await OfflineUnlockService.unlockWithPin(pin, userId, () => accountEpoch === epoch);
    if (accountEpoch === epoch && outcome.unlocked && outcome.account) {
      await this.activateOfflineUnlockedAccount(outcome.account);
    }
    return outcome;
  },

  /**
   * Desbloquea acceso LOCAL offline en la PWA mediante Passkey / WebAuthn verificada
   * criptográficamente con Web Crypto API (nunca genera un JWT).
   */
  async unlockOfflineWithPasskey(userId?: string): Promise<OfflineUnlockOutcome> {
    const epoch = closeAccountContext(false);
    const outcome = await OfflineUnlockService.unlockWithPasskey(userId, () => accountEpoch === epoch);
    if (accountEpoch === epoch && outcome.unlocked && outcome.account) {
      await this.activateOfflineUnlockedAccount(outcome.account);
    }
    return outcome;
  },

  /** Alias compatible para llamadas existentes. */
  async unlockOfflineWithBiometric(userId?: string): Promise<OfflineUnlockOutcome> {
    return await this.unlockOfflineWithPasskey(userId);
  },

  async activateOfflineUnlockedAccount(
    account: NonNullable<OfflineUnlockOutcome['account']>
  ): Promise<AuthSession> {
    AuthTokenStore.clearAccessToken();
    if (!DatabaseManager.getDataKey(account.userId)) throw new LocalDatabaseLockedError();
    const epoch = accountEpoch;
    const localSession = buildOfflineLocalSession(account);
    const downloaded = await this.refreshDownloadedRanchIds();

    assertAccountEpoch(epoch);
    // Elegir únicamente un rancho autorizado QUE además esté descargado localmente
    const downloadedAuthorized = localSession.ranchos.filter((r) => downloaded.has(r.idRancho));
    const persisted = readPersistedActiveRanchId(localSession.idUsuario);
    const preferred =
      (persisted && downloaded.has(persisted) && localSession.ranchos.some((r) => r.idRancho === persisted)
        ? persisted
        : null) ??
      (localSession.configuracion?.ranchoPredeterminadoId &&
      downloaded.has(localSession.configuracion.ranchoPredeterminadoId)
        ? localSession.configuracion.ranchoPredeterminadoId
        : null) ??
      downloadedAuthorized[0]?.idRancho ??
      null;

    currentSession = localSession;
    setAuthSessionContext(localSession);
    activeRanchId = preferred;
    this.rememberLastActivityAt(localSession.idUsuario, Date.now());
    needsOnlineRevalidationFlag =
      typeof navigator !== 'undefined' && navigator.onLine;
    if (activeRanchId) {
      writePersistedActiveRanchId(localSession.idUsuario, activeRanchId);
    }
    scheduleExpirationTimer(localSession);
    notifyAuthListeners();
    SyncScheduler.handleAuthSessionChanged({
      userId: localSession.idUsuario,
      hasOnlineSession: false,
      authMode: 'offline-local',
      triggerSyncIfOnline: false
    });

    // Si ya hay conectividad real al desbloquear, intentar revalidación silenciosa con el backend
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      void this.revalidateOfflineSessionOnline();
    }

    return localSession;
  },

  /**
   * Al recuperar conectividad desde una sesión PWA desbloqueada offline:
   * - Consulta autorización real en backend (`POST /api/auth/revalidate` con respaldo `GET /api/auth/session`).
   * - Verifica que el usuario, dispositivo, sesión y membresías sobre ranchos sigan vigentes.
   * - Si algún rancho fue revocado, marca las operaciones pendientes de ese rancho como `FORBIDDEN` sin borrarlas.
   * - Si el servidor rechaza (401/403 o `autorizado: false`), exige login online conservando intacto el Outbox.
   */
  revalidateOfflineSessionOnline(recovered = false): Promise<boolean> {
    const session = currentSession;
    if (session?.authMode !== 'offline-local' || globalThis.navigator?.onLine === false) {
      return Promise.resolve(false);
    }

    const epoch = accountEpoch;
    if (offlineRevalidationInFlight?.epoch === epoch) {
      offlineRevalidationInFlight.attempt.retryAfterRecovery ||= recovered;
      return offlineRevalidationInFlight.task;
    }

    const isCurrent = () => accountEpoch === epoch && currentSession?.authMode === 'offline-local';
    const attempt = { retryAfterRecovery: false };
    const task = (async () => {
      const result = await revalidateOfflineSession(session, isCurrent);
      if (result === null && attempt.retryAfterRecovery && isCurrent()) {
        return (await revalidateOfflineSession(session, isCurrent)) === true;
      }
      return result === true;
    })().finally(() => {
      if (offlineRevalidationInFlight?.task === task) offlineRevalidationInFlight = null;
    });

    offlineRevalidationInFlight = { epoch, attempt, task };
    return task;
  },

  /**
   * Bloquea la sesión local de la PWA sin destruir datos ni operaciones pendientes en Outbox.
   */
  async lockNativeSession(): Promise<void> {
    const prevUserId = currentSession?.idUsuario;
    const locking = OfflineUnlockService.lockSession(prevUserId);
    closeAccountContext();
    await locking;
  },

  async switchNativeAccount(targetUserId: string): Promise<void> {
    closeAccountContext();
    await OfflineUnlockService.switchActiveAccount(targetUserId);
  },

  reloadFromSessionStorage(): AuthSession | null {
    const next = readStoredSession();
    if (next) DatabaseManager.activateForUser(next.idUsuario);
    emit(next);
    return next;
  },

  /**
   * Hidrata y valida la sesión persistida al arrancar la PWA:
   * - Si el usuario reabre la app offline, conserva la sesión local vigente hasta `expiraEn`.
   * - Si está online, verifica `GET /api/auth/session` usando la cookie HttpOnly (o Bearer)
   *   para refrescar ranchos, foto y expiración real, cerrando sesión si el backend devuelve 401.
   */
  async bootstrapSession(): Promise<AuthSession | null> {
    const epoch = accountEpoch;
    if (bootstrapInFlight?.epoch === epoch) return await bootstrapInFlight.task;

    const task = (async () => {
      let local = readStoredSession();
      if (local && await OfflineUnlockService.isLocalSessionLocked(local.idUsuario)) {
        if (epoch === accountEpoch) closeAccountContext(false);
        await OfflineUnlockService.initialize(false);
        return null;
      }
      if (epoch !== accountEpoch) return null;

      // Si el JWT expiró localmente pero hay red y refresh token, intentar renovación segura antes de cerrar sesión
      if (
        (!local || isSessionExpired(local)) &&
        (typeof navigator === 'undefined' || navigator.onLine) &&
        AuthTokenStore.getRefreshToken()
      ) {
        const renewed = await refreshExpiredSession();
        if (renewed === null) {
          return null;
        }
        if (renewed && currentSession) {
          local = currentSession;
        }
      }

      if (epoch !== accountEpoch) return null;
      if (!local) {
        if (currentSession !== null) emit(null);
        await OfflineUnlockService.initialize(false);
        return null;
      }

      if (isSessionExpired(local)) {
        this.logout({ skipServerCall: true });
        await OfflineUnlockService.initialize(false);
        return null;
      }

      if (epoch !== accountEpoch) return null;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await OfflineUnlockService.initialize(false);
        return null;
      }

      try {
        const info = await authApi.getSession();
        assertAccountEpoch(epoch);
        if (info.idUsuario !== local.idUsuario && local.authMode === 'bearer') {
          this.logout({ skipServerCall: true });
          return null;
        }
        const refreshed = buildSessionFromServerInfo(info);
        if (await OfflineUnlockService.isLocalSessionLocked(refreshed.idUsuario)) {
          if (epoch === accountEpoch) closeAccountContext(false);
          await OfflineUnlockService.initialize(false);
          return null;
        }
        await prepareOnlineAccount(refreshed, epoch);
        await hydrateRanchesToIndexedDb(refreshed.ranchos, refreshed.idUsuario);
        assertAccountEpoch(epoch);
        await this.refreshDownloadedRanchIds();
        await OfflineUnlockService.initialize(true);
        assertAccountEpoch(epoch);
        await OfflineUnlockService.refreshOnlineAuthorization(refreshed);
        assertAccountEpoch(epoch);
        emit(refreshed);
        SyncScheduler.handleAuthSessionChanged({
          userId: refreshed.idUsuario,
          hasOnlineSession: true,
          authMode: refreshed.authMode,
          triggerSyncIfOnline: false
        });
        return refreshed;
      } catch (err) {
        if (epoch !== accountEpoch) return null;
        if (err instanceof ApiError && err.status === 401) {
          this.logout({ skipServerCall: true });
          await OfflineUnlockService.initialize(false);
          return null;
        }
        await OfflineUnlockService.initialize(Boolean(currentSession));
        return currentSession;
      }
    })();
    bootstrapInFlight = { epoch, task };
    try {
      return await task;
    } finally {
      if (bootstrapInFlight?.task === task) bootstrapInFlight = null;
    }
  },

  /**
   * Sincroniza inicio/cierre de sesión entre múltiples pestañas abiertas de la PWA,
   * revalida política offline al volver a primer plano y dispara revalidación
   * contra el backend al recuperar conectividad.
   */
  startLifecycleListeners(): () => void {
    if (typeof window === 'undefined') return () => undefined;

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== PERSISTED_SESSION_META_KEY) return;
      const shared = event.newValue ? readPersistedMeta() : null;
      if (currentSession?.idUsuario && shared?.idUsuario === currentSession.idUsuario) return;
      closeAccountContext(false);
      if (shared && navigator.onLine) {
        void this.bootstrapSession().catch(() => null);
      }
    };

    const handleVisibility = () => {
      const session = currentSession;
      if (document.visibilityState !== 'visible' || !session) return;
      void (async () => {
        const locked = await OfflineUnlockService.isLocalSessionLocked(session.idUsuario);
        if (currentSession !== session) return;
        if (locked || isSessionExpired(session)) {
          this.logout({ skipServerCall: true });
        } else if (session.authMode === 'offline-local') {
          const status = await OfflineUnlockService.refreshStatus(false);
          if (currentSession === session && status.gateState === 'revalidation_required') {
            this.logout({ skipServerCall: true });
          }
        }
      })().catch(() => {
        if (currentSession === session) this.logout({ skipServerCall: true });
      });
    };

    const handleOnline = () => {
      if (currentSession?.authMode === 'offline-local') {
        void this.revalidateOfflineSessionOnline();
      }
    };

    const handleFocus = () => {
      if (document.visibilityState === 'visible' && ConnectivityService.getLastResult()?.backendReachable) {
        handleOnline();
      }
    };

    const unsubscribeConnectivity = ConnectivityService.subscribe(({ backendReachable }) => {
      if (backendReachable && currentSession?.authMode === 'offline-local') {
        void this.revalidateOfflineSessionOnline(true);
      }
    });
    window.addEventListener('storage', handleStorage);
    window.addEventListener('online', handleOnline);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      unsubscribeConnectivity();
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  },

  appendRanchToSession(ranch: LoginRanchoDto): void {
    if (!currentSession) return;
    const exists = currentSession.ranchos.some((r) => r.idRancho === ranch.idRancho);
    const nextRanchos = exists
      ? currentSession.ranchos.map((r) => (r.idRancho === ranch.idRancho ? ranch : r))
      : [...currentSession.ranchos, ranch];
    emit({ ...currentSession, ranchos: nextRanchos });
  },

  async verifyHasRanchFromBackend(): Promise<boolean> {
    if (!currentSession || (!currentSession.token && currentSession.authMode !== 'cookie')) {
      return false;
    }
    if (isSessionExpired(currentSession)) {
      this.logout({ skipServerCall: true });
      return false;
    }
    const isCurrent = DatabaseManager.captureContext();
    try {
      const fullRanches = await ranchesApi.list(false);
      if (!isCurrent()) return false;
      const now = new Date().toISOString();
      if (fullRanches.length > 0) {
        await RanchRepository.upsertFromServer(
          fullRanches.map((r) => ({
            id: r.idRancho,
            remoteId: r.idRancho,
            ranchId: r.idRancho,
            nombre: r.nombre,
            ubicacionGeneral: r.ubicacionGeneral,
            estado: r.estado,
            createdAt: r.creadoEn || now,
            updatedAt: now,
            syncStatus: 'synced',
            serverVersion: r.versionRegistro ?? 1,
            deletedAt: r.eliminadoEn ?? null
          }))
        );
      }

      if (!currentSession || !isCurrent()) return false;

      const roleByRanch = new Map(currentSession.ranchos.map((r) => [r.idRancho, r.rol]));
      const syncedList: LoginRanchoDto[] = fullRanches.flatMap((r) => {
        const rol = roleByRanch.get(r.idRancho);
        return rol ? [{ idRancho: r.idRancho, nombre: r.nombre, rol }] : [];
      });
      await reconcileLocalCacheForUser(syncedList);
      if (!currentSession || !isCurrent()) return false;
      emit({ ...currentSession, ranchos: syncedList });
      return syncedList.length > 0;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        return false;
      }
      if (!currentSession || !isCurrent()) return false;
      emit(currentSession);
      return currentSession.ranchos.length > 0;
    }
  },

  /**
   * Inicia sesión contra `POST /api/auth/login` delegando todas las validaciones al Backend.
   */
  async login(correo: string, contrasena: string): Promise<LoginFlowResult> {
    requireSecureStorage();
    const cleanEmail = correo.trim().toLowerCase();
    const idDispositivo = getOrCreateDeviceId();
    const priorUserId = currentSession?.idUsuario;
    const priorKey = priorUserId ? DatabaseManager.getDataKey(priorUserId) : null;

    const epoch = closeAccountContext();
    if (serverLogout) await serverLogout;
    assertAccountEpoch(epoch);
    const res = await authApi.login({ correo: cleanEmail, contrasena, idDispositivo });
    const session = buildSessionFromLoginResponse(res, cleanEmail);
    await prepareOnlineAccount(session, epoch, session.idUsuario === priorUserId ? priorKey : null);
    await hydrateRanchesToIndexedDb(session.ranchos, session.idUsuario);
    assertAccountEpoch(epoch);
    await OfflineUnlockService.clearLocalSessionLock(session.idUsuario);
    assertAccountEpoch(epoch);
    this.rememberLastActivityAt(session.idUsuario, Date.now());
    AuthTokenStore.setRefreshToken(res.refreshToken ?? null);
    emit(session);

    const hasRanch = await this.verifyHasRanchFromBackend();
    assertAccountEpoch(epoch);
    await this.refreshDownloadedRanchIds();
    assertAccountEpoch(epoch);

    await OfflineUnlockService.refreshOnlineAuthorization(currentSession ?? session).catch(
      () => null
    );

    assertAccountEpoch(epoch);
    const effectiveSession = currentSession ?? session;
    SyncScheduler.handleAuthSessionChanged({
      userId: effectiveSession.idUsuario,
      hasOnlineSession: true,
      authMode: effectiveSession.authMode,
      triggerSyncIfOnline: true
    });

    return {
      session: effectiveSession,
      hasRanch
    };
  },

  /**
   * Registro público de cuenta contra `POST /api/auth/register` (`[AllowAnonymous]` en Backend).
   * Crea el usuario sin iniciar sesión automáticamente para que el usuario ingrese desde Iniciar Sesión.
   */
  async registerUser(input: RegisterUserInput): Promise<RegisterUserResult> {
    requireSecureStorage();
    const cleanEmail = input.correo.trim().toLowerCase();
    const res = await authApi.register({
      nombre: input.nombre.trim(),
      correo: cleanEmail,
      contrasena: input.contrasena
    });

    const registeredEmail = (res.correo || cleanEmail).trim().toLowerCase();
    return {
      ok: true,
      correo: registeredEmail,
      hasRanch: false,
      message: `Cuenta creada correctamente (${registeredEmail}). Ahora inicia sesión con tu correo y contraseña.`
    };
  },

  async refreshProfile(): Promise<UsuarioResponseDto> {
    const profile = await usuariosApi.getMe();
    mergeProfileIntoSession(profile);
    return profile;
  },

  async updateProfile(input: UpdateProfileRequestDto): Promise<UsuarioResponseDto> {
    const profile = await usuariosApi.updateMe(input);
    mergeProfileIntoSession(profile);
    return profile;
  },

  async changePassword(input: ChangePasswordRequestDto): Promise<string> {
    const res = await usuariosApi.changeMyPassword(input);
    return res.mensaje || 'Contraseña actualizada correctamente.';
  },

  async updateConfig(input: UserConfig): Promise<UsuarioResponseDto> {
    const previousDefaultRanch = currentSession?.configuracion?.ranchoPredeterminadoId ?? null;
    const profile = await usuariosApi.updateMyConfig(input);
    mergeProfileIntoSession(profile);
    const nextDefaultRanch = profile.configuracion?.ranchoPredeterminadoId ?? null;
    if (nextDefaultRanch && currentSession?.ranchos.some((r) => r.idRancho === nextDefaultRanch)) {
      this.setActiveRanchId(nextDefaultRanch);
    }
    if (previousDefaultRanch !== nextDefaultRanch) {
      void SyncScheduler.refreshState();
      if (
        SyncScheduler.isStarted() &&
        (typeof navigator === 'undefined' || navigator.onLine)
      ) {
        void SyncScheduler.triggerSync('app_resumed');
      }
    }
    return profile;
  },

  async uploadProfilePhoto(file: File): Promise<UsuarioResponseDto> {
    const profile = await usuariosApi.uploadMyPhoto(file);
    mergeProfileIntoSession(profile);
    return profile;
  },

  async deleteProfilePhoto(): Promise<UsuarioResponseDto> {
    const profile = await usuariosApi.deleteMyPhoto();
    mergeProfileIntoSession(profile);
    return profile;
  },

  /**
   * Intenta renovar el JWT expirado usando `POST /api/auth/refresh` (rotación segura de refresh token).
   * Conserva intacto el Outbox local si la renovación falla.
   */
  async tryRefreshSession(): Promise<boolean> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return false;
    }
    const refreshToken = AuthTokenStore.getRefreshToken();
    if (!refreshToken) {
      return false;
    }
    if (sessionRefreshInFlight?.token === refreshToken) {
      return await sessionRefreshInFlight.task;
    }
    if (refreshThrottle?.token === refreshToken && Date.now() < refreshThrottle.retryAt) {
      const { error, retryAt } = refreshThrottle;
      throw new ApiError(error.message, error.status, error.data, retryAt - Date.now(), error, error.errorCode);
    }
    refreshThrottle = null;

    const epoch = accountEpoch;
    const attempt = {
      token: refreshToken,
      task: (async () => {
        try {
          const res = await authApi.refresh(refreshToken, getOrCreateDeviceId());
          if (AuthTokenStore.getRefreshToken() !== refreshToken) return false;
          if (!res?.token) {
            AuthTokenStore.clearRefreshToken();
            return false;
          }
          const fallbackEmail = currentSession?.correo ?? res.correo ?? '';
          const refreshedSession = buildSessionFromLoginResponse(res, fallbackEmail);
          if (currentSession && currentSession.idUsuario !== refreshedSession.idUsuario) return false;
          if (await OfflineUnlockService.isLocalSessionLocked(refreshedSession.idUsuario)) return false;
          await prepareOnlineAccount(refreshedSession, epoch);
          if (AuthTokenStore.getRefreshToken() !== refreshToken) return false;
          if (res.refreshToken) AuthTokenStore.setRefreshToken(res.refreshToken);
          emit(refreshedSession);
          SyncScheduler.handleAuthSessionChanged({
            userId: refreshedSession.idUsuario,
            hasOnlineSession: true,
            authMode: refreshedSession.authMode,
            triggerSyncIfOnline: false
          });
          return true;
        } catch (err) {
          if (AuthTokenStore.getRefreshToken() !== refreshToken || !(err instanceof ApiError)) {
            return false;
          }
          if (err.status === 429) {
            refreshThrottle = { token: refreshToken, retryAt: Date.now() + refreshRetryDelay(err), error: err };
            throw err;
          }
          if (err.status === 401 || err.status === 403) {
            AuthTokenStore.clearRefreshToken();
          }
          return false;
        }
      })()
    };
    sessionRefreshInFlight = attempt;
    try {
      return await attempt.task;
    } finally {
      if (sessionRefreshInFlight === attempt) sessionRefreshInFlight = null;
    }
  },

  /**
   * Consulta el resumen de operaciones locales sin confirmar antes de cerrar sesión,
   * para informar al usuario que sus cambios permanecerán guardados en el dispositivo.
   */
  async getPendingOutboxSummary(): Promise<{
    pendingCount: number;
    failedCount: number;
    conflictCount: number;
    totalUnconfirmed: number;
  }> {
    if (DatabaseManager.isLocked()) {
      return { pendingCount: 0, failedCount: 0, conflictCount: 0, totalUnconfirmed: 0 };
    }
    try {
      const unconfirmed = await OutboxRepository.getUnconfirmedOrdered();
      let pendingCount = 0;
      let failedCount = 0;
      let conflictCount = 0;
      for (const op of unconfirmed) {
        if (op.estado === 'failed') failedCount++;
        else if (op.estado === 'conflict') conflictCount++;
        else pendingCount++;
      }
      return {
        pendingCount,
        failedCount,
        conflictCount,
        totalUnconfirmed: unconfirmed.length
      };
    } catch {
      return { pendingCount: 0, failedCount: 0, conflictCount: 0, totalUnconfirmed: 0 };
    }
  },

  logout(options?: { skipServerCall?: boolean }): void {
    const prevUserId = currentSession?.idUsuario;
    const wasOnlineSession = currentSession !== null && currentSession.authMode !== 'offline-local';
    const refreshToken = AuthTokenStore.getRefreshToken();
    const shouldNotifyServer =
      !options?.skipServerCall &&
      wasOnlineSession &&
      typeof navigator !== 'undefined' &&
      navigator.onLine;
    closeAccountContext();
    // Proteger datos locales aislados de la cuenta al cerrar sesión (conservando intacto el Outbox)
    if (
      prevUserId &&
      OfflineUnlockService.getSnapshot().enrolledAccounts.some((a) => a.userId === prevUserId)
    ) {
      void OfflineUnlockService.lockSession(prevUserId);
    } else if (DatabaseManager.getActiveUserId() !== null) {
      DatabaseManager.lockActiveDatabase();
    }
    if (shouldNotifyServer) void endServerSession(refreshToken);
  },

  /**
   * Cierre de sesión seguro eliminando completamente el acceso local de la cuenta en
   * la PWA (elimina sobres PIN/Passkey/DEK en `GanaBiviSecurityVault`, bloquea la DB local
   * y exige autenticación online en el próximo ingreso).
   * Conserva intactas y aisladas las operaciones Outbox pendientes para no provocar pérdida de datos.
   */
  async logoutAndRemoveLocalAccess(options?: { skipServerCall?: boolean }): Promise<void> {
    const prevUserId =
      currentSession?.idUsuario ?? OfflineUnlockService.getSnapshot().activeAccount?.userId;
    const wasOnlineSession = currentSession !== null && currentSession.authMode !== 'offline-local';
    const refreshToken = AuthTokenStore.getRefreshToken();
    const shouldNotifyServer =
      !options?.skipServerCall &&
      wasOnlineSession &&
      typeof navigator !== 'undefined' &&
      navigator.onLine;

    closeAccountContext();
    const remoteLogout = shouldNotifyServer ? endServerSession(refreshToken) : null;

    if (prevUserId) {
      await OfflineUnlockService.logoutAndRemoveLocalAccess(prevUserId);
    } else {
      DatabaseManager.lockActiveDatabase();
    }

    await remoteLogout;
  }
};

registerTokenRefreshHandler(() => AuthService.tryRefreshSession());

registerUnauthorizedHandler(() => {
  if (currentSession && currentSession.authMode !== 'offline-local') {
    AuthService.logout({ skipServerCall: true });
  }
});
