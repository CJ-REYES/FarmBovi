import { beforeEach, describe, expect, it, vi } from 'vitest';
import Dexie from 'dexie';
import { ApiError, authApi } from '../api';
import { DatabaseManager } from '../database/db';
import { getOnlineDomainKey, linkOnlineDomainKey } from './domain-data-key';
import { exportAccountDataKey, generateAccountDataKey } from './local-crypto';
import { securityVaultDb } from './pwa-vault.db';

const userId = 'synthetic-storage-key-recovery';
const operationId = 'synthetic-queued-operation';
const oldEnvelope = 'sealed-by-original-ring';
const replyAfterRestore = 'sealed-by-recovered-ring';

describe('recuperación del sobre de IndexedDB', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    DatabaseManager.lockActiveDatabase();
    await Dexie.delete(DatabaseManager.getDatabaseNameForUser(userId));
    await securityVaultDb.domainKeys.delete(userId);
    await securityVaultDb.domainKeys.add({ userId, envelope: oldEnvelope });
  });

  it('conserva el sobre y la cola cifrada cuando se perdió el anillo y falta una clave local válida', async () => {
    const localKey = await generateAccountDataKey();
    const active = DatabaseManager.activateForUser(userId, localKey);
    await active.outbox.add({
      id: operationId, idOperacion: operationId, idUsuario: userId, idEntidad: 'synthetic-expediente',
      entidad: 'cattle', tipoOperacion: 'CREATE', payload: { notes: 'Pendiente sintético' },
      estado: 'pending', fechaCreacion: new Date().toISOString(), intentos: 0, versionBase: null,
      ultimoError: null, proximoIntento: null
    });
    vi.spyOn(authApi, 'openLocalStorageKey').mockRejectedValue(
      new ApiError('No se puede abrir el sobre', 400, { errorCode: 'LOCAL_STORAGE_ENVELOPE_UNAVAILABLE' })
    );
    await expect(getOnlineDomainKey(userId, 'authenticated-token')).rejects.toMatchObject({
      name: 'LocalStorageKeyRecoveryError'
    });
    expect(await securityVaultDb.domainKeys.get(userId)).toEqual({ userId, envelope: oldEnvelope });
    expect(await active.outbox.get(operationId)).toMatchObject({ payload: { notes: 'Pendiente sintético' } });
    active.close();
    DatabaseManager.lockActiveDatabase();
  });

  it('restaura el mismo material del PIN cuando el sobre original ya no abre', async () => {
    const localKey = await generateAccountDataKey();
    const dataKey = await exportAccountDataKey(localKey);
    const opens = vi.spyOn(authApi, 'openLocalStorageKey')
      .mockRejectedValueOnce(new ApiError('No se puede abrir el sobre', 400, { errorCode: 'LOCAL_STORAGE_ENVELOPE_UNAVAILABLE' }))
      .mockResolvedValueOnce({ envelope: replyAfterRestore, dataKey });
    await expect(linkOnlineDomainKey(userId, localKey, () => true)).resolves.toBeUndefined();
    expect(opens.mock.calls.map((call) => call[1])).toEqual([{ envelope: oldEnvelope }, { dataKey }]);
    expect(await securityVaultDb.domainKeys.get(userId)).toEqual({ userId, envelope: replyAfterRestore });
  });

  it('impide crear una clave si se perdió la entrada de bóveda pero siguen presentes los datos protegidos', async () => {
    const key = await generateAccountDataKey();
    const active = DatabaseManager.activateForUser(userId, key);
    await active.protectExistingRows();
    await active.outbox.put({
      id: operationId, idOperacion: operationId, idUsuario: userId, idEntidad: 'synthetic-expediente',
      entidad: 'cattle', tipoOperacion: 'CREATE', payload: { notes: 'Solo la llave original puede leerme' },
      estado: 'pending', fechaCreacion: new Date().toISOString(), intentos: 0, versionBase: null,
      ultimoError: null, proximoIntento: null
    });
    await securityVaultDb.domainKeys.delete(userId);
    DatabaseManager.lockActiveDatabase();
    const requests = vi.spyOn(authApi, 'openLocalStorageKey').mockResolvedValue({
      envelope: 'un-sobre-distinto', dataKey: await exportAccountDataKey(await generateAccountDataKey())
    });
    await expect(getOnlineDomainKey(userId, 'authenticated-token')).rejects.toMatchObject({
      name: 'LocalStorageKeyRecoveryError'
    });
    expect(requests).not.toHaveBeenCalled();
    expect(await securityVaultDb.domainKeys.get(userId)).toBeUndefined();
  });

  it('retiene el sobre si cambió la cuenta antes de guardar la recuperación', async () => {
    const localKey = await generateAccountDataKey();
    const dataKey = await exportAccountDataKey(localKey);
    let current = true;
    vi.spyOn(authApi, 'openLocalStorageKey')
      .mockRejectedValueOnce(new ApiError('No se puede abrir el sobre', 400, { errorCode: 'LOCAL_STORAGE_ENVELOPE_UNAVAILABLE' }))
      .mockImplementationOnce(async () => {
        current = false;
        return { envelope: replyAfterRestore, dataKey };
      });
    await expect(linkOnlineDomainKey(userId, localKey, () => current)).rejects.toMatchObject({ name: 'AbortError' });
    expect(await securityVaultDb.domainKeys.get(userId)).toEqual({ userId, envelope: oldEnvelope });
  });
});
