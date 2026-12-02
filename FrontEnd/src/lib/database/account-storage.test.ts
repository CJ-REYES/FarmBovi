/// <reference types="node" />
import type { AuthSession } from '../../types/auth';
import { mockLocalStorageKeyApi } from '../../test/mock-local-storage-key';
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetchBlob, apiRequest, authApi, PERSISTED_SESSION_META_KEY, ranchesApi } from '../api';
import { DatabaseManager, DEFAULT_LOCAL_DB_NAME, FarmBoviLocalDB, LocalDatabaseLockedError, db } from './db';
import { MigrationService } from './migration-service';
import { MediaRepository } from './repositories/media.repository';
import { OutboxRepository } from './repositories/outbox.repository';
import { readLocalBlobBytes } from './private-rows';
import type { LocalMedia, LocalOutboxQueue, LocalSyncConflict } from './schema';
import { PushSyncEngine } from '../../services/sync/push-sync.engine';
import { SyncPullEngine } from '../../services/sync/sync-pull.engine';
import { setAuthSessionContext } from '../auth-session-context';
import { AuthService } from '../../services/auth.service';
import { generateAccountDataKey } from '../security/local-crypto';

const A = 'a0000000-0000-4000-8000-000000000001';
const B = 'a0000000-0000-4000-8000-000000000002';
const RANCH = 'a0000000-0000-4000-8000-000000000003';
const at = '2026-11-29T12:00:00.000Z';

async function createHistoricalLot(source: FarmBoviLocalDB, owner: string | null, label: string) {
  const id = crypto.randomUUID();
  const opId = crypto.randomUUID();
  const lot = {
    id, ranchId: RANCH, nombre: label, capacidad: 12, estado: 'Activo',
    syncStatus: 'pending' as const, createdAt: at, updatedAt: at, deletedAt: null
  };
  const operation: LocalOutboxQueue = {
    id: opId, idOperacion: opId, entidad: 'lots', idEntidad: id, tipoOperacion: 'CREATE',
    idUsuario: owner, idRancho: RANCH, versionBase: 3, payload: { id, idRancho: RANCH },
    estado: 'retryable', intentos: 2, ultimoError: 'Timeout', proximoIntento: at, fechaCreacion: at
  };
  await source.lots.put(lot);
  await source.outbox.put(operation);
  return { lot, operation };
}

describe('Almacenamiento por cuenta', () => {
  beforeEach(() => {
    mockLocalStorageKeyApi();
    AuthService.logout({ skipServerCall: true });
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
  afterEach(async () => {
    AuthService.logout({ skipServerCall: true });
    DatabaseManager.lockActiveDatabase();
    for (const name of [DEFAULT_LOCAL_DB_NAME, ...[A, B].map((id) => DatabaseManager.getDatabaseNameForUser(id))]) {
      await new FarmBoviLocalDB(name).delete();
    }
    DatabaseManager.resetToDefaultDatabase();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('recupera solo el historial verificable y conserva el archivo histórico intacto', async () => {
    const legacy = new FarmBoviLocalDB();
    const first = await createHistoricalLot(legacy, A, 'A');
    const second = await createHistoricalLot(legacy, B, 'B');
    const ambiguous = await createHistoricalLot(legacy, null, 'Sin titular');
    const mixed = await createHistoricalLot(legacy, A, 'Historial compartido');
    const mixedId = crypto.randomUUID();
    await legacy.outbox.add({
      ...mixed.operation, id: mixedId, idOperacion: mixedId, idUsuario: B, tipoOperacion: 'UPDATE'
    });
    await legacy.syncCheckpoints.put({ entidad: 'lots', cursorOpaco: 'histórico', actualizadoEn: at });

    const targetA = DatabaseManager.activateForUser(A);
    await MigrationService.importOwnedHistory(targetA, A);
    await MigrationService.importOwnedHistory(targetA, A);
    expect(await db.outbox.toArray()).toEqual([first.operation]);
    expect(await db.lots.toArray()).toEqual([first.lot]);
    expect(await db.syncCheckpoints.count()).toBe(0);

    const targetB = DatabaseManager.activateForUser(B);
    await MigrationService.importOwnedHistory(targetB, B);
    expect(await db.outbox.toArray()).toEqual([second.operation]);
    expect(await db.lots.toArray()).toEqual([second.lot]);
    expect(await legacy.outbox.count()).toBe(5);
    expect(await legacy.lots.get(ambiguous.lot.id)).toEqual(ambiguous.lot);
    expect(await legacy.syncCheckpoints.count()).toBe(1);

    const restored = DatabaseManager.activateForUser(A);
    await restored.outbox.delete(first.operation.id);
    await MigrationService.importOwnedHistory(restored, A);
    expect(await restored.outbox.count()).toBe(0);
    expect(await legacy.outbox.get(first.operation.id)).toEqual(first.operation);
    legacy.close();
  });

  it('revierte y puede repetir la importación después de una interrupción', async () => {
    const legacy = new FarmBoviLocalDB();
    const first = await createHistoricalLot(legacy, A, 'Importación interrumpida');
    const target = DatabaseManager.activateForUser(A);
    const fail = () => { throw new Error('Interrupción de prueba'); };
    target.localMigrations.hook('creating', fail);
    await expect(MigrationService.importOwnedHistory(target, A)).rejects.toThrow('Interrupción');
    expect(await target.lots.count()).toBe(0);
    expect(await target.outbox.count()).toBe(0);
    target.localMigrations.hook('creating').unsubscribe(fail);

    await MigrationService.importOwnedHistory(target, A);
    expect(await target.lots.get(first.lot.id)).toEqual(first.lot);
    expect(await target.outbox.get(first.operation.id)).toEqual(first.operation);
    legacy.close();
  });

  it('sella el historial de titularidad demostrada y conserva entradas ambiguas en su archivo original', async () => {
    const legacy = new FarmBoviLocalDB();
    const owned = await createHistoricalLot(legacy, A, 'Historial propio');
    const ambiguous = await createHistoricalLot(legacy, null, 'Historial sin cuenta');
    const key = await generateAccountDataKey();
    const target = DatabaseManager.activateForUser(A, key);
    await target.protectExistingRows();
    await MigrationService.importOwnedHistory(target, A);
    await MigrationService.protectOwnedArchive(target, A);
    await MigrationService.protectOwnedArchive(target, A);

    expect(await target.historicalArchive.toArray()).toEqual([expect.objectContaining({
      operations: [owned.operation], entity: owned.lot
    })]);
    expect(await target.outbox.get(owned.operation.id)).toEqual(owned.operation);
    expect(await legacy.outbox.get(owned.operation.id)).toBeUndefined();
    expect(await legacy.lots.get(ambiguous.lot.id)).toEqual(ambiguous.lot);

    const raw = new FarmBoviLocalDB(target.name);
    const store = raw.table('historicalArchive');
    const rows = await store.toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('operations');
    raw.close();
    legacy.close();
  });

  it('preserva fotos, conflictos huérfanos, caché y checkpoints cuyo titular no puede demostrar', async () => {
    // fake-indexeddb clones with Node structuredClone, which recognizes Node's Blob.
    vi.stubGlobal('Blob', NodeBlob);
    const legacy = new FarmBoviLocalDB();
    try {
      const uncertain = await createHistoricalLot(legacy, A, 'Titularidad contradictoria');
      const orphan = await createHistoricalLot(legacy, null, 'Caché de servidor');
      await legacy.outbox.delete(orphan.operation.id);
      const orphanOperation = crypto.randomUUID();
      const conflict: LocalSyncConflict = {
        idConflicto: crypto.randomUUID(), idOperacion: orphanOperation, entidad: 'lots',
        idEntidad: uncertain.lot.id, operacionLocal: {
          ...uncertain.operation, id: orphanOperation, idOperacion: orphanOperation, idUsuario: B
        },
        datosLocales: { nombre: uncertain.lot.nombre }, estadoServidor: null, versionBase: 1,
        tipoConflicto: 'VERSION_MISMATCH', estadoResolucion: 'pendiente', fechaDeteccion: at
      };
      await legacy.syncConflicts.add(conflict);
      const photoBytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
      const photo: LocalMedia = {
        id: crypto.randomUUID(), ranchId: RANCH, cattleId: crypto.randomUUID(), entidadRelacionada: 'cattle',
        tipo: 'FotoPerfil', nombreArchivo: 'sintetica.jpg', mimeType: 'image/jpeg', tamanoBytes: photoBytes.length,
        blobData: new Blob([photoBytes], { type: 'image/jpeg' }), estadoArchivo: 'pendiente_subida',
        intentosSubida: 0, fechaCaptura: at, createdAt: at, updatedAt: at, syncStatus: 'pending'
      };
      await legacy.media.add(photo);
      const photoOperationId = crypto.randomUUID();
      const photoOperation: LocalOutboxQueue = {
        ...orphan.operation, id: photoOperationId, idOperacion: photoOperationId,
        entidad: 'media', idEntidad: photo.id, payload: { nombreArchivo: photo.nombreArchivo }
      };
      await legacy.outbox.add(photoOperation);
      await legacy.syncCheckpoints.add({ entidad: 'lots', cursorOpaco: 'cursor-compartido', actualizadoEn: at });

      for (const userId of [A, B]) {
        const target = DatabaseManager.activateForUser(userId, await generateAccountDataKey());
        await target.protectExistingRows();
        await MigrationService.importOwnedHistory(target, userId);
        await MigrationService.protectOwnedArchive(target, userId);
        expect(await target.lots.count()).toBe(0);
        expect(await target.media.count()).toBe(0);
        expect(await target.outbox.count()).toBe(0);
        expect(await target.syncConflicts.count()).toBe(0);
        expect(await target.syncCheckpoints.count()).toBe(0);
        expect(await target.historicalArchive.count()).toBe(0);
      }

      expect(await legacy.outbox.get(uncertain.operation.id)).toEqual(uncertain.operation);
      expect(await legacy.outbox.get(photoOperation.id)).toEqual(photoOperation);
      expect(await legacy.syncConflicts.get(conflict.idConflicto)).toEqual(conflict);
      expect(await legacy.lots.bulkGet([uncertain.lot.id, orphan.lot.id])).toEqual([uncertain.lot, orphan.lot]);
      expect(await legacy.syncCheckpoints.get('lots')).toHaveProperty('cursorOpaco', 'cursor-compartido');
      const storedPhoto = await legacy.media.get(photo.id);
      expect(storedPhoto).toMatchObject({ nombreArchivo: photo.nombreArchivo, mimeType: photo.mimeType });
      expect(new Uint8Array(await readLocalBlobBytes(storedPhoto!.blobData!))).toEqual(photoBytes);
    } finally {
      legacy.close();
    }
  });

  it('impide migrar el historial a la base compartida o a otra cuenta', async () => {
    const legacy = new FarmBoviLocalDB();
    try {
      const owned = await createHistoricalLot(legacy, A, 'Historial de A');
      const target = DatabaseManager.activateForUser(B, await generateAccountDataKey());
      await expect(MigrationService.importOwnedHistory(legacy, A)).rejects.toBeInstanceOf(LocalDatabaseLockedError);
      await expect(MigrationService.importOwnedHistory(target, A)).rejects.toBeInstanceOf(LocalDatabaseLockedError);
      await expect(MigrationService.protectOwnedArchive(target, A)).rejects.toBeInstanceOf(LocalDatabaseLockedError);
      expect(await target.outbox.count()).toBe(0);
      expect(await target.historicalArchive.count()).toBe(0);
      expect(await legacy.outbox.get(owned.operation.id)).toEqual(owned.operation);
    } finally {
      legacy.close();
    }
  });

  it('cancela respuestas HTTP y archivos demorados de la cuenta anterior', async () => {
    DatabaseManager.activateForUser(A);
    const callbacks: Array<(response: Response) => void> = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      new Promise((resolve) => callbacks.push(resolve))
    );
    const pull = apiRequest('/sync/cambios');
    const photo = apiFetchBlob('/api/media/archivos/synthetic/contenido');
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    for (const [, options] of fetchMock.mock.calls) {
      expect(new Headers(options?.headers).get('X-Expected-User-Id')).toBe(A);
    }
    DatabaseManager.lockActiveDatabase();
    DatabaseManager.activateForUser(B);
    for (const [, options] of fetchMock.mock.calls) expect(options?.signal?.aborted).toBe(true);
    const results = Promise.allSettled([pull, photo]);
    callbacks[0](new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    callbacks[1](new Response('foto sintética'));
    expect((await results).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(await db.cattle.count()).toBe(0);
    expect(await db.media.count()).toBe(0);
  });

  it('no guarda una captura que termina de preparar su huella después de cambiar de cuenta', async () => {
    const activeA = DatabaseManager.activateForUser(A);
    const file = new Blob(['foto sintética'], { type: 'image/jpeg' });
    let finishReading!: (bytes: ArrayBuffer) => void;
    const read = vi.fn(() => new Promise<ArrayBuffer>((resolve) => { finishReading = resolve; }));
    Object.defineProperty(file, 'arrayBuffer', { value: read });
    vi.stubGlobal('crypto', { subtle: { digest: async () => new ArrayBuffer(32) } });

    setAuthSessionContext({ idUsuario: A, ranchos: [{ idRancho: RANCH, rol: 'Administrador' }] } as AuthSession);
    const pending = MediaRepository.saveCapture({ fileOrBlob: file, tipo: 'FotoPerfil', ranchId: RANCH });
    expect(read).toHaveBeenCalledOnce();
    setAuthSessionContext(null);
    DatabaseManager.activateForUser(B);
    const rejection = expect(pending).rejects.toBeInstanceOf(LocalDatabaseLockedError);
    finishReading(new ArrayBuffer(4));
    await rejection;
    expect(await db.media.count()).toBe(0);
    expect(await db.outbox.count()).toBe(0);

    const original = new FarmBoviLocalDB(activeA.name);
    expect(await original.media.count()).toBe(0);
    expect(await original.outbox.count()).toBe(0);
    original.close();
  });

  it('no aplica a la nueva cuenta un recibo iniciado en la Outbox anterior', async () => {
    const activeA = DatabaseManager.activateForUser(A);
    const { operation, lot } = await createHistoricalLot(activeA, A, 'Pendiente en A');
    const otherOperation = { ...operation, idUsuario: B };
    const otherLot = { ...lot, nombre: 'Pendiente en B' };
    const preparedB = new FarmBoviLocalDB(DatabaseManager.getDatabaseNameForUser(B));
    await preparedB.transaction('rw', [preparedB.outbox, preparedB.lots], async () => {
      await preparedB.outbox.add(otherOperation);
      await preparedB.lots.add(otherLot);
    });
    preparedB.close();

    vi.spyOn(activeA.outbox, 'get').mockResolvedValueOnce(operation);
    const receipt = OutboxRepository.markConfirmed({ idOperacion: operation.idOperacion, versionServidor: 7 });
    const activeB = DatabaseManager.activateForUser(B);
    await receipt;
    expect(await activeB.outbox.get(operation.idOperacion)).toEqual(otherOperation);
    expect(await activeB.lots.get(lot.id)).toEqual(otherLot);
  });

  it('aísla Push y Pull activos durante un cambio de cuenta en el mismo rancho', async () => {
    const activeA = DatabaseManager.activateForUser(A);
    setAuthSessionContext({
      idUsuario: A, authMode: 'bearer', token: '', expiraEn: new Date(Date.now() + 60_000).toISOString(),
      nombre: 'Usuario A', correo: 'a@farmbovi.test', ranchos: [{ idRancho: RANCH, nombre: 'Rancho', rol: 'Operador' }]
    });
    const { operation, lot } = await createHistoricalLot(activeA, A, 'Pendiente en A');
    await db.outbox.update(operation.idOperacion, { estado: 'pending', proximoIntento: null });
    const callbacks = new Map<string, (response: Response) => void>();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) =>
      new Promise((resolve) => {
        expect(new Headers(options?.headers).get('X-Expected-User-Id')).toBe(A);
        callbacks.set(String(url).split('?')[0], resolve);
      })
    );
    const push = PushSyncEngine.processSingleOperation(
      { ...operation, estado: 'pending', proximoIntento: null }, new Set([RANCH]), A
    );
    const pull = SyncPullEngine.pullEntity('lots', { ranchId: RANCH });
    await vi.waitFor(() => expect(callbacks.size).toBe(2));

    DatabaseManager.activateForUser(B);
    // Usar los mismos UUID permite detectar si una respuesta de A modifica filas de B.
    await db.lots.put({ ...lot, nombre: 'Fila de B' });
    await db.outbox.put({ ...operation, idUsuario: B, intentos: 0 });
    callbacks.get('/api/sync/operaciones')!(
      new Response('{}', { status: 201, headers: { 'Content-Type': 'application/json' } })
    );
    callbacks.get('/api/sync/cambios')!(
      new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    );
    expect(await push).toBe('FOREIGN_USER_SKIPPED');
    expect((await pull).status).toBe('session_changed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await db.lots.get(lot.id)).toMatchObject({ nombre: 'Fila de B', syncStatus: 'pending' });
    expect(await db.outbox.get(operation.idOperacion)).toEqual({ ...operation, idUsuario: B, intentos: 0 });
    expect(await db.syncCheckpoints.count()).toBe(0);
    expect(await db.syncMetadata.count()).toBe(0);
    const restoredA = DatabaseManager.activateForUser(A);
    expect(await restoredA.lots.get(lot.id)).toEqual(lot);
    expect(await restoredA.outbox.get(operation.idOperacion))
      .toMatchObject({ idUsuario: A, estado: 'processing', intentos: operation.intentos });
  });

  it('al recibir un cambio de otra pestaña bloquea la cuenta anterior antes de restaurar la nueva', async () => {
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    const ranch = { idRancho: RANCH, nombre: 'Rancho compartido', rol: 'Operador' };
    vi.spyOn(authApi, 'login').mockResolvedValueOnce({
      token: 'bearer-de-prueba-a', expiraEn: expires, idUsuario: A, nombre: 'A', ranchos: [ranch]
    });
    vi.spyOn(ranchesApi, 'list').mockResolvedValueOnce([]);
    await AuthService.login('a@example.invalid', 'credencial-sintetica');
    const oldAccount = DatabaseManager.activateForUser(A);
    const existing = await createHistoricalLot(oldAccount, A, 'Pendiente en pestaña anterior');
    const old = DatabaseManager.captureContext();
    let respond!: (value: Awaited<ReturnType<typeof authApi.getSession>>) => void;
    const server = vi.spyOn(authApi, 'getSession').mockImplementationOnce(() =>
      new Promise((resolve) => { respond = resolve; })
    );
    const stop = AuthService.startLifecycleListeners();
    try {
      const next = { expiraEn: expires, idUsuario: B, nombre: 'B', ranchos: [ranch] };
      const json = JSON.stringify(next);
      window.localStorage.setItem(PERSISTED_SESSION_META_KEY, json);
      window.dispatchEvent(new StorageEvent('storage', { key: PERSISTED_SESSION_META_KEY, newValue: json }));
      expect(AuthService.getSnapshot()).toBeNull();
      expect(DatabaseManager.isLocked()).toBe(true);
      expect(old()).toBe(false);
      expect(() => db.lots).toThrow();
      await vi.waitFor(() => expect(server).toHaveBeenCalledTimes(1));

      respond(next);
      await AuthService.bootstrapSession();
      expect(AuthService.getSnapshot()?.idUsuario).toBe(B);
      expect(await db.lots.get(existing.lot.id)).toBeUndefined();
      expect(await db.outbox.get(existing.operation.id)).toBeUndefined();
    } finally {
      stop();
    }
  });
});
