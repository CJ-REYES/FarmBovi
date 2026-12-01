import Dexie, { type Table } from 'dexie';
import { generateUuid } from '../uuid';
import type {
  EncryptedBlobPayload,
  PinWrappedKeyEnvelope,
  PrfWrappedKeyEnvelope
} from './local-crypto';
import type { StoredPasskeyCredential } from './webauthn-local';

export const SECURITY_VAULT_DB_NAME = 'GanaBiviSecurityVault';

export type VaultSessionState =
  | 'enrolled_locked'
  | 'unlocked_offline'
  | 'online_authenticated'
  | 'locked_out'
  | 'expired'
  | 'clock_tampered'
  | 'revoked';

export interface VaultPrivateAccountPayload {
  userId: string;
  correo: string;
  nombre: string;
  fotoPerfilUrl: string | null;
  authorizedRanches: Array<{
    idRancho: string;
    nombre: string;
    rol: string;
  }>;
  configuracionJson: string | null;
}

export interface VaultAccountRecord {
  userId: string;
  deviceId: string;
  correo: string;
  nombre: string;
  fotoPerfilUrl: string | null;
  authorizedRanchesCount: number;
  enrolledAtUtc: string;
  lastOnlineAuthAtUtc: string;
  offlineExpiresAtUtc: string;
  offlineTtlHours: number;
  inactivityTimeoutMinutes: number;
  dataSchemaVersion: number;
  keyVersion: number;
  localSessionState: VaultSessionState;
  revocationReason: string | null;
  failedAttempts: number;
  maxFailedAttempts: number;
  lockoutUntilMs: number | null;
  lastMonotonicClockMs: number;
  pinEnvelope: PinWrappedKeyEnvelope;
  passkeyCredential: StoredPasskeyCredential | null;
  passkeyPrfEnvelope: PrfWrappedKeyEnvelope | null;
  /**
   * Copia de respaldo del snapshot público mínimo solo cuando el autenticador WebAuthn
   * no soporta extensión `prf` para envolver la DEK; el payload completo siempre
   * permanece cifrado con AES-256-GCM en `encryptedPrivatePayload`.
   */
  encryptedPrivatePayload: EncryptedBlobPayload;
  /**
   * Metadatos mínimos de sesión local autorizada cuando una Passkey sin soporte PRF
   * valida criptográficamente su firma ECDSA/RSA (sin guardar claves ni tokens).
   */
  passkeyFallbackSnapshot: VaultPrivateAccountPayload | null;
}

export interface VaultMetaRecord {
  key: string;
  value: string;
}

export interface VaultAuditEventRecord {
  id?: number;
  timestampUtcMs: number;
  eventType: string;
  userId: string | null;
  deviceId: string | null;
  detail: string;
}

class GanaBiviSecurityVaultDB extends Dexie {
  accounts!: Table<VaultAccountRecord, string>;
  meta!: Table<VaultMetaRecord, string>;
  auditEvents!: Table<VaultAuditEventRecord, number>;

  constructor() {
    super(SECURITY_VAULT_DB_NAME);
    this.version(1).stores({
      accounts: 'userId, correo, localSessionState, lastOnlineAuthAtUtc',
      meta: 'key',
      auditEvents: '++id, timestampUtcMs, eventType, userId'
    });
  }
}

export const securityVaultDb = new GanaBiviSecurityVaultDB();

const DEVICE_ID_META_KEY = 'pwa_device_id';
const ACTIVE_ACCOUNT_META_KEY = 'active_user_id';
const MAX_AUDIT_ROWS = 200;

export async function getOrCreateVaultDeviceId(): Promise<string> {
  const existing = await securityVaultDb.meta.get(DEVICE_ID_META_KEY);
  if (existing?.value) {
    return existing.value;
  }
  const created = generateUuid();
  await securityVaultDb.meta.put({ key: DEVICE_ID_META_KEY, value: created });
  return created;
}

export async function getActiveVaultUserId(): Promise<string | null> {
  const row = await securityVaultDb.meta.get(ACTIVE_ACCOUNT_META_KEY);
  return row?.value || null;
}

export async function setActiveVaultUserId(userId: string | null): Promise<void> {
  if (!userId) {
    await securityVaultDb.meta.delete(ACTIVE_ACCOUNT_META_KEY);
    return;
  }
  await securityVaultDb.meta.put({ key: ACTIVE_ACCOUNT_META_KEY, value: userId });
}

export async function appendVaultAuditEvent(
  eventType: string,
  detail: string,
  userId: string | null,
  deviceId: string | null
): Promise<VaultAuditEventRecord> {
  const record: VaultAuditEventRecord = {
    timestampUtcMs: Date.now(),
    eventType,
    userId,
    deviceId,
    detail
  };
  await securityVaultDb.auditEvents.add(record);

  // Recortar historial para evitar crecimiento ilimitado
  const count = await securityVaultDb.auditEvents.count();
  if (count > MAX_AUDIT_ROWS) {
    const oldest = await securityVaultDb.auditEvents
      .orderBy('id')
      .limit(count - MAX_AUDIT_ROWS)
      .primaryKeys();
    await securityVaultDb.auditEvents.bulkDelete(oldest);
  }
  return record;
}

/**
 * Calcula el retraso progresivo en segundos ante intentos fallidos de PIN.
 * Persistido en IndexedDB para evitar omisiones manipulando React o localStorage.
 */
export function computeProgressiveLockoutSeconds(failedAttempts: number): number {
  if (failedAttempts <= 2) return 0;
  if (failedAttempts === 3) return 15;
  if (failedAttempts === 4) return 30;
  if (failedAttempts === 5) return 60;
  if (failedAttempts <= 7) return 300;
  return 900;
}
