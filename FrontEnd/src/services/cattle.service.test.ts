import { describe, it, expect, beforeEach, vi } from 'vitest';
import { cattleApi } from '../lib/api';
import { db } from '../lib/database/db';
import { CattleRepository } from '../lib/database/repositories/cattle.repository';
import { RanchRepository } from '../lib/database/repositories/ranch.repository';
import { LotRepository } from '../lib/database/repositories/lot.repository';
import { OutboxRepository } from '../lib/database/repositories/outbox.repository';
import { ConflictRepository } from '../lib/database/repositories/conflict.repository';
import { CattleService, CattleValidationError } from './cattle.service';
import { PushSyncEngine } from './sync/push-sync.engine';
import { SyncPullEngine } from './sync/sync-pull.engine';
import type { BackendAnimalDto, CattleInput } from '../types/cattle';

const RANCH_ID = '11111111-1111-4111-8111-111111111111';
const LOT_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_LOT_ID = '33333333-3333-4333-8333-333333333333';

function setOnlineStatus(online: boolean) {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online
  });
}

function makeInput(overrides: Partial<CattleInput> = {}): CattleInput {
  return {
    idRancho: RANCH_ID,
    idLote: LOT_ID,
    arete: 'MX-501',
    raza: 'Brahman',
    sexo: 'Hembra',
    fechaNacimiento: '2024-02-15',
    fechaIngreso: '2025-01-10',
    procedencia: 'Propio',
    estado: 'Activo',
    fechaSalida: null,
    observaciones: 'Lote inicial',
    ...overrides
  };
}

async function seedRanchAndLot() {
  const now = new Date().toISOString();
  await RanchRepository.upsertFromServer([
    {
      id: RANCH_ID,
      remoteId: RANCH_ID,
      ranchId: RANCH_ID,
      nombre: 'Rancho La Esperanza',
      ubicacionGeneral: 'Candelaria, Campeche',
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: 1,
      deletedAt: null
    }
  ]);

  await LotRepository.upsertFromServer([
    {
      id: LOT_ID,
      remoteId: LOT_ID,
      ranchId: RANCH_ID,
      nombre: 'Potrero Norte',
      capacidad: 50,
      ubicacion: 'Zona Norte',
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: 1,
      deletedAt: null
    },
    {
      id: OTHER_LOT_ID,
      remoteId: OTHER_LOT_ID,
      ranchId: '99999999-9999-4999-8999-999999999999',
      nombre: 'Potrero Ajeno',
      capacidad: 30,
      ubicacion: 'Otro Rancho',
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: 1,
      deletedAt: null
    }
  ]);
}

describe('CattleService — CRUD offline-first, validaciones y sincronización Push', () => {
  beforeEach(async () => {
    await Promise.all([
      db.ranches.clear(),
      db.lots.clear(),
      db.cattle.clear(),
      db.cattleScopeExits.clear(),
      db.outbox.clear(),
      db.syncConflicts.clear(),
      db.syncCheckpoints.clear()
    ]);
    window.sessionStorage.clear();
    setOnlineStatus(false);
    await seedRanchAndLot();
  });

  it.each([
    ['detail', 'sale'], ['inventory', 'sale'], ['detail', 'transfer'], ['inventory', 'transfer'],
    ['detail', 'transfer-pending']
  ])('conserva la versión de Sync frente a una respuesta tardía de %s (%s)', async (source, change) => {
    const date = '2026-11-10';
    const localId = '55555555-5555-4555-8555-555555555551';
    const remoteId = '55555555-5555-4555-8555-555555555552';
    const row = {
      id: localId, remoteId, localNumericId: -32, ranchId: RANCH_ID, arete: 'MX-VERSION', areteSiniiga: 'MX-VERSION',
      raza: 'Angus', sexo: 'Hembra' as const, gender: 'Hembra' as const, estado: 'Activo',
      procedencia: 'PROPIO', fechaIngreso: date, createdAt: date, updatedAt: date,
      syncStatus: 'synced' as const, serverVersion: 1
    };
    const oldAnimal: BackendAnimalDto = {
      idAnimal: remoteId, idRancho: RANCH_ID, arete: row.arete, raza: row.raza, sexo: row.sexo,
      estado: row.estado, procedencia: row.procedencia, fechaIngreso: date, versionRegistro: 1,
      idLote: null, fechaNacimiento: null, fechaSalida: null, observaciones: null, eliminadoEn: null
    };
    await db.cattle.put(row);
    setOnlineStatus(true);
    let resolveResponse!: (animal: BackendAnimalDto) => void;
    const response = new Promise<BackendAnimalDto>((resolve) => { resolveResponse = resolve; });
    let signalRequested!: () => void;
    const requested = new Promise<void>((resolve) => { signalRequested = resolve; });
    const detail = vi.spyOn(cattleApi, 'getById');
    const inventory = vi.spyOn(cattleApi, 'list');
    detail.mockImplementationOnce(() => {
      signalRequested();
      return response;
    });
    inventory.mockImplementationOnce(async () => {
      signalRequested();
      return [await response];
    });
    try {
      const lookup = source === 'detail' ? CattleService.getById(localId) : CattleService.getAll();
      await requested;
      if (source === 'detail') expect(detail).toHaveBeenCalledWith(remoteId);
      const heldOperation = change === 'transfer-pending' ? OutboxRepository.createOperationRecord({
        entidad: 'cattle', idEntidad: localId, tipoOperacion: 'UPDATE',
        idRancho: RANCH_ID, versionBase: 1, payload: { observaciones: 'Edición pendiente de origen' }
      }) : undefined;
      if (heldOperation) await db.outbox.add(heldOperation);
      if (change === 'sale') {
        await CattleRepository.upsertFromServer([{
          ...row, estado: 'Vendido', fechaSalida: date, serverVersion: 2
        }]);
      } else {
        await SyncPullEngine.applyBatchAtomically({
          entidad: 'cattle', ranchId: RANCH_ID,
          response: {
            entidad: 'cattle', siguienteCursorOpaco: 'retired', fechaServidor: date, hayMasPaginas: false,
            cambios: [{ remoteId, operacion: 'DELETE', retiradoDelRancho: true, versionServidor: 2,
              eliminado: false, datos: null, actualizadoEnServidor: date }]
          }
        });
        if (heldOperation) {
          expect(await db.cattle.get(localId)).toMatchObject({ scopeRemoved: true });
        } else {
          expect(await db.cattle.get(localId)).toBeUndefined();
        }
        db.close();
        await db.open();
        expect(await db.cattleScopeExits.get(remoteId)).toMatchObject({ idEntidad: localId, serverVersion: 2 });
      }
      resolveResponse(oldAnimal);
      const result = await lookup;
      const identification = result && ('data' in result ? result.data[0] : result);
      if (change === 'sale') {
        expect(identification).toMatchObject({ id: localId, versionRegistro: 2, estado: 'Vendido' });
        expect(await db.cattle.get(localId)).toMatchObject({ localNumericId: -32, serverVersion: 2, estado: 'Vendido' });
      } else {
        expect(identification).toBeUndefined();
        expect(await CattleRepository.getAllWithOptions()).toHaveLength(0);
        const destination = '99999999-9999-4999-8999-999999999999';
        detail.mockReset().mockResolvedValueOnce({ ...oldAnimal, idRancho: destination, versionRegistro: 2 });
        expect(await CattleService.getById(localId)).toMatchObject({ id: localId, idRancho: destination, versionRegistro: 2 });
        expect(await db.cattle.get(localId)).toMatchObject({ localNumericId: -32, remoteId, ranchId: destination });
        if (heldOperation) {
          await OutboxRepository.resetForManualRetry(heldOperation.idOperacion);
          await OutboxRepository.resetAllFailedForRetry();
          expect(await db.outbox.get(heldOperation.idOperacion)).toMatchObject({
            estado: 'failed', retiroDeRancho: true, categoriaError: 'FORBIDDEN',
            idRancho: RANCH_ID, payload: heldOperation.payload
          });
        }
      }
    } finally {
      detail.mockRestore();
      inventory.mockRestore();
    }
  });

  it('crea un animal offline con UUID estable, lo persiste en IndexedDB y lo encola en outbox', async () => {
    const result = await CattleService.create(makeInput());

    expect(result.synced).toBe(false);
    expect(result.animal.id).toBe(result.animal.idAnimal);
    expect(result.animal.syncStatus).toBe('pending');
    expect(result.animal.arete).toBe('MX-501');
    expect(result.animal.idRancho).toBe(RANCH_ID);
    expect(result.animal.idLote).toBe(LOT_ID);

    // Verificar persistencia directa en IndexedDB (recuperación tras recarga)
    const persisted = await CattleService.getById(result.animal.id);
    expect(persisted?.arete).toBe('MX-501');
    expect(persisted?.procedencia).toBe('PROPIO');

    const ops = await OutboxRepository.getByEntity('cattle', result.animal.id);
    expect(ops).toHaveLength(1);
    expect(ops[0].tipoOperacion).toBe('CREATE');
    expect(ops[0].estado).toBe('pending');
    expect(ops[0].payload).toMatchObject({
      idAnimal: result.animal.id,
      idRancho: RANCH_ID,
      idLote: LOT_ID,
      arete: 'MX-501',
      raza: 'Brahman',
      sexo: 'Hembra',
      procedencia: 'PROPIO',
      estado: 'Activo'
    });
  });

  it('impide duplicar arete en el mismo rancho y rechaza lotes de otro rancho', async () => {
    await CattleService.create(makeInput({ arete: 'MX-777' }));

    await expect(
      CattleService.create(makeInput({ arete: 'mx-777' }))
    ).rejects.toThrow(CattleValidationError);

    await expect(
      CattleService.create(makeInput({ arete: 'MX-778', idLote: OTHER_LOT_ID }))
    ).rejects.toThrow(CattleValidationError);
  });

  it('rechaza en la misma transacción dos altas concurrentes con el mismo arete', async () => {
    const attempts = await Promise.allSettled([
      CattleService.create(makeInput({ arete: ' 000MX-777 ' })),
      CattleService.create(makeInput({ arete: '000mx-777' }))
    ]);

    const rejected = attempts.find((attempt) => attempt.status === 'rejected');
    expect(rejected?.reason).toMatchObject({ fieldErrors: { arete: expect.stringContaining('no está disponible') } });
    expect(await db.cattle.count()).toBe(1);
    expect(await db.outbox.count()).toBe(1);
  });

  it('reserva globalmente el arete de un expediente dado de baja y conserva ceros iniciales', async () => {
    const otherRanch = '99999999-9999-4999-8999-999999999999';
    const ranch = (await db.ranches.get(RANCH_ID))!;
    await db.ranches.put({ ...ranch, id: otherRanch, ranchId: otherRanch, remoteId: otherRanch });
    const original = (await CattleService.create(makeInput({ arete: '000321' }))).animal;
    await db.cattle.update(original.id, { serverVersion: 2, deletedAt: '2026-11-29T20:00:00Z', syncStatus: 'synced' });

    await expect(CattleService.create(makeInput({ idRancho: otherRanch, idLote: null, arete: ' 000321 ' })))
      .rejects.toMatchObject({ fieldErrors: { arete: expect.any(String) } });
    const distinct = await CattleService.create(makeInput({ idRancho: otherRanch, idLote: null, arete: '321' }));
    expect(distinct.animal.arete).toBe('321');
  });

  it('sincroniza un animal creado offline con POST /api/sync/operaciones respetando el contrato real sin duplicarlo', async () => {
    const created = await CattleService.create(makeInput({ arete: 'OFF-901' }));
    expect(created.animal.syncStatus).toBe('pending');

    // Simular recuperación de red + sesión JWT activa
    setOnlineStatus(true);
    window.sessionStorage.setItem('farmbovi_access_token', 'test-jwt-token');

    let capturedBody: Record<string, unknown> | null = null;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          idOperacion: capturedBody.idOperacion,
          entidad: 'Animal',
          idRegistro: created.animal.id,
          operacion: 'Crear',
          version: 1,
          versionResultante: 1,
          idCambio: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          ocurrioEn: '2026-11-19T21:30:00Z',
          aplicadoEn: '2026-11-19T21:30:00Z',
          duplicadoIgnorado: false,
          datos: {
            idAnimal: created.animal.id,
            idRancho: RANCH_ID,
            arete: 'OFF-901'
          }
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const summary = await PushSyncEngine.pushPendingOperations();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(summary.status).toBe('completed');
    expect(summary.confirmedCount).toBe(1);
    expect(capturedBody).not.toBeNull();
    expect(capturedBody!['entidad']).toBe('Animal');
    expect(capturedBody!['operacion']).toBe('Crear');
    expect(capturedBody!['idRancho']).toBe(RANCH_ID);
    expect(capturedBody!['idRegistro']).toBe(created.animal.id);
    expect(typeof capturedBody!['idDispositivo']).toBe('string');

    const payload = capturedBody!['payload'] as Record<string, unknown>;
    expect(payload.arete).toBe('OFF-901');
    expect(payload.sexo).toBe('Hembra');
    expect(payload).not.toHaveProperty('areteSiniiga');
    expect(payload).not.toHaveProperty('categoria');

    const allLocal = await db.cattle.toArray();
    expect(allLocal).toHaveLength(1);
    expect(allLocal[0].syncStatus).toBe('synced');
    expect(allLocal[0].serverVersion).toBe(1);
    expect(allLocal[0].remoteId).toBe(created.animal.id);
  });

  it('edita un animal conservando idRancho inmutable y gestiona conflicto 409 de concurrencia optimista', async () => {
    const created = await CattleService.create(makeInput({ arete: 'EDIT-10' }));
    await db.cattle.update(created.animal.id, {
      syncStatus: 'synced',
      serverVersion: 1,
      remoteId: created.animal.id
    });
    await db.outbox.clear();

    setOnlineStatus(true);
    window.sessionStorage.setItem('farmbovi_access_token', 'test-jwt-token');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          tipoConflicto: 'VERSION_MISMATCH',
          mensaje: 'Conflicto de versión: servidor tiene v2.',
          idOperacion: 'op',
          entidad: 'Animal',
          idRegistro: created.animal.id,
          versionEnviada: 1,
          versionServidor: 2,
          camposModificados: [],
          estadoServidor: {
            idAnimal: created.animal.id,
            idRancho: RANCH_ID,
            arete: 'EDIT-10',
            raza: 'Angus',
            sexo: 'Hembra'
          }
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const updated = await CattleService.update(
      created.animal.id,
      makeInput({
        idRancho: '99999999-9999-4999-8999-999999999999', // Debe ignorarse por inmutabilidad
        arete: 'EDIT-10',
        raza: 'Suizo'
      })
    );

    expect(updated.animal.idRancho).toBe(RANCH_ID);
    expect(updated.animal.raza).toBe('Suizo');
    expect(updated.synced).toBe(false);
    expect(updated.animal.syncStatus).toBe('conflict');

    const conflicts = await ConflictRepository.getPendingConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].versionServidor).toBe(2);
  });

  it('permite desactivación lógica (soft delete) y registro de salida (Vendido/Baja) conservando el expediente', async () => {
    const a1 = await CattleService.create(makeInput({ arete: 'SAL-01' }));
    const exitResult = await CattleService.registerExit(a1.animal.id, {
      estado: 'Vendido',
      fechaSalida: '2026-11-18',
      observaciones: 'Vendido en subasta'
    });

    expect(exitResult.animal.estado).toBe('Vendido');
    expect(exitResult.animal.fechaSalida).toBe('2026-11-18');
    expect(exitResult.animal.deletedAt).toBeNull();

    // Caso A: Registro puramente local (nunca confirmado en servidor) -> desactivar cancela su CREATE pendiente sin encolar DELETE huérfano (evita 409)
    const a2 = await CattleService.create(makeInput({ arete: 'DEL-02' }));
    await CattleService.deactivate(a2.animal.id);

    const activeOnly = await CattleService.getAll({ includeDeleted: false });
    expect(activeOnly.data.map((x) => x.arete)).toEqual(['SAL-01']);

    const withDeleted = await CattleService.getAll({ includeDeleted: true });
    const deactivated = withDeleted.data.find((x) => x.id === a2.animal.id);
    expect(deactivated?.deletedAt).not.toBeNull();

    const localOnlyOps = await OutboxRepository.getByEntity('cattle', a2.animal.id);
    expect(localOnlyOps).toHaveLength(0);

    // Caso B: Registro ya confirmado en servidor (con remoteId y serverVersion) -> encola DELETE con versionBase
    const syncedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await CattleRepository.upsertFromServer([
      {
        id: syncedId,
        remoteId: syncedId,
        ranchId: RANCH_ID,
        arete: 'SYNC-DEL-03',
        areteSiniiga: 'SYNC-DEL-03',
        raza: 'Brahman',
        sexo: 'Hembra',
        gender: 'Hembra',
        fechaIngreso: '2026-11-18',
        procedencia: 'Propio',
        estado: 'Activo',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        syncStatus: 'synced',
        serverVersion: 2,
        deletedAt: null
      }
    ]);
    await CattleService.deactivate(syncedId);

    const syncedOps = await OutboxRepository.getByEntity('cattle', syncedId);
    expect(syncedOps.some((op) => op.tipoOperacion === 'DELETE' && op.versionBase === 2)).toBe(true);
  });

  it('hidrata animales reales desde GET /api/animales y cae a caché local ante error 401 sin perder pendientes', async () => {
    // 1. Crear animal pendiente local
    await CattleService.create(makeInput({ arete: 'LOC-01' }));

    // 2. Respuesta real del Backend con un animal remoto
    setOnlineStatus(true);
    const remoteAnimal: BackendAnimalDto = {
      idAnimal: '55555555-5555-4555-8555-555555555555',
      idRancho: RANCH_ID,
      idLote: LOT_ID,
      arete: 'SRV-99',
      raza: 'Angus',
      sexo: 'Macho',
      fechaNacimiento: '2023-05-01T00:00:00Z',
      fechaIngreso: '2024-01-10T00:00:00Z',
      procedencia: 'Compra',
      estado: 'Activo',
      fechaSalida: null,
      observaciones: 'Desde servidor',
      versionRegistro: 3,
      eliminadoEn: null
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const target = String(url);
      if (target.includes('/animales')) {
        return new Response(JSON.stringify([remoteAnimal]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    const onlineResult = await CattleService.getAll();
    expect(onlineResult.source).toBe('server');
    expect(onlineResult.data.map((a) => a.arete).sort()).toEqual(['LOC-01', 'SRV-99']);
    const srv = onlineResult.data.find((a) => a.arete === 'SRV-99');
    expect(srv?.id).toBe(remoteAnimal.idAnimal);
    expect(srv?.sexo).toBe('Macho');
    expect(srv?.versionRegistro).toBe(3);

    // 3. Simular error 401 del servidor -> debe conservar caché local con aviso claro
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ mensaje: 'Token vencido' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const fallbackResult = await CattleService.getAll();
    expect(fallbackResult.source).toBe('cache');
    expect(fallbackResult.warning).toMatch(/401/i);
    expect(fallbackResult.data).toHaveLength(2);
  });

  it('descarta en cascada DELETE huérfanos al descartar un CREATE fallido y autocompacta DELETE sin versionBase sin enviar HTTP 400', async () => {
    const orphanId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const now = new Date().toISOString();

    await db.cattle.put({
      id: orphanId,
      ranchId: RANCH_ID,
      arete: 'ORF-01',
      areteSiniiga: 'ORF-01',
      raza: 'Brahman',
      sexo: 'Hembra',
      gender: 'Hembra',
      fechaIngreso: '2026-11-18',
      procedencia: 'Propio',
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      syncStatus: 'error',
      serverVersion: null,
      deletedAt: now
    });

    // 1. Escenario heredado: CREATE fallido + DELETE huérfano detrás -> descartar CREATE elimina ambos
    const createOp = await OutboxRepository.enqueue({
      entidad: 'cattle',
      idEntidad: orphanId,
      tipoOperacion: 'CREATE',
      versionBase: null,
      idRancho: RANCH_ID,
      payload: { idAnimal: orphanId, arete: 'ORF-01' }
    });
    await db.outbox.update(createOp.idOperacion, { estado: 'failed', ultimoError: 'Arete duplicado' });

    await OutboxRepository.enqueue({
      entidad: 'cattle',
      idEntidad: orphanId,
      tipoOperacion: 'DELETE',
      versionBase: null,
      idRancho: RANCH_ID,
      payload: { idAnimal: orphanId }
    });

    await OutboxRepository.discardOperation(createOp.idOperacion);
    const remainingAfterCascade = await OutboxRepository.getByEntity('cattle', orphanId);
    expect(remainingAfterCascade).toHaveLength(0);

    // 2. Escenario heredado: DELETE huérfano suelto con versionBase: null -> Push lo compacta sin llamar a fetch
    await OutboxRepository.enqueue({
      entidad: 'cattle',
      idEntidad: orphanId,
      tipoOperacion: 'DELETE',
      versionBase: null,
      idRancho: RANCH_ID,
      payload: { idAnimal: orphanId }
    });

    setOnlineStatus(true);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const summary = await PushSyncEngine.pushPendingOperations();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(summary.validationErrorCount).toBe(0);
    expect(await OutboxRepository.getByEntity('cattle', orphanId)).toHaveLength(0);
  });
});
