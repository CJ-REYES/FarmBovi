import { authApi } from '../api';
import {
  decryptPrivatePayload, encryptPrivatePayload, exportAccountDataKey, generateAccountDataKey, importAccountDataKey
} from './local-crypto';
import { securityVaultDb, type VaultAccountRecord } from './pwa-vault.db';

const OFFLINE_PURPOSE = 'indexeddb-data-key';

export function requireSecureStorage(): void {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Abre GanaBivi mediante HTTPS para proteger los datos guardados en este dispositivo. En desarrollo también puedes usar localhost.');
  }
}

export function wrapOfflineDomainKey(userId: string, profileKey: CryptoKey, version: number, domainKey: CryptoKey) {
  return exportAccountDataKey(domainKey).then((value) =>
    encryptPrivatePayload(profileKey, value, userId, version, OFFLINE_PURPOSE)
  );
}

async function unwrapOfflineDomainKey(account: VaultAccountRecord, profileKey: CryptoKey): Promise<CryptoKey> {
  const envelope = account.offlineDomainKey;
  if (envelope?.purpose !== OFFLINE_PURPOSE || envelope.keyVersion !== account.keyVersion) {
    throw new Error('La clave de los datos locales no está vinculada al desbloqueo de esta cuenta. Conéctate y actualiza tu PIN en Perfil.');
  }
  return importAccountDataKey(await decryptPrivatePayload<string>(profileKey, envelope, account.userId));
}

export async function getOnlineDomainKey(
  userId: string, token?: string, localKey?: CryptoKey, isCurrent = () => true
): Promise<CryptoKey> {
  requireSecureStorage();
  const existing = await securityVaultDb.domainKeys.get(userId);
  if (!isCurrent()) throw new DOMException('La cuenta activa cambió.', 'AbortError');
  if (existing && !existing.envelope && !localKey) {
    throw new Error('Desbloquea los datos locales con tu PIN para vincularlos a la sesión de este dispositivo.');
  }
  const response = await authApi.openLocalStorageKey(userId, existing?.envelope
    ? { envelope: existing.envelope }
    : localKey ? { dataKey: await exportAccountDataKey(localKey) } : {}, token);
  if (!isCurrent()) throw new DOMException('La cuenta activa cambió.', 'AbortError');
  if (typeof response?.envelope !== 'string' || !response.envelope) throw new Error('La API no devolvió el sobre de la clave de datos.');
  const key = await importAccountDataKey(response.dataKey);
  if (existing?.envelope) return key;

  const selected = await securityVaultDb.transaction('rw', securityVaultDb.domainKeys, async () => {
    const stored = await securityVaultDb.domainKeys.get(userId);
    if (stored?.envelope || (!existing && stored)) return stored;
    if (!isCurrent()) throw new DOMException('La cuenta activa cambió.', 'AbortError');
    const next = { userId, envelope: response.envelope };
    await securityVaultDb.domainKeys.put(next);
    return next;
  });
  // If two tabs provisioned a key, recover the winner instead of overwriting it.
  return selected.envelope === response.envelope ? key : getOnlineDomainKey(userId, token, localKey, isCurrent);
}

export async function linkOnlineDomainKey(userId: string, key: CryptoKey, isCurrent: () => boolean): Promise<void> {
  if (!(await securityVaultDb.domainKeys.get(userId))?.envelope) {
    await getOnlineDomainKey(userId, undefined, key, isCurrent);
  }
}

export async function getOfflineDomainKey(account: VaultAccountRecord, profileKey: CryptoKey, isCurrent: () => boolean): Promise<CryptoKey> {
  if (account.offlineDomainKey) return unwrapOfflineDomainKey(account, profileKey);
  const { userId } = account;
  const existing = await securityVaultDb.domainKeys.get(userId);
  if (existing && (!existing.envelope || typeof navigator === 'undefined' || !navigator.onLine)) {
    throw new Error('Conéctate e inicia sesión para vincular el cifrado de los datos locales a tu PIN en Perfil.');
  }
  const key = existing ? await getOnlineDomainKey(userId, undefined, undefined, isCurrent) : await generateAccountDataKey();
  const wrapped = await wrapOfflineDomainKey(userId, profileKey, account.keyVersion, key);
  const selected = await securityVaultDb.transaction('rw', [securityVaultDb.domainKeys, securityVaultDb.accounts], async () => {
    const stored = await securityVaultDb.domainKeys.get(userId);
    const live = await securityVaultDb.accounts.get(userId);
    if (!isCurrent() || live?.keyVersion !== account.keyVersion) throw new DOMException('La cuenta o su clave local cambiaron.', 'AbortError');
    if (live.offlineDomainKey) return live;
    if (!existing && stored) throw new Error('La clave local cambió en otra ventana. Vuelve a desbloquear.');
    if (!stored) await securityVaultDb.domainKeys.add({ userId, envelope: null });
    const updated = { ...live, offlineDomainKey: wrapped };
    await securityVaultDb.accounts.put(updated);
    return updated;
  });
  return selected.offlineDomainKey === wrapped ? key : unwrapOfflineDomainKey(selected, profileKey);
}
