import { CURRENT_LOCAL_SCHEMA_VERSION, DatabaseManager, LocalDatabaseLockedError } from '../lib/database/db';
import { MigrationService } from '../lib/database/migration-service';
import { getOfflineDomainKey, wrapOfflineDomainKey } from '../lib/security/domain-data-key';
import { sanitizeErrorForLog } from '../lib/security/log-sanitizer';
import {
  DEFAULT_PBKDF2_ITERATIONS,
  base64ToBytes,
  decryptPrivatePayload,
  encryptPrivatePayload,
  generateAccountDataKey,
  unwrapDataKeyWithPin,
  unwrapDataKeyWithPrf,
  wrapDataKeyWithPin,
  wrapDataKeyWithPrf
} from '../lib/security/local-crypto';
import {
  appendVaultAuditEvent,
  computeProgressiveLockoutSeconds,
  getActiveVaultUserId,
  getOrCreateVaultDeviceId,
  securityVaultDb,
  setActiveVaultUserId,
  type VaultAccountRecord,
  type VaultPrivateAccountPayload,
  type VaultSessionState
} from '../lib/security/pwa-vault.db';
import {
  checkWebAuthnSupport,
  registerLocalPasskey,
  verifyLocalPasskeyAssertion,
  type WebAuthnSupportStatus
} from '../lib/security/webauthn-local';
import type { AuthSession, LoginRanchoDto, UserConfig } from '../types/auth';
import { DEFAULT_USER_CONFIG } from '../types/auth';

export type OfflineLocalSessionState = VaultSessionState;
export type OfflineUnlockMethod = 'pin' | 'passkey_and_pin';

export interface OfflineAuthorizedRanch {
  idRancho: string;
  nombre: string;
  rol: string;
}

export interface OfflineAccountSummary {
  userId: string;
  correo: string;
  nombre: string;
  fotoPerfilUrl: string | null;
  authorizedRanches: OfflineAuthorizedRanch[];
  configuracionJson: string | null;
  deviceId: string;
  lastOnlineAuthAtUtc: string;
  offlineExpiresAtUtc: string;
  offlineTtlHours: number;
  remainingOfflineMs: number;
  dataSchemaVersion: number;
  keyVersion: number;
  localSessionState: OfflineLocalSessionState;
  unlockMethod: OfflineUnlockMethod;
  biometricEnabled: boolean;
  passkeyEnabled: boolean;
  passkeyPrfBacked: boolean;
  failedAttempts: number;
  maxFailedAttempts: number;
  lockoutUntilUtc: string | null;
  retryAfterSeconds?: number;
  inactivityTimeoutMinutes?: number;
  requiresOnlineRevalidation: boolean;
  revalidationReason: string | null;
}

export interface OfflineUnlockOutcome {
  unlocked: boolean;
  errorCode: string | null;
  message: string;
  remainingAttempts: number | null;
  lockoutUntilUtc: string | null;
  retryAfterSeconds?: number | null;
  requiresOnlineRevalidation: boolean;
  account: OfflineAccountSummary | null;
}

const accountChangedOutcome: OfflineUnlockOutcome = {
  unlocked: false,
  errorCode: 'ACCOUNT_CHANGED',
  message: 'La cuenta cambió durante el desbloqueo.',
  remainingAttempts: null,
  lockoutUntilUtc: null,
  requiresOnlineRevalidation: false,
  account: null
};

export interface SecurityAuditEventDto {
  timestampUtcMs: number;
  eventType: string;
  userId: string | null;
  deviceId: string | null;
  detail: string;
}

export type OfflineGateState =
  | 'unsupported'
  | 'uninitialized'
  | 'no_account'
  | 'locked'
  | 'unlocked_offline'
  | 'online_authenticated'
  | 'revalidation_required';

export interface OfflineUnlockSnapshot {
  initialized: boolean;
  supported: boolean;
  gateState: OfflineGateState;
  deviceId: string | null;
  storageBackend: string;
  hardwareBacked: boolean;
  webAuthnSupport: WebAuthnSupportStatus | null;
  hasEnrolledAccount: boolean;
  activeAccount: OfflineAccountSummary | null;
  enrolledAccounts: OfflineAccountSummary[];
  revalidationReason: string | null;
  vaultIntegrityError: string | null;
  setupOfferDismissed: boolean;
}

type OfflineListener = () => void;

const DEFAULT_OFFLINE_TTL_HOURS = 168; // 7 días
const MIN_OFFLINE_TTL_HOURS = 1;
const MAX_OFFLINE_TTL_HOURS = 720; // 30 días
const DEFAULT_INACTIVITY_MINUTES = 15;
const MAX_FAILED_ATTEMPTS = 10;
const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000; // 5 minutos

const listeners = new Set<OfflineListener>();
const activeUnlockedKeys = new Map<string, CryptoKey>();
const activeUnlockedPayloads = new Map<string, VaultPrivateAccountPayload>();

let cachedDeviceId: string | null = null;
let setupOfferDismissed = false;
let pbkdf2IterationsOverride: number | null = null;

let snapshot: OfflineUnlockSnapshot = {
  initialized: false,
  supported: false,
  gateState: 'uninitialized',
  deviceId: null,
  storageBackend: 'Web Crypto API (PBKDF2-SHA256 + AES-256-GCM) + IndexedDB',
  hardwareBacked: false,
  webAuthnSupport: null,
  hasEnrolledAccount: false,
  activeAccount: null,
  enrolledAccounts: [],
  revalidationReason: null,
  vaultIntegrityError: null,
  setupOfferDismissed: false
};

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      console.error('Error en suscriptor de desbloqueo offline PWA:', sanitizeErrorForLog(err));
    }
  }
}

function updateSnapshot(next: Partial<OfflineUnlockSnapshot>): OfflineUnlockSnapshot {
  snapshot = { ...snapshot, ...next };
  notifyListeners();
  return snapshot;
}

function isWebCryptoAndIndexedDbAvailable(): boolean {
  return (
    typeof globalThis.crypto !== 'undefined' &&
    Boolean(globalThis.crypto.subtle) &&
    typeof globalThis.crypto.getRandomValues === 'function' &&
    typeof globalThis.indexedDB !== 'undefined'
  );
}

function getEffectivePbkdf2Iterations(): number {
  return pbkdf2IterationsOverride ?? DEFAULT_PBKDF2_ITERATIONS;
}

function validatePinFormat(pin: string): string | null {
  const clean = pin.trim();
  if (!/^\d{6,12}$/.test(clean)) {
    return 'El PIN local debe tener entre 6 y 12 dígitos numéricos.';
  }
  if (/^(\d)\1+$/.test(clean)) {
    return 'El PIN no puede repetir el mismo dígito (ej. 111111). Elige una combinación más segura.';
  }
  const sequential = '01234567890123456789';
  const reverseSeq = '98765432109876543210';
  if (sequential.includes(clean) || reverseSeq.includes(clean)) {
    return 'El PIN no puede ser una secuencia numérica simple (ej. 123456).';
  }
  return null;
}

function clampTtlHours(hours?: number): number {
  if (typeof hours !== 'number' || !Number.isFinite(hours)) return DEFAULT_OFFLINE_TTL_HOURS;
  return Math.min(MAX_OFFLINE_TTL_HOURS, Math.max(MIN_OFFLINE_TTL_HOURS, Math.round(hours)));
}

function clampInactivityMinutes(minutes?: number): number {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return DEFAULT_INACTIVITY_MINUTES;
  return Math.min(240, Math.max(1, Math.round(minutes)));
}

function toAccountSummary(
  rec: VaultAccountRecord,
  decryptedPayload?: VaultPrivateAccountPayload | null
): OfflineAccountSummary {
  const now = Date.now();
  const expiresMs = Date.parse(rec.offlineExpiresAtUtc);
  const remainingOfflineMs = Number.isNaN(expiresMs) ? 0 : Math.max(0, expiresMs - now);

  let effectiveState: VaultSessionState = rec.localSessionState;
  let revalidationReason = rec.revocationReason;

  if (effectiveState !== 'revoked' && effectiveState !== 'clock_tampered') {
    if (remainingOfflineMs <= 0) {
      effectiveState = 'expired';
      revalidationReason =
        revalidationReason ||
        'La autorización de acceso offline ha caducado. Inicia sesión online y actualiza tu PIN local en Perfil.';
    } else if (rec.failedAttempts >= rec.maxFailedAttempts) {
      effectiveState = 'locked_out';
      revalidationReason =
        revalidationReason ||
        'Demasiados intentos fallidos de desbloqueo local. Inicia sesión online para recuperar el acceso.';
    }
  }

  const requiresOnlineRevalidation =
    effectiveState === 'expired' ||
    effectiveState === 'clock_tampered' ||
    effectiveState === 'revoked' ||
    effectiveState === 'locked_out';

  const retryAfterSeconds =
    rec.lockoutUntilMs && rec.lockoutUntilMs > now
      ? Math.ceil((rec.lockoutUntilMs - now) / 1000)
      : 0;

  const unlockedPayload = decryptedPayload ?? activeUnlockedPayloads.get(rec.userId) ?? null;

  return {
    userId: rec.userId,
    correo: unlockedPayload?.correo ?? rec.correo,
    nombre: unlockedPayload?.nombre ?? rec.nombre,
    fotoPerfilUrl: unlockedPayload?.fotoPerfilUrl ?? rec.fotoPerfilUrl,
    authorizedRanches: unlockedPayload?.authorizedRanches ?? [],
    configuracionJson: unlockedPayload?.configuracionJson ?? null,
    deviceId: rec.deviceId,
    lastOnlineAuthAtUtc: rec.lastOnlineAuthAtUtc,
    offlineExpiresAtUtc: rec.offlineExpiresAtUtc,
    offlineTtlHours: rec.offlineTtlHours,
    remainingOfflineMs,
    dataSchemaVersion: rec.dataSchemaVersion,
    keyVersion: rec.keyVersion,
    localSessionState: effectiveState,
    unlockMethod: rec.passkeyCredential ? 'passkey_and_pin' : 'pin',
    biometricEnabled: Boolean(rec.passkeyCredential),
    passkeyEnabled: Boolean(rec.passkeyCredential),
    passkeyPrfBacked: Boolean(rec.passkeyPrfEnvelope),
    failedAttempts: rec.failedAttempts,
    maxFailedAttempts: rec.maxFailedAttempts,
    lockoutUntilUtc: rec.lockoutUntilMs ? new Date(rec.lockoutUntilMs).toISOString() : null,
    retryAfterSeconds,
    inactivityTimeoutMinutes: rec.inactivityTimeoutMinutes,
    requiresOnlineRevalidation,
    revalidationReason
  };
}

function deriveGateState(
  accounts: OfflineAccountSummary[],
  active: OfflineAccountSummary | null,
  hasOnlineSession: boolean
): OfflineGateState {
  if (hasOnlineSession) return 'online_authenticated';
  if (!active || accounts.length === 0) return 'no_account';
  if (active.requiresOnlineRevalidation) return 'revalidation_required';
  if (active.localSessionState === 'unlocked_offline' && activeUnlockedPayloads.has(active.userId)) {
    return 'unlocked_offline';
  }
  return 'locked';
}

function parseAccountConfig(configJson: string | null): UserConfig {
  if (!configJson) return { ...DEFAULT_USER_CONFIG };
  try {
    const parsed = JSON.parse(configJson) as Partial<UserConfig>;
    return {
      unidadPeso: parsed.unidadPeso === 'lb' ? 'lb' : 'kg',
      diasAvisoAlertas:
        typeof parsed.diasAvisoAlertas === 'number' &&
        parsed.diasAvisoAlertas >= 1 &&
        parsed.diasAvisoAlertas <= 90
          ? Math.round(parsed.diasAvisoAlertas)
          : DEFAULT_USER_CONFIG.diasAvisoAlertas,
      sincronizacionAutomatica:
        typeof parsed.sincronizacionAutomatica === 'boolean'
          ? parsed.sincronizacionAutomatica
          : DEFAULT_USER_CONFIG.sincronizacionAutomatica,
      formatoFecha: parsed.formatoFecha === 'yyyy-MM-dd' ? 'yyyy-MM-dd' : 'dd/MM/yyyy',
      ranchoPredeterminadoId:
        typeof parsed.ranchoPredeterminadoId === 'string' && parsed.ranchoPredeterminadoId.trim()
          ? parsed.ranchoPredeterminadoId
          : null
    };
  } catch {
    return { ...DEFAULT_USER_CONFIG };
  }
}

/**
 * Construye un objeto `AuthSession` estrictamente local (`authMode: 'offline-local'`,
 * `token: ''`) a partir de una cuenta previamente desbloqueada desde la bóveda AES-256-GCM.
 * NUNCA genera un JWT ni simula una respuesta del backend.
 */
export function buildOfflineLocalSession(account: OfflineAccountSummary): AuthSession {
  const ranchos: LoginRanchoDto[] = account.authorizedRanches.map((r) => ({
    idRancho: r.idRancho,
    nombre: r.nombre,
    rol: r.rol
  }));

  return {
    token: '',
    expiraEn: account.offlineExpiresAtUtc,
    idUsuario: account.userId,
    nombre: account.nombre,
    correo: account.correo,
    ranchos,
    fotoPerfilUrl: account.fotoPerfilUrl,
    configuracion: parseAccountConfig(account.configuracionJson),
    authMode: 'offline-local',
    offlinePolicy: {
      deviceId: account.deviceId,
      lastOnlineAuthAtUtc: account.lastOnlineAuthAtUtc,
      offlineExpiresAtUtc: account.offlineExpiresAtUtc,
      offlineTtlHours: account.offlineTtlHours,
      dataSchemaVersion: account.dataSchemaVersion,
      unlockMethod: account.unlockMethod
    }
  };
}

async function inspectClockIntegrity(rec: VaultAccountRecord): Promise<VaultAccountRecord> {
  const now = Date.now();
  if (rec.lastMonotonicClockMs - now > CLOCK_ROLLBACK_TOLERANCE_MS) {
    const updated: VaultAccountRecord = {
      ...rec,
      localSessionState: 'clock_tampered',
      revocationReason:
        'Se detectó un retroceso anormal en el reloj del dispositivo. Inicia sesión online para revalidar tu cuenta.'
    };
    await securityVaultDb.accounts.put(updated);
    await appendVaultAuditEvent(
      'CLOCK_ROLLBACK_DETECTED',
      `Retroceso de reloj detectado (${rec.lastMonotonicClockMs} -> ${now}).`,
      rec.userId,
      rec.deviceId
    );
    return updated;
  }

  if (now > rec.lastMonotonicClockMs) {
    await securityVaultDb.accounts.update(rec.userId, { lastMonotonicClockMs: now });
    return { ...rec, lastMonotonicClockMs: now };
  }
  return rec;
}

function localLockKey(userId: string): string {
  return `locked_session:${userId}`;
}

function captureVaultContext(userId: string): () => boolean {
  if (DatabaseManager.getActiveUserId() !== userId || DatabaseManager.isLocked()) {
    throw new LocalDatabaseLockedError();
  }
  return DatabaseManager.captureContext();
}

const pendingLocalLocks = new Set<string>();

async function persistUnlockedAccount(record: VaultAccountRecord, isCurrent: () => boolean): Promise<boolean> {
  try {
    const saved = await securityVaultDb.transaction('rw', [securityVaultDb.accounts, securityVaultDb.meta], async () => {
      if (!isCurrent()) return false;
      const existing = await securityVaultDb.accounts.get(record.userId);
      if (existing?.keyVersion && existing.keyVersion > record.keyVersion) return false;
      await securityVaultDb.meta.delete(localLockKey(record.userId));
      await securityVaultDb.accounts.put({
        ...record,
        offlineDomainKey: record.offlineDomainKey ?? (existing?.keyVersion === record.keyVersion ? existing.offlineDomainKey : undefined)
      });
      await setActiveVaultUserId(record.userId);
      if (!isCurrent()) throw new LocalDatabaseLockedError();
      return true;
    });
    if (saved && isCurrent()) pendingLocalLocks.delete(record.userId);
    return saved;
  } catch (error) {
    if (isCurrent()) throw error;
    return false;
  }
}

async function protectLegacyVaultProfile(record: VaultAccountRecord, domainKey: CryptoKey): Promise<VaultAccountRecord> {
  const archive = record.passkeyFallbackSnapshot
    ? await encryptPrivatePayload(domainKey, record.passkeyFallbackSnapshot, record.userId, 1, 'legacy-passkey-profile')
    : record.legacySnapshotArchive;
  return {
    ...record,
    nombre: `Cuenta ${record.userId.slice(-6)}`,
    correo: '',
    fotoPerfilUrl: null,
    passkeyFallbackSnapshot: null,
    legacySnapshotArchive: archive
  };
}

async function openOfflineDatabase(record: VaultAccountRecord, profileKey: CryptoKey, isCurrent: () => boolean): Promise<CryptoKey> {
  const key = await getOfflineDomainKey(record, profileKey, isCurrent);
  if (!isCurrent()) throw new LocalDatabaseLockedError();
  const database = DatabaseManager.activateForUser(record.userId, key);
  await database.protectExistingRows();
  await MigrationService.importOwnedHistory(database, record.userId);
  await MigrationService.protectOwnedArchive(database, record.userId);
  if (!isCurrent()) throw new LocalDatabaseLockedError();
  return key;
}

function localStorageUnlockError(error: unknown, account: OfflineAccountSummary): OfflineUnlockOutcome {
  return {
    unlocked: false,
    errorCode: 'LOCAL_STORAGE_UNAVAILABLE',
    message: error instanceof Error ? error.message : 'No fue posible abrir el almacenamiento cifrado.',
    remainingAttempts: account.maxFailedAttempts - account.failedAttempts,
    lockoutUntilUtc: null,
    requiresOnlineRevalidation: false,
    account
  };
}

export const OfflineUnlockService = {
  subscribe(listener: OfflineListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  getSnapshot(): OfflineUnlockSnapshot {
    return snapshot;
  },

  isSupported(): boolean {
    return isWebCryptoAndIndexedDbAvailable();
  },

  getActiveDataKey(userId: string): CryptoKey | null {
    return activeUnlockedKeys.get(userId) ?? null;
  },

  clearUnlockedAccountData(): void {
    activeUnlockedKeys.clear();
    activeUnlockedPayloads.clear();
  },

  async isLocalSessionLocked(userId: string): Promise<boolean> {
    return pendingLocalLocks.has(userId) || (isWebCryptoAndIndexedDbAvailable() &&
      Boolean(await securityVaultDb.meta.get(localLockKey(userId))));
  },

  async clearLocalSessionLock(userId: string): Promise<void> {
    if (isWebCryptoAndIndexedDbAvailable()) {
      await securityVaultDb.meta.delete(localLockKey(userId));
    }
    pendingLocalLocks.delete(userId);
  },

  getNativeDeviceId(): string | null {
    return cachedDeviceId;
  },

  async getDeviceId(): Promise<string> {
    if (cachedDeviceId) return cachedDeviceId;
    if (!isWebCryptoAndIndexedDbAvailable()) {
      return 'pwa-unsupported-device';
    }
    cachedDeviceId = await getOrCreateVaultDeviceId();
    return cachedDeviceId;
  },

  async initialize(hasOnlineSession = false): Promise<OfflineUnlockSnapshot> {
    if (!isWebCryptoAndIndexedDbAvailable()) {
      return updateSnapshot({
        initialized: true,
        supported: false,
        gateState: 'unsupported',
        deviceId: null,
        storageBackend: 'Web Crypto / IndexedDB no disponible en este contexto',
        hardwareBacked: false,
        webAuthnSupport: null,
        hasEnrolledAccount: false,
        activeAccount: null,
        enrolledAccounts: [],
        revalidationReason: null,
        vaultIntegrityError: null
      });
    }

    return await this.refreshStatus(hasOnlineSession);
  },

  async refreshStatus(hasOnlineSession = false): Promise<OfflineUnlockSnapshot> {
    if (!isWebCryptoAndIndexedDbAvailable()) {
      return snapshot;
    }

    try {
      const [deviceId, webAuthnSupport, rawAccounts, activeUserId] = await Promise.all([
        getOrCreateVaultDeviceId(),
        checkWebAuthnSupport(),
        securityVaultDb.accounts.toArray(),
        getActiveVaultUserId()
      ]);

      cachedDeviceId = deviceId;

      const checkedRecords: VaultAccountRecord[] = [];
      for (const rec of rawAccounts) {
        checkedRecords.push(await inspectClockIntegrity(rec));
      }

      const summaries = checkedRecords.map((rec) => toAccountSummary(rec));
      const activeAccount =
        (activeUserId ? summaries.find((a) => a.userId === activeUserId) : null) ??
        summaries[0] ??
        null;

      const gateState = deriveGateState(summaries, activeAccount, hasOnlineSession);

      return updateSnapshot({
        initialized: true,
        supported: true,
        gateState,
        deviceId,
        storageBackend: webAuthnSupport.platformAuthenticatorAvailable
          ? 'WebAuthn Passkey + Web Crypto (PBKDF2-SHA256 + AES-256-GCM) en IndexedDB'
          : 'Web Crypto (PBKDF2-SHA256 + AES-256-GCM) en IndexedDB',
        hardwareBacked: webAuthnSupport.platformAuthenticatorAvailable,
        webAuthnSupport,
        hasEnrolledAccount: summaries.length > 0,
        activeAccount,
        enrolledAccounts: summaries,
        revalidationReason: activeAccount?.revalidationReason ?? null,
        vaultIntegrityError: null
      });
    } catch (err) {
      return updateSnapshot({
        initialized: true,
        supported: true,
        gateState: hasOnlineSession ? 'online_authenticated' : 'revalidation_required',
        vaultIntegrityError:
          err instanceof Error
            ? err.message
            : 'No se pudo leer la bóveda local de seguridad. Inicia sesión online.'
      });
    }
  },

  /**
   * Configura o actualiza el PIN local (mín. 6 dígitos) y el cifrado AES-256-GCM
   * EXCLUSIVAMENTE para una sesión previamente autenticada online contra el backend.
   */
  async enrollPinForOnlineSession(
    session: AuthSession,
    pin: string,
    options?: { offlineTtlHours?: number; inactivityTimeoutMinutes?: number }
  ): Promise<OfflineAccountSummary> {
    if (!isWebCryptoAndIndexedDbAvailable()) {
      throw new Error(
        'El cifrado local offline requiere Web Crypto API e IndexedDB en un contexto seguro (HTTPS o localhost).'
      );
    }
    if (!session || session.authMode === 'offline-local') {
      throw new Error(
        'Solo se puede configurar el acceso local offline tras una autenticación online exitosa con el servidor.'
      );
    }

    const pinError = validatePinFormat(pin);
    if (pinError) {
      throw new Error(pinError);
    }
    const isCurrent = captureVaultContext(session.idUsuario);

    const deviceId = await this.getDeviceId();
    const existing = await securityVaultDb.accounts.get(session.idUsuario);
    const ttlHours = clampTtlHours(options?.offlineTtlHours ?? existing?.offlineTtlHours);
    const inactivityTimeoutMinutes = clampInactivityMinutes(
      options?.inactivityTimeoutMinutes ?? existing?.inactivityTimeoutMinutes
    );

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + ttlHours * 3_600_000).toISOString();
    const keyVersion = existing ? existing.keyVersion + 1 : 1;

    // 1. Generar DEK AES-256-GCM única para esta cuenta
    const dataKey = await generateAccountDataKey();

    // 2. Envolver la DEK con KEK derivada del PIN (PBKDF2-HMAC-SHA256 + salt único)
    const pinEnvelope = await wrapDataKeyWithPin(
      dataKey,
      pin.trim(),
      session.idUsuario,
      keyVersion,
      getEffectivePbkdf2Iterations()
    );

    // 3. Cifrar el payload privado de la cuenta con AES-256-GCM y nonce único
    const privatePayload: VaultPrivateAccountPayload = {
      userId: session.idUsuario,
      correo: session.correo,
      nombre: session.nombre,
      fotoPerfilUrl: session.fotoPerfilUrl ?? null,
      authorizedRanches: session.ranchos.map((r) => ({
        idRancho: r.idRancho,
        nombre: r.nombre,
        rol: r.rol
      })),
      configuracionJson: session.configuracion ? JSON.stringify(session.configuracion) : null
    };

    const encryptedPrivatePayload = await encryptPrivatePayload(
      dataKey,
      privatePayload,
      session.idUsuario,
      keyVersion,
      'account-private-profile'
    );

    let record: VaultAccountRecord = {
      userId: session.idUsuario,
      deviceId,
      correo: session.correo,
      nombre: session.nombre,
      fotoPerfilUrl: session.fotoPerfilUrl ?? null,
      authorizedRanchesCount: session.ranchos.length,
      enrolledAtUtc: existing?.enrolledAtUtc ?? nowIso,
      lastOnlineAuthAtUtc: nowIso,
      offlineExpiresAtUtc: expiresIso,
      offlineTtlHours: ttlHours,
      inactivityTimeoutMinutes,
      dataSchemaVersion: CURRENT_LOCAL_SCHEMA_VERSION,
      keyVersion,
      localSessionState: 'online_authenticated',
      revocationReason: null,
      failedAttempts: 0,
      maxFailedAttempts: MAX_FAILED_ATTEMPTS,
      lockoutUntilMs: null,
      lastMonotonicClockMs: nowMs,
      pinEnvelope,
      passkeyCredential: existing?.passkeyCredential ?? null,
      // Al cambiar la DEK, cualquier envoltura PRF antigua debe re-vincularse al volver a registrar Passkey
      passkeyPrfEnvelope: null,
      encryptedPrivatePayload,
      passkeyFallbackSnapshot: existing?.passkeyFallbackSnapshot ?? null,
      legacySnapshotArchive: existing?.legacySnapshotArchive
    };
    const domainKey = DatabaseManager.getDataKey(session.idUsuario);
    if (domainKey) {
      record = await protectLegacyVaultProfile(record, domainKey);
      record.offlineDomainKey = await wrapOfflineDomainKey(session.idUsuario, dataKey, keyVersion, domainKey);
    }

    if (!await persistUnlockedAccount(record, isCurrent) || !isCurrent()) throw new LocalDatabaseLockedError();

    activeUnlockedKeys.set(session.idUsuario, dataKey);
    activeUnlockedPayloads.set(session.idUsuario, privatePayload);

    await appendVaultAuditEvent(
      'PIN_ENROLLED',
      `PIN local configurado (PBKDF2-SHA256 ${pinEnvelope.iterations} iter., AES-256-GCM v${keyVersion}, vigencia ${ttlHours}h).`,
      session.idUsuario,
      deviceId
    );

    await this.refreshStatus(true);
    return toAccountSummary(record, privatePayload);
  },

  /**
   * Registra una Passkey / credencial WebAuthn vinculada a la cuenta local en este navegador.
   * Requiere que la cuenta tenga sesión online activa y PIN local previamente configurado.
   */
  async enablePasskey(
    userId: string,
    sessionOverride?: AuthSession | null
  ): Promise<OfflineAccountSummary> {
    const isCurrent = captureVaultContext(userId);
    const rec = await securityVaultDb.accounts.get(userId);
    if (!rec) {
      throw new Error('Configura primero un PIN local antes de registrar una Passkey.');
    }
    if (sessionOverride && sessionOverride.authMode === 'offline-local') {
      throw new Error('Debes iniciar sesión online para registrar o cambiar una Passkey.');
    }

    const registration = await registerLocalPasskey({
      userId: rec.userId,
      correo: rec.correo,
      nombre: rec.nombre,
      existingCredentialIds: rec.passkeyCredential
        ? [rec.passkeyCredential.credentialIdB64Url]
        : []
    });
    if (!isCurrent()) {
      registration.prfOutput?.fill(0);
      throw new LocalDatabaseLockedError();
    }

    // Si el autenticador entregó salida PRF y tenemos la DEK en memoria, envolver copia secundaria de la DEK
    const activeDek = activeUnlockedKeys.get(userId) ?? null;
    let passkeyPrfEnvelope = null;
    if (activeDek && registration.prfOutput && registration.prfSalt) {
      passkeyPrfEnvelope = await wrapDataKeyWithPrf(
        activeDek,
        registration.prfOutput,
        registration.prfSalt,
        userId,
        rec.keyVersion
      );
      registration.prfOutput.fill(0);
    }

    const currentPayload = activeUnlockedPayloads.get(userId) ?? null;
    const updated: VaultAccountRecord = {
      ...rec,
      passkeyCredential: registration.credential,
      passkeyPrfEnvelope
    };

    if (!isCurrent()) throw new LocalDatabaseLockedError();
    await securityVaultDb.accounts.put(updated);
    if (!isCurrent()) throw new LocalDatabaseLockedError();
    await appendVaultAuditEvent(
      'PASSKEY_REGISTERED',
      `Passkey WebAuthn registrada (alg=${registration.credential.algorithm}, UV=${registration.credential.userVerifiedAtRegistration}, PRF=${Boolean(passkeyPrfEnvelope)}).`,
      userId,
      rec.deviceId
    );

    await this.refreshStatus(snapshot.gateState === 'online_authenticated');
    return toAccountSummary(updated, currentPayload);
  },

  /** Alias compatible para el flujo existente. */
  async enableBiometric(userId: string): Promise<OfflineAccountSummary> {
    return await this.enablePasskey(userId);
  },

  async disablePasskey(userId: string): Promise<OfflineAccountSummary> {
    const isCurrent = captureVaultContext(userId);
    const rec = await securityVaultDb.accounts.get(userId);
    if (!rec) {
      throw new Error('No existe configuración local offline para esta cuenta.');
    }
    const updated: VaultAccountRecord = {
      ...rec,
      passkeyCredential: null,
      passkeyPrfEnvelope: null,
      passkeyFallbackSnapshot: null
    };
    if (!isCurrent()) throw new LocalDatabaseLockedError();
    await securityVaultDb.accounts.put(updated);
    if (!isCurrent()) throw new LocalDatabaseLockedError();
    await appendVaultAuditEvent(
      'PASSKEY_DISABLED',
      'Passkey WebAuthn desvinculada. Se conserva el PIN local.',
      userId,
      rec.deviceId
    );
    await this.refreshStatus(snapshot.gateState === 'online_authenticated');
    return toAccountSummary(updated);
  },

  async disableBiometric(userId: string): Promise<OfflineAccountSummary> {
    return await this.disablePasskey(userId);
  },

  /**
   * Rota la clave DEK AES-256-GCM de la cuenta y re-cifra los datos privados locales.
   */
  async rotateDataKey(userId: string, currentPin: string): Promise<OfflineAccountSummary> {
    const isCurrent = captureVaultContext(userId);
    const rec = await securityVaultDb.accounts.get(userId);
    if (!rec) {
      throw new Error('No existe bóveda local para esta cuenta.');
    }

    let currentDek: CryptoKey;
    try {
      currentDek = await unwrapDataKeyWithPin(rec.pinEnvelope, currentPin.trim(), userId);
    } catch {
      throw new Error('El PIN actual no es correcto; no se pudo rotar la clave local.');
    }

    const payload = await decryptPrivatePayload<VaultPrivateAccountPayload>(
      currentDek,
      rec.encryptedPrivatePayload,
      userId
    );

    const nextKeyVersion = rec.keyVersion + 1;
    const newDek = await generateAccountDataKey();
    const newPinEnvelope = await wrapDataKeyWithPin(
      newDek,
      currentPin.trim(),
      userId,
      nextKeyVersion,
      getEffectivePbkdf2Iterations()
    );
    const newEncryptedPayload = await encryptPrivatePayload(
      newDek,
      payload,
      userId,
      nextKeyVersion,
      'account-private-profile'
    );

    const updated: VaultAccountRecord = {
      ...rec,
      keyVersion: nextKeyVersion,
      pinEnvelope: newPinEnvelope,
      passkeyPrfEnvelope: null,
      encryptedPrivatePayload: newEncryptedPayload,
      offlineDomainKey: undefined
    };
    if (rec.offlineDomainKey) {
      const domainKey = await getOfflineDomainKey(rec, currentDek, isCurrent);
      updated.offlineDomainKey = await wrapOfflineDomainKey(userId, newDek, nextKeyVersion, domainKey);
    }

    if (!isCurrent()) throw new LocalDatabaseLockedError();
    await securityVaultDb.accounts.put(updated);
    if (!isCurrent()) throw new LocalDatabaseLockedError();
    activeUnlockedKeys.set(userId, newDek);
    activeUnlockedPayloads.set(userId, payload);

    await appendVaultAuditEvent(
      'KEY_ROTATED',
      `Clave local AES-256-GCM rotada a versión v${nextKeyVersion}.`,
      userId,
      rec.deviceId
    );

    await this.refreshStatus(snapshot.gateState === 'online_authenticated');
    return toAccountSummary(updated, payload);
  },

  /**
   * Desbloqueo local offline mediante PIN:
   * 1. Comprueba caducidad offline, reloj monotónico y bloqueo temporal en IndexedDB.
   * 2. Deriva KEK con PBKDF2-HMAC-SHA256 y desenvuelve la DEK AES-256-GCM.
   * 3. Descifra los datos privados de la cuenta y activa `FarmBoviLocalDB_<userId>`.
   * 4. Nunca genera un JWT.
   */
  async unlockWithPin(pin: string, userId?: string, isCurrent = () => true): Promise<OfflineUnlockOutcome> {
    if (!isWebCryptoAndIndexedDbAvailable()) {
      return {
        unlocked: false,
        errorCode: 'UNSUPPORTED',
        message: 'El entorno actual no soporta Web Crypto / IndexedDB.',
        remainingAttempts: null,
        lockoutUntilUtc: null,
        requiresOnlineRevalidation: true,
        account: null
      };
    }

    const targetId = userId ?? (await getActiveVaultUserId()) ?? snapshot.activeAccount?.userId;
    const rawRec = targetId
      ? await securityVaultDb.accounts.get(targetId)
      : (await securityVaultDb.accounts.toArray())[0];

    if (!rawRec) {
      return {
        unlocked: false,
        errorCode: 'NO_ACCOUNT',
        message: 'No existe ninguna cuenta vinculada para acceso offline en este navegador.',
        remainingAttempts: null,
        lockoutUntilUtc: null,
        requiresOnlineRevalidation: true,
        account: null
      };
    }

    const rec = await inspectClockIntegrity(rawRec);
    const preSummary = toAccountSummary(rec);

    if (preSummary.requiresOnlineRevalidation) {
      await this.refreshStatus(false);
      return {
        unlocked: false,
        errorCode: preSummary.localSessionState.toUpperCase(),
        message:
          preSummary.revalidationReason ||
          'El acceso offline requiere revalidación online con el servidor.',
        remainingAttempts: 0,
        lockoutUntilUtc: preSummary.lockoutUntilUtc,
        requiresOnlineRevalidation: true,
        account: preSummary
      };
    }

    const now = Date.now();
    if (rec.lockoutUntilMs && rec.lockoutUntilMs > now) {
      const retryAfterSeconds = Math.ceil((rec.lockoutUntilMs - now) / 1000);
      return {
        unlocked: false,
        errorCode: 'TEMPORARILY_LOCKED',
        message: `Acceso bloqueado temporalmente tras intentos fallidos. Espera ${retryAfterSeconds}s.`,
        remainingAttempts: Math.max(0, rec.maxFailedAttempts - rec.failedAttempts),
        lockoutUntilUtc: new Date(rec.lockoutUntilMs).toISOString(),
        retryAfterSeconds,
        requiresOnlineRevalidation: false,
        account: preSummary
      };
    }

    let credentialsVerified = false;
    try {
      const dataKey = await unwrapDataKeyWithPin(rec.pinEnvelope, pin.trim(), rec.userId);
      const decryptedPayload = await decryptPrivatePayload<VaultPrivateAccountPayload>(
        dataKey,
        rec.encryptedPrivatePayload,
        rec.userId
      );
      credentialsVerified = true;
      const domainKey = await openOfflineDatabase(rec, dataKey, isCurrent);

      const updated = await protectLegacyVaultProfile({
        ...rec,
        failedAttempts: 0,
        lockoutUntilMs: null,
        lastMonotonicClockMs: now,
        localSessionState: 'unlocked_offline'
      }, domainKey);
      if (!await persistUnlockedAccount(updated, isCurrent) || !isCurrent()) return accountChangedOutcome;
      activeUnlockedKeys.set(rec.userId, dataKey);
      activeUnlockedPayloads.set(rec.userId, decryptedPayload);

      await appendVaultAuditEvent(
        'UNLOCK_PIN_SUCCESS',
        'Cuenta desbloqueada offline mediante PIN local y descifrado AES-256-GCM.',
        rec.userId,
        rec.deviceId
      );

      const unlockedSummary = toAccountSummary(updated, decryptedPayload);
      await this.refreshStatus(false);

      return {
        unlocked: true,
        errorCode: null,
        message: 'Datos locales descifrados y desbloqueados en modo offline.',
        remainingAttempts: rec.maxFailedAttempts,
        lockoutUntilUtc: null,
        retryAfterSeconds: 0,
        requiresOnlineRevalidation: false,
        account: unlockedSummary
      };
    } catch (error) {
      if (!isCurrent()) return accountChangedOutcome;
      if (credentialsVerified) {
        DatabaseManager.lockActiveDatabase();
        return localStorageUnlockError(error, preSummary);
      }
      const nextFailures = rec.failedAttempts + 1;
      const lockedOutPermanently = nextFailures >= rec.maxFailedAttempts;
      const delaySec = lockedOutPermanently
        ? 0
        : computeProgressiveLockoutSeconds(nextFailures);
      const lockoutUntilMs = delaySec > 0 ? now + delaySec * 1000 : null;

      const updated: VaultAccountRecord = {
        ...rec,
        failedAttempts: nextFailures,
        lockoutUntilMs,
        lastMonotonicClockMs: now,
        localSessionState: lockedOutPermanently ? 'locked_out' : 'enrolled_locked',
        revocationReason: lockedOutPermanently
          ? 'Se alcanzó el límite máximo de intentos fallidos. Inicia sesión online para revalidar tu cuenta.'
          : rec.revocationReason
      };
      await securityVaultDb.accounts.put(updated);

      await appendVaultAuditEvent(
        lockedOutPermanently ? 'LOCKOUT_TRIGGERED' : 'UNLOCK_PIN_FAILED',
        lockedOutPermanently
          ? `Límite de ${rec.maxFailedAttempts} intentos fallidos alcanzado. Revalidación online obligatoria.`
          : `PIN incorrecto (intento ${nextFailures}/${rec.maxFailedAttempts}${delaySec > 0 ? `, pausa ${delaySec}s` : ''}).`,
        rec.userId,
        rec.deviceId
      );

      const failedSummary = toAccountSummary(updated);
      await this.refreshStatus(false);

      const remaining = Math.max(0, rec.maxFailedAttempts - nextFailures);
      return {
        unlocked: false,
        errorCode: lockedOutPermanently ? 'LOCKED_OUT' : 'INVALID_PIN',
        message: lockedOutPermanently
          ? 'Demasiados intentos fallidos. Inicia sesión online con tu correo y contraseña para restablecer el acceso.'
          : delaySec > 0
            ? `PIN incorrecto. Espera ${delaySec} segundos antes de volver a intentarlo (${remaining} intento(s) restante(s)).`
            : `PIN incorrecto. Te quedan ${remaining} intento(s) antes del bloqueo.`,
        remainingAttempts: remaining,
        lockoutUntilUtc: lockoutUntilMs ? new Date(lockoutUntilMs).toISOString() : null,
        retryAfterSeconds: delaySec,
        requiresOnlineRevalidation: lockedOutPermanently,
        account: failedSummary
      };
    }
  },

  /**
   * Desbloqueo local offline mediante Passkey / WebAuthn:
   * 1. Comprueba credencial registrada, caducidad offline y reloj.
   * 2. Genera desafío aleatorio criptográfico y verifica firma real (ES256/RS256) con Web Crypto.
   * 3. Si dispone de sobre PRF, desenvuelve la DEK y descifra el payload AES-256-GCM.
   * 4. Nunca genera JWT.
   */
  async unlockWithPasskey(userId?: string, isCurrent = () => true): Promise<OfflineUnlockOutcome> {
    const targetId = userId ?? (await getActiveVaultUserId()) ?? snapshot.activeAccount?.userId;
    const rawRec = targetId
      ? await securityVaultDb.accounts.get(targetId)
      : (await securityVaultDb.accounts.toArray())[0];

    if (!rawRec || !rawRec.passkeyCredential) {
      return {
        unlocked: false,
        errorCode: 'NO_PASSKEY',
        message: 'Esta cuenta no tiene una Passkey registrada en este dispositivo. Usa tu PIN local.',
        remainingAttempts: null,
        lockoutUntilUtc: null,
        requiresOnlineRevalidation: false,
        account: rawRec ? toAccountSummary(rawRec) : null
      };
    }

    const rec = await inspectClockIntegrity(rawRec);
    const passkeyCredential = rec.passkeyCredential;
    if (!passkeyCredential) {
      return {
        unlocked: false,
        errorCode: 'NO_PASSKEY',
        message: 'Esta cuenta no tiene una Passkey registrada en este dispositivo. Usa tu PIN local.',
        remainingAttempts: null,
        lockoutUntilUtc: null,
        requiresOnlineRevalidation: false,
        account: toAccountSummary(rec)
      };
    }
    const preSummary = toAccountSummary(rec);

    if (preSummary.requiresOnlineRevalidation) {
      await this.refreshStatus(false);
      return {
        unlocked: false,
        errorCode: preSummary.localSessionState.toUpperCase(),
        message:
          preSummary.revalidationReason ||
          'La autorización offline expiró o fue bloqueada. Inicia sesión online.',
        remainingAttempts: 0,
        lockoutUntilUtc: preSummary.lockoutUntilUtc,
        requiresOnlineRevalidation: true,
        account: preSummary
      };
    }

    const now = Date.now();
    if (rec.lockoutUntilMs && rec.lockoutUntilMs > now) {
      const retryAfterSeconds = Math.ceil((rec.lockoutUntilMs - now) / 1000);
      return {
        unlocked: false,
        errorCode: 'TEMPORARILY_LOCKED',
        message: `Acceso bloqueado temporalmente. Espera ${retryAfterSeconds}s.`,
        remainingAttempts: Math.max(0, rec.maxFailedAttempts - rec.failedAttempts),
        lockoutUntilUtc: new Date(rec.lockoutUntilMs).toISOString(),
        retryAfterSeconds,
        requiresOnlineRevalidation: false,
        account: preSummary
      };
    }

    const prfSalt = rec.passkeyPrfEnvelope
      ? base64ToBytes(rec.passkeyPrfEnvelope.prfSaltB64)
      : null;

    const verification = await verifyLocalPasskeyAssertion({
      credential: passkeyCredential,
      prfSalt
    });

    if (!verification.verified) {
      const isAnomaly = verification.errorCode === 'WEBAUTHN_SIGN_COUNT_ANOMALY';
      if (isAnomaly) {
        await securityVaultDb.accounts.update(rec.userId, {
          localSessionState: 'revoked',
          revocationReason: verification.message
        });
      }
      await appendVaultAuditEvent(
        'UNLOCK_PASSKEY_FAILED',
        `${verification.errorCode ?? 'ERROR'}: ${verification.message}`,
        rec.userId,
        rec.deviceId
      );
      await this.refreshStatus(false);
      return {
        unlocked: false,
        errorCode: verification.errorCode,
        message: verification.message,
        remainingAttempts: Math.max(0, rec.maxFailedAttempts - rec.failedAttempts),
        lockoutUntilUtc: preSummary.lockoutUntilUtc,
        requiresOnlineRevalidation: isAnomaly,
        account: toAccountSummary(rec)
      };
    }

    // La firma de WebAuthn autentica el desafío. El sobre PRF aporta la clave de descifrado.
    let unlockedPayload: VaultPrivateAccountPayload;
    let unlockedKey: CryptoKey;
    if (rec.passkeyPrfEnvelope && verification.prfOutput) {
      try {
        const dek = await unwrapDataKeyWithPrf(
          rec.passkeyPrfEnvelope,
          verification.prfOutput,
          rec.userId
        );
        unlockedPayload = await decryptPrivatePayload<VaultPrivateAccountPayload>(
          dek,
          rec.encryptedPrivatePayload,
          rec.userId
        );
        unlockedKey = dek;
      } catch {
        return {
          unlocked: false,
          errorCode: 'PRF_UNWRAP_FAILED',
          message:
            'La Passkey se verificó pero no pudo abrir la clave cifrada PRF. Desbloquea con tu PIN local.',
          remainingAttempts: Math.max(0, rec.maxFailedAttempts - rec.failedAttempts),
          lockoutUntilUtc: null,
          requiresOnlineRevalidation: false,
          account: preSummary
        };
      } finally {
        verification.prfOutput.fill(0);
      }
    } else {
      return {
        unlocked: false,
        errorCode: 'PIN_REQUIRED_FOR_DECRYPT',
        message:
          'Este autenticador no devolvió clave PRF para descifrar la bóveda. Introduce tu PIN local para abrir los datos cifrados.',
        remainingAttempts: Math.max(0, rec.maxFailedAttempts - rec.failedAttempts),
        lockoutUntilUtc: null,
        requiresOnlineRevalidation: false,
        account: preSummary
      };
    }

    let domainKey: CryptoKey;
    try {
      domainKey = await openOfflineDatabase(rec, unlockedKey, isCurrent);
    } catch (error) {
      if (!isCurrent()) return accountChangedOutcome;
      DatabaseManager.lockActiveDatabase();
      return localStorageUnlockError(error, preSummary);
    }
    const updated = await protectLegacyVaultProfile({
      ...rec,
      failedAttempts: 0,
      lockoutUntilMs: null,
      lastMonotonicClockMs: now,
      localSessionState: 'unlocked_offline',
      passkeyCredential: {
        ...passkeyCredential,
        signCount: verification.newSignCount,
        lastVerifiedAtUtc: new Date(now).toISOString()
      }
    }, domainKey);
    if (!await persistUnlockedAccount(updated, isCurrent) || !isCurrent()) return accountChangedOutcome;
    activeUnlockedKeys.set(rec.userId, unlockedKey);
    activeUnlockedPayloads.set(rec.userId, unlockedPayload);

    await appendVaultAuditEvent(
      'UNLOCK_PASSKEY_SUCCESS',
      `Cuenta desbloqueada offline con Passkey WebAuthn (UV=${verification.userVerified}, PRF=${Boolean(rec.passkeyPrfEnvelope)}).`,
      rec.userId,
      rec.deviceId
    );

    const unlockedSummary = toAccountSummary(updated, unlockedPayload);
    await this.refreshStatus(false);

    return {
      unlocked: true,
      errorCode: null,
      message: 'Cuenta desbloqueada localmente mediante Passkey.',
      remainingAttempts: rec.maxFailedAttempts,
      lockoutUntilUtc: null,
      retryAfterSeconds: 0,
      requiresOnlineRevalidation: false,
      account: unlockedSummary
    };
  },

  /** Alias compatible para llamadas previas. */
  async unlockWithBiometric(userId?: string): Promise<OfflineUnlockOutcome> {
    return await this.unlockWithPasskey(userId);
  },

  async refreshOnlineAuthorization(session: AuthSession): Promise<OfflineAccountSummary | null> {
    if (!isWebCryptoAndIndexedDbAvailable() || session.authMode === 'offline-local') {
      return null;
    }
    const isCurrent = DatabaseManager.captureContext();
    let existing = await securityVaultDb.accounts.get(session.idUsuario);
    if (!isCurrent()) return null;
    if (!existing) {
      await this.refreshStatus(true);
      return null;
    }
    const domainKey = DatabaseManager.getDataKey(session.idUsuario);
    if (domainKey && (existing.correo || existing.fotoPerfilUrl || existing.passkeyFallbackSnapshot)) {
      const protectedProfile = await protectLegacyVaultProfile(existing, domainKey);
      if (!isCurrent()) return null;
      const version = existing.keyVersion;
      await securityVaultDb.accounts.where('userId').equals(session.idUsuario).modify((live) => {
        if (!isCurrent() || live.keyVersion !== version) return;
        live.nombre = protectedProfile.nombre;
        live.correo = protectedProfile.correo;
        live.fotoPerfilUrl = protectedProfile.fotoPerfilUrl;
        live.passkeyFallbackSnapshot = protectedProfile.passkeyFallbackSnapshot;
        live.legacySnapshotArchive = protectedProfile.legacySnapshotArchive;
      });
      existing = await securityVaultDb.accounts.get(session.idUsuario) ?? protectedProfile;
    }
    const activeDek = activeUnlockedKeys.get(session.idUsuario);
    if (!activeDek) {
      await this.refreshStatus(true);
      return toAccountSummary(existing);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + existing.offlineTtlHours * 3_600_000).toISOString();

    const freshPayload: VaultPrivateAccountPayload = {
      userId: session.idUsuario,
      correo: session.correo,
      nombre: session.nombre,
      fotoPerfilUrl: session.fotoPerfilUrl ?? null,
      authorizedRanches: session.ranchos.map((r) => ({
        idRancho: r.idRancho,
        nombre: r.nombre,
        rol: r.rol
      })),
      configuracionJson: session.configuracion ? JSON.stringify(session.configuracion) : null
    };

    const encryptedPrivatePayload = await encryptPrivatePayload(
      activeDek,
      freshPayload,
      session.idUsuario,
      existing.keyVersion,
      'account-private-profile'
    );

    const updated: VaultAccountRecord = {
      ...existing,
      authorizedRanchesCount: session.ranchos.length,
      lastOnlineAuthAtUtc: nowIso,
      offlineExpiresAtUtc: expiresIso,
      dataSchemaVersion: CURRENT_LOCAL_SCHEMA_VERSION,
      localSessionState: 'online_authenticated',
      revocationReason: null,
      failedAttempts: 0,
      lockoutUntilMs: null,
      lastMonotonicClockMs: nowMs,
      encryptedPrivatePayload
    };

    const refreshed = await securityVaultDb.transaction('rw', [securityVaultDb.accounts, securityVaultDb.meta], async () => {
      if (!isCurrent()) return false;
      const live = await securityVaultDb.accounts.get(session.idUsuario);
      if (live?.keyVersion !== updated.keyVersion || await securityVaultDb.meta.get(localLockKey(session.idUsuario))) {
        return false;
      }
      await securityVaultDb.accounts.put(updated);
      if (!isCurrent()) throw new Error('La cuenta cambió durante la revalidación local.');
      await setActiveVaultUserId(session.idUsuario);
      return true;
    });
    if (!refreshed || !isCurrent()) return null;
    activeUnlockedPayloads.set(session.idUsuario, freshPayload);

    await appendVaultAuditEvent(
      'ONLINE_REVALIDATION_SUCCESS',
      `Vigencia offline renovada hasta ${expiresIso}.`,
      session.idUsuario,
      existing.deviceId
    );

    await this.refreshStatus(true);
    return toAccountSummary(updated, freshPayload);
  },

  async lockSession(userId?: string): Promise<void> {
    this.clearUnlockedAccountData();
    DatabaseManager.lockActiveDatabase();
    const targetId = userId ?? snapshot.activeAccount?.userId ?? (await getActiveVaultUserId());

    if (targetId && isWebCryptoAndIndexedDbAvailable()) {
      pendingLocalLocks.add(targetId);
      const enrolled = snapshot.enrolledAccounts.find((account) => account.userId === targetId);
      if (enrolled) updateSnapshot({ gateState: 'locked', activeAccount: enrolled });
      const rec = await securityVaultDb.transaction('rw', [securityVaultDb.accounts, securityVaultDb.meta], async () => {
        const existing = await securityVaultDb.accounts.get(targetId);
        if (existing && existing.localSessionState !== 'revoked') {
          await securityVaultDb.meta.put({ key: localLockKey(targetId), value: '1' });
          await securityVaultDb.accounts.update(targetId, {
            localSessionState: 'enrolled_locked',
            lastMonotonicClockMs: Date.now()
          });
          return existing;
        }
        return null;
      });
      pendingLocalLocks.delete(targetId);
      if (rec) {
        await appendVaultAuditEvent(
          'SESSION_LOCKED',
          'Sesión local bloqueada; claves DEK en memoria borradas y base de datos cerrada.',
          targetId,
          rec.deviceId
        );
      }
      await this.refreshStatus(false);
    } else {
      updateSnapshot({
        gateState: snapshot.hasEnrolledAccount ? 'locked' : 'no_account'
      });
    }
  },

  async switchActiveAccount(targetUserId: string): Promise<OfflineAccountSummary> {
    activeUnlockedKeys.clear();
    activeUnlockedPayloads.clear();
    DatabaseManager.lockActiveDatabase();

    const rec = await securityVaultDb.accounts.get(targetUserId);
    if (!rec) {
      throw new Error('La cuenta seleccionada no está vinculada en este dispositivo.');
    }
    await setActiveVaultUserId(targetUserId);
    await this.refreshStatus(false);
    return toAccountSummary(rec);
  },

  async revokeAccount(userId: string): Promise<void> {
    const key = await securityVaultDb.domainKeys.get(userId);
    if (key && !key.envelope) {
      throw new Error('Conéctate y sincroniza la cuenta antes de quitar el desbloqueo local. El PIN sigue protegiendo los cambios guardados en este dispositivo.');
    }
    activeUnlockedKeys.delete(userId);
    activeUnlockedPayloads.delete(userId);
    const rec = await securityVaultDb.accounts.get(userId);
    await securityVaultDb.accounts.delete(userId);

    const remaining = await securityVaultDb.accounts.toArray();
    await setActiveVaultUserId(remaining[0]?.userId ?? null);

    if (rec) {
      await appendVaultAuditEvent(
        'ACCOUNT_REVOKED',
        'Credenciales locales offline (PIN/Passkey/DEK) eliminadas. Operaciones pendientes en Outbox preservadas.',
        userId,
        rec.deviceId
      );
    }
    await this.refreshStatus(snapshot.gateState === 'online_authenticated');
  },

  async updateInactivityTimeout(userId: string, minutes: number): Promise<OfflineAccountSummary> {
    const rec = await securityVaultDb.accounts.get(userId);
    if (!rec) {
      throw new Error('No existe configuración offline para esta cuenta.');
    }
    const cleanMinutes = clampInactivityMinutes(minutes);
    const updated: VaultAccountRecord = {
      ...rec,
      inactivityTimeoutMinutes: cleanMinutes
    };
    await securityVaultDb.accounts.put(updated);
    await this.refreshStatus(snapshot.gateState === 'online_authenticated');
    return toAccountSummary(updated);
  },

  async logoutAndRemoveLocalAccess(userId: string): Promise<void> {
    activeUnlockedKeys.clear();
    activeUnlockedPayloads.clear();
    DatabaseManager.lockActiveDatabase();
    await this.revokeAccount(userId);
    await this.refreshStatus(false);
  },

  async markRevalidationRequired(reason: string, userId = snapshot.activeAccount?.userId): Promise<void> {
    activeUnlockedKeys.clear();
    activeUnlockedPayloads.clear();
    DatabaseManager.lockActiveDatabase();
    updateSnapshot({
      gateState: 'revalidation_required',
      revalidationReason: reason
    });
    if (userId && isWebCryptoAndIndexedDbAvailable()) {
      pendingLocalLocks.add(userId);
      await securityVaultDb.transaction('rw', [securityVaultDb.accounts, securityVaultDb.meta], async () => {
        const changed = await securityVaultDb.accounts.update(userId, {
          localSessionState: 'revoked',
          revocationReason: reason
        });
        if (changed) await securityVaultDb.meta.put({ key: localLockKey(userId), value: '1' });
      });
      pendingLocalLocks.delete(userId);
    }
  },

  dismissSetupOffer(): void {
    setupOfferDismissed = true;
    updateSnapshot({ setupOfferDismissed: true });
  },

  shouldOfferOfflineSetup(session: AuthSession | null): boolean {
    if (!session || session.authMode === 'offline-local') {
      return false;
    }
    if (setupOfferDismissed || !snapshot.supported) {
      return false;
    }
    return !snapshot.enrolledAccounts.some((acc) => acc.userId === session.idUsuario);
  },

  async recordSecurityEvent(
    eventType: string,
    detail: string,
    userId?: string | null
  ): Promise<void> {
    if (!isWebCryptoAndIndexedDbAvailable()) return;
    try {
      const deviceId = await this.getDeviceId();
      await appendVaultAuditEvent(
        eventType,
        detail,
        userId ?? snapshot.activeAccount?.userId ?? null,
        deviceId
      );
    } catch {
      // No interrumpir flujo operativo
    }
  },

  async listSecurityEvents(limit = 30): Promise<SecurityAuditEventDto[]> {
    if (!isWebCryptoAndIndexedDbAvailable()) return [];
    try {
      const rows = await securityVaultDb.auditEvents
        .orderBy('id')
        .reverse()
        .limit(limit)
        .toArray();
      return rows.reverse().map((r) => ({
        timestampUtcMs: r.timestampUtcMs,
        eventType: r.eventType,
        userId: r.userId,
        deviceId: r.deviceId,
        detail: r.detail
      }));
    } catch {
      return [];
    }
  },

  __setPbkdf2IterationsForTests(iterations: number | null): void {
    pbkdf2IterationsOverride = iterations;
  },

  async __resetForTests(): Promise<void> {
    pbkdf2IterationsOverride = null;
    pendingLocalLocks.clear();
    activeUnlockedKeys.clear();
    activeUnlockedPayloads.clear();
    cachedDeviceId = null;
    setupOfferDismissed = false;
    try {
      await securityVaultDb.accounts.clear();
      await securityVaultDb.domainKeys.clear();
      await securityVaultDb.meta.clear();
      await securityVaultDb.auditEvents.clear();
    } catch {
      // Ignorar si IndexedDB no está abierto
    }
    snapshot = {
      initialized: false,
      supported: false,
      gateState: 'uninitialized',
      deviceId: null,
      storageBackend: 'Web Crypto API (PBKDF2-SHA256 + AES-256-GCM) + IndexedDB',
      hardwareBacked: false,
      webAuthnSupport: null,
      hasEnrolledAccount: false,
      activeAccount: null,
      enrolledAccounts: [],
      revalidationReason: null,
      vaultIntegrityError: null,
      setupOfferDismissed: false
    };
    notifyListeners();
  }
};
