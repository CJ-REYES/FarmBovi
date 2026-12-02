import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateUuid } from '../uuid';
import { CURRENT_LOCAL_SCHEMA_VERSION, FarmBoviLocalDB, db } from './db';
import { configureMigrations } from './migrations';
import { DuplicateEntityUuidError } from './repositories/base-transactional.repository';
import { CattleRepository } from './repositories/cattle.repository';
import { LotRepository } from './repositories/lot.repository';
import { MediaRepository } from './repositories/media.repository';
import { MovementRepository } from './repositories/movement.repository';
import { OutboxRepository } from './repositories/outbox.repository';
import { RanchRepository } from './repositories/ranch.repository';
import { StorageMonitor, StorageQuotaExceededError } from './storage-monitor';
import { RanchService } from '../../services/ranch.service';

const RANCH_ID = '11111111-1111-4111-8111-111111111111';

function setOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online
  });
}

describe('Integridad de almacenamiento offline (atomicidad, migraciones, UUID, cuota y limpieza segura)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    setOnline(false);
    await Promise.all([
      db.ranches.clear(),
      db.lots.clear(),
      db.cattle.clear(),
      db.movements.clear(),
      db.weighings.clear(),
      db.healthRecords.clear(),
      db.treatments.clear(),
      db.feedingRecords.clear(),
      db.reproductionRecords.clear(),
      db.genealogy.clear(),
      db.alerts.clear(),
      db.media.clear(),
      db.weighingAnalysisJobs.clear(),
      db.outbox.clear(),
      db.syncConflicts.clear(),
      db.syncCheckpoints.clear(),
      db.syncMetadata.clear()
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setOnline(true);
  });

  it('1. Cierre/fallo inesperado durante una transacción: rollback atómico total sin registros ni operaciones Outbox huérfanas', async () => {
    const lotId = generateUuid();
    const outboxPutSpy = vi.spyOn(db.outbox, 'put').mockImplementationOnce(() => {
      throw new Error('AbortError: cierre inesperado al escribir Outbox');
    });

    await expect(
      LotRepository.create(
        {
          id: lotId,
          ranchId: RANCH_ID,
          nombre: 'Potrero Rollback',
          ubicacion: 'Norte',
          estado: 'Activo',
          capacidad: 50
        },
        { idLote: lotId, idRancho: RANCH_ID, nombre: 'Potrero Rollback' }
      )
    ).rejects.toThrow(/cierre inesperado/i);

    expect(outboxPutSpy).toHaveBeenCalledTimes(1);
    // Rollback atómico: ni el lote ni ninguna operación Outbox quedaron persistidos
    expect(await db.lots.get(lotId)).toBeUndefined();
    expect(await db.outbox.count()).toBe(0);
  });

  it('2. Duplicación de UUID: impide sobrescribir registros activos distintos, evita Outbox duplicado y exige &idOperacion único', async () => {
    const fixedId = generateUuid();
    const payloadA = { idLote: fixedId, idRancho: RANCH_ID, nombre: 'Potrero Original' };

    const created = await LotRepository.create(
      {
        id: fixedId,
        ranchId: RANCH_ID,
        nombre: 'Potrero Original',
        estado: 'Activo',
        capacidad: 50
      },
      payloadA
    );
    expect(created.id).toBe(fixedId);
    expect(await db.outbox.count()).toBe(1);

    // Reintento idéntico del mismo CREATE -> idempotente, NO duplica Outbox
    const idempotent = await LotRepository.create(
      {
        id: fixedId,
        ranchId: RANCH_ID,
        nombre: 'Potrero Original',
        estado: 'Activo',
        capacidad: 50
      },
      payloadA
    );
    expect(idempotent.id).toBe(fixedId);
    expect(await db.outbox.count()).toBe(1);

    // Intento de crear un registro DISTINTO reutilizando el mismo UUID activo -> rechazado explícitamente
    await expect(
      LotRepository.create(
        {
          id: fixedId,
          ranchId: RANCH_ID,
          nombre: 'Potrero Colisión UUID',
          estado: 'Activo',
          capacidad: 50
        },
        { idLote: fixedId, idRancho: RANCH_ID, nombre: 'Potrero Colisión UUID' }
      )
    ).rejects.toBeInstanceOf(DuplicateEntityUuidError);

    // El registro original y su única operación Outbox permanecen intactos
    expect((await db.lots.get(fixedId))?.nombre).toBe('Potrero Original');
    expect(await db.outbox.count()).toBe(1);
  });

  it('conserva la baja lógica y su UUID cuando se intenta crear otro registro con el mismo identificador', async () => {
    const id = generateUuid();
    const lot = await LotRepository.create({ id, ranchId: RANCH_ID, nombre: 'Lote original', capacidad: 12, estado: 'Activo' });
    await db.lots.update(id, { remoteId: id, serverVersion: 1, syncStatus: 'synced' });
    await LotRepository.softDelete(id);
    const tombstone = await db.lots.get(id);
    const operations = await OutboxRepository.getByEntity('lots', id);

    await expect(LotRepository.create({ ...lot, nombre: 'Alta duplicada' })).rejects.toBeInstanceOf(DuplicateEntityUuidError);
    expect(await db.lots.get(id)).toEqual(tombstone);
    expect(tombstone?.deletedAt).toBeTruthy();
    expect(await OutboxRepository.getByEntity('lots', id)).toEqual(operations);
    expect(operations.some((operation) => operation.tipoOperacion === 'DELETE')).toBe(true);
  });

  it('deduplica dentro del tipo de entidad y mantiene cambios de módulos distintos con el mismo UUID', async () => {
    const id = generateUuid();
    await LotRepository.create({ id, ranchId: RANCH_ID, nombre: 'Lote inicial', capacidad: 12, estado: 'Activo' });
    const payload = { id, nombre: 'Nombre actualizado' };
    const anotherEntity = {
      ...OutboxRepository.createOperationRecord({
        entidad: 'ranches', idEntidad: id, tipoOperacion: 'UPDATE', versionBase: 3, payload
      }),
      fechaCreacion: new Date(Date.now() + 1_000).toISOString()
    };
    await db.outbox.add(anotherEntity);

    await LotRepository.update(id, { nombre: payload.nombre }, payload);
    expect((await db.lots.get(id))?.nombre).toBe(payload.nombre);
    expect(await OutboxRepository.getByEntity('ranches', id)).toEqual([anotherEntity]);
    expect((await OutboxRepository.getByEntity('lots', id)).map((op) => op.tipoOperacion)).toEqual(['CREATE', 'UPDATE']);
  });

  it('revierte la recuperación de Outbox entera si falla una escritura y conserva cada identidad de operación', async () => {
    const ops = await Promise.all(['Pendiente A', 'Pendiente B'].map(async (nombre) => {
      const lot = await LotRepository.create({ ranchId: RANCH_ID, nombre, capacidad: 12, estado: 'Activo' });
      const [operation] = await OutboxRepository.getByEntity('lots', lot.id);
      return (await OutboxRepository.markInProgress(operation.idOperacion))!;
    }));
    const once = vi.fn(() => {
      if (once.mock.calls.length === 2) throw new DOMException('Cuota de prueba', 'QuotaExceededError');
    });
    const outbox = db.outbox;
    outbox.hook('updating', once);
    try {
      await expect(OutboxRepository.recoverInterruptedOperations(new Set())).rejects.toThrow();
      expect(await outbox.bulkGet(ops.map((op) => op.idOperacion))).toEqual(ops);
    } finally {
      outbox.hook('updating').unsubscribe(once);
    }

    expect(await OutboxRepository.recoverInterruptedOperations(new Set())).toBe(2);
    const recovered = await outbox.bulkGet(ops.map((op) => op.idOperacion));
    expect(recovered).toEqual(ops.map((op) => ({
      ...op, estado: 'unknown_result', proximoIntento: null, ultimoError: expect.stringContaining('verificación idempotente')
    })));
  });

  it('encadena la baja a un alta en curso y conserva ambas hasta confirmar sus recibos', async () => {
    const lot = await LotRepository.create({ ranchId: RANCH_ID, nombre: 'Alta en curso', capacidad: 12, estado: 'Activo' });
    const [create] = await OutboxRepository.getByEntity('lots', lot.id);
    await OutboxRepository.markInProgress(create.idOperacion);
    await LotRepository.softDelete(lot.id);

    const [inFlight, removal] = await OutboxRepository.getByEntity('lots', lot.id);
    expect(inFlight).toMatchObject({ idOperacion: create.idOperacion, estado: 'processing' });
    expect(removal).toMatchObject({ tipoOperacion: 'DELETE', estado: 'pending' });
    expect(await db.lots.get(lot.id)).toMatchObject({ deletedAt: expect.any(String), syncStatus: 'pending' });

    await OutboxRepository.markConfirmed({ idOperacion: create.idOperacion, remoteId: lot.id, versionServidor: 1 });
    expect(await db.outbox.get(removal.idOperacion)).toMatchObject({ estado: 'pending', versionBase: 1 });
    await OutboxRepository.markConfirmed({ idOperacion: removal.idOperacion, versionServidor: 2, eliminado: true });
    expect(await db.lots.get(lot.id)).toMatchObject({
      id: lot.id, deletedAt: expect.any(String), serverVersion: 2, syncStatus: 'synced'
    });
  });

  it('hidrata ranchos sin versión, conserva el UUID local y compara versiones numéricas de texto', async () => {
    const id = generateUuid();
    const remoteId = generateUuid();
    const date = new Date().toISOString();
    const ranch = {
      id, remoteId, ranchId: remoteId, nombre: 'Copia antigua', estado: 'Activo',
      ubicacionGeneral: 'Norte', createdAt: date, updatedAt: date, syncStatus: 'synced' as const
    };
    await db.ranches.put(ranch);
    await RanchRepository.upsertFromServer([{
      ...ranch, id: remoteId, serverVersion: '2', nombre: 'Nombre del servidor'
    }, {
      ...ranch, id: remoteId, serverVersion: 1, nombre: 'Respuesta anterior'
    }]);
    expect(await db.ranches.toArray()).toEqual([expect.objectContaining({
      id, remoteId, serverVersion: '2', nombre: 'Nombre del servidor'
    })]);
  });

  it('3. Actualización y eliminación offline: atómicas con Outbox, sin persistencia alternativa en RanchService y protegidas frente a upsertFromServer', async () => {
    // 3a. RanchService offline usa RanchRepository (sin bypass)
    const createdRanch = await RanchService.create({
      nombre: 'Rancho Offline Integrado',
      ubicacionGeneral: 'Tabasco',
      estado: 'Activo'
    });
    expect(createdRanch.synced).toBe(false);
    expect(createdRanch.ranch.localNumericId).toBeLessThan(0);

    const updatedRanch = await RanchService.update(createdRanch.ranch.id, {
      nombre: 'Rancho Offline Actualizado',
      ubicacionGeneral: 'Tabasco Sur',
      estado: 'Activo'
    });
    expect(updatedRanch.ranch.nombre).toBe('Rancho Offline Actualizado');

    const ranchOps = await OutboxRepository.getByEntity('ranches', createdRanch.ranch.id);
    expect(ranchOps).toHaveLength(2);
    expect(ranchOps.map((o) => o.tipoOperacion)).toEqual(['CREATE', 'UPDATE']);
    expect(ranchOps[1].versionBase).toBeNull(); // Nunca inventa versionBase=1 sobre rancho creado offline

    // upsertFromServer NO sobrescribe cambios locales pendientes ni con operaciones en Outbox
    await RanchRepository.upsertFromServer([
      {
        ...updatedRanch.ranch,
        nombre: 'Nombre Viejo Servidor',
        syncStatus: 'synced',
        serverVersion: 1
      }
    ]);
    expect((await db.ranches.get(createdRanch.ranch.id))?.nombre).toBe('Rancho Offline Actualizado');

    // 3b. Eliminación offline de registro ya sincronizado: tombstone + DELETE en Outbox
    const syncedLotId = generateUuid();
    await db.lots.put({
      id: syncedLotId,
      remoteId: syncedLotId,
      ranchId: createdRanch.ranch.id,
      nombre: 'Potrero Sincronizado',
      capacidad: 50,
      estado: 'Activo',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      syncStatus: 'synced',
      serverVersion: 2,
      deletedAt: null
    });
    await LotRepository.softDelete(syncedLotId);
    const deletedLot = await db.lots.get(syncedLotId);
    expect(deletedLot?.deletedAt).toBeTruthy();
    expect(deletedLot?.syncStatus).toBe('pending');
    const delOps = await OutboxRepository.getByEntity('lots', syncedLotId);
    expect(delOps).toHaveLength(1);
    expect(delOps[0].tipoOperacion).toBe('DELETE');
    expect(delOps[0].versionBase).toBe(2);

    // 3c. El movimiento y su efecto local sobre el bovino se conservan con una sola operación adicional.
    const animalId = generateUuid();
    await CattleRepository.create(
      {
        id: animalId,
        ranchId: createdRanch.ranch.id,
        arete: 'MX-INT-01',
        areteSiniiga: 'MX-INT-01',
        raza: 'Brahman',
        sexo: 'Macho',
        gender: 'Macho',
        fechaIngreso: '2026-11-28',
        procedencia: 'Propio',
        estado: 'Activo'
      },
      { idAnimal: animalId, idRancho: createdRanch.ranch.id, arete: 'MX-INT-01' }
    );
    const movId = generateUuid();
    await MovementRepository.createMovementWithSideEffects({
      idMovimiento: movId,
      cattleId: animalId,
      ranchId: createdRanch.ranch.id,
      tipo: 'Venta',
      fecha: '2026-11-28T10:00:00',
      motivo: 'Venta directa',
      backendPayload: {
        idMovimiento: movId,
        idAnimal: animalId,
        tipo: 'Venta',
        fecha: '2026-11-28T10:00:00',
        motivo: 'Venta directa',
        idLoteOrigen: null,
        idLoteDestino: null,
        origenExterno: null,
        destinoExterno: null
      }
    });
    const movOps = await OutboxRepository.getByEntity('movements', movId);
    const cattleOps = await OutboxRepository.getByEntity('cattle', animalId);
    expect(movOps[0].idRancho).toBe(createdRanch.ranch.id);
    expect(movOps).toHaveLength(1);
    expect(cattleOps).toHaveLength(1);
    expect(cattleOps[0]).toMatchObject({ idRancho: createdRanch.ranch.id, tipoOperacion: 'CREATE' });
    expect(movOps[0]).toMatchObject({ tipoOperacion: 'CREATE', idEntidad: movId });
    expect(await db.cattle.get(animalId)).toMatchObject({ estado: 'Vendido', fechaSalida: '2026-11-28' });
  });

  it('4. Fallos de cuota (QuotaExceededError) y política de limpieza segura: revierte atómicamente y limpia SOLO datos confirmados/prescindibles', async () => {
    const lotId = generateUuid();
    const quotaErr = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    vi.spyOn(db.outbox, 'put').mockImplementationOnce(() => {
      throw quotaErr;
    });

    await expect(
      LotRepository.create(
        {
          id: lotId,
          ranchId: RANCH_ID,
          nombre: 'Potrero Sin Espacio',
          estado: 'Activo',
          capacidad: 50
        },
        { idLote: lotId, idRancho: RANCH_ID, nombre: 'Potrero Sin Espacio' }
      )
    ).rejects.toBeInstanceOf(StorageQuotaExceededError);

    expect(await db.lots.get(lotId)).toBeUndefined();
    expect(await db.outbox.count()).toBe(0);

    // Sembrar mezcla de datos confirmados antiguos vs pendientes/no confirmados
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const pendingLot = await LotRepository.create(
      {
        ranchId: RANCH_ID,
        nombre: 'Potrero Pendiente Protegido',
        estado: 'Activo',
        capacidad: 50
      },
      { idRancho: RANCH_ID, nombre: 'Potrero Pendiente Protegido' }
    );
    const pendingOp = (await OutboxRepository.getByEntity('lots', pendingLot.id))[0];

    const oldConfirmedOpId = generateUuid();
    await db.outbox.put({
      ...OutboxRepository.createOperationRecord({
        idOperacion: oldConfirmedOpId,
        entidad: 'lots',
        idEntidad: generateUuid(),
        tipoOperacion: 'CREATE',
        payload: { nombre: 'Histórico Confirmado' }
      }),
      estado: 'confirmed',
      fechaCreacion: thirtyDaysAgo,
      ultimaReconciliacionEn: thirtyDaysAgo
    });

    // Foto subida y confirmada hace 30 días (blob evictable, metadatos preservados)
    const syncedMediaId = generateUuid();
    await db.media.put({
      id: syncedMediaId,
      remoteId: syncedMediaId,
      ranchId: RANCH_ID,
      entidadRelacionada: 'cattle',
      tipo: 'FotoPerfil',
      nombreArchivo: 'subida.jpg',
      mimeType: 'image/jpeg',
      tamanoBytes: 2048,
      blobData: new Blob([new Uint8Array(2048)], { type: 'image/jpeg' }),
      urlRemota: `/api/media/archivos/${syncedMediaId}/contenido`,
      estadoArchivo: 'subido',
      intentosSubida: 0,
      fechaCarga: thirtyDaysAgo,
      fechaCaptura: thirtyDaysAgo,
      createdAt: thirtyDaysAgo,
      updatedAt: thirtyDaysAgo,
      syncStatus: 'synced',
      deletedAt: null
    });

    // Foto pendiente de subida (blob NUNCA debe eliminarse)
    const pendingPhoto = await MediaRepository.saveCapture({
      fileOrBlob: new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' }),
      tipo: 'FotoPerfil',
      ranchId: RANCH_ID,
      cattleId: generateUuid()
    });

    // Conflicto resuelto antiguo vs conflicto pendiente
    const resolvedConflictId = generateUuid();
    const pendingConflictId = generateUuid();
    await db.syncConflicts.bulkPut([
      {
        idConflicto: resolvedConflictId,
        idOperacion: oldConfirmedOpId,
        entidad: 'lots',
        idEntidad: generateUuid(),
        operacionLocal: pendingOp,
        datosLocales: {},
        versionBase: 1,
        estadoServidor: {},
        tipoConflicto: 'VERSION_MISMATCH',
        estadoResolucion: 'resuelto_servidor',
        fechaDeteccion: thirtyDaysAgo,
        fechaResolucion: thirtyDaysAgo
      },
      {
        idConflicto: pendingConflictId,
        idOperacion: generateUuid(),
        entidad: 'lots',
        idEntidad: generateUuid(),
        operacionLocal: pendingOp,
        datosLocales: {},
        versionBase: 1,
        estadoServidor: {},
        tipoConflicto: 'VERSION_MISMATCH',
        estadoResolucion: 'pendiente',
        fechaDeteccion: thirtyDaysAgo
      }
    ]);

    const cleanup = await StorageMonitor.runSafeCleanup();
    expect(cleanup.purgedConfirmedOutboxCount).toBe(1);
    expect(cleanup.purgedResolvedConflictsCount).toBe(1);
    expect(cleanup.evictedSyncedMediaBlobsCount).toBe(1);
    expect(cleanup.freedEstimatedBytes).toBe(2048);
    expect(cleanup.preservedUnconfirmedOutboxCount).toBe(2); // pendingLot + pendingPhoto

    // Verificar preservación absoluta de datos no confirmados
    expect(await db.outbox.get(pendingOp.idOperacion)).toBeDefined();
    expect(await db.outbox.get(oldConfirmedOpId)).toBeUndefined();
    expect(await db.syncConflicts.get(pendingConflictId)).toBeDefined();
    expect(await db.syncConflicts.get(resolvedConflictId)).toBeUndefined();

    const syncedMediaAfter = await db.media.get(syncedMediaId);
    expect(syncedMediaAfter?.blobData).toBeUndefined();
    expect(syncedMediaAfter?.urlRemota).toContain(syncedMediaId);

    const pendingMediaAfter = await db.media.get(pendingPhoto.media.id);
    expect(pendingMediaAfter?.blobData).toBeDefined();
  });

  it('5. Reinicio de aplicación y recuperación de integridad: recupera operaciones interrumpidas y repara inconsistencia entidad <-> Outbox', async () => {
    const lot = await LotRepository.create(
      {
        ranchId: RANCH_ID,
        nombre: 'Potrero Recuperación',
        estado: 'Activo',
        capacidad: 50
      },
      { idRancho: RANCH_ID, nombre: 'Potrero Recuperación' }
    );
    const op = (await OutboxRepository.getByEntity('lots', lot.id))[0];

    // Simular cierre abrupto: op atascada en 'processing' tras envío + entidad con syncStatus desfasado
    await db.outbox.update(op.idOperacion, {
      estado: 'processing',
      ultimoEnvioEn: new Date().toISOString()
    });
    await db.lots.update(lot.id, { syncStatus: 'synced' });

    // Reinicio completo de IndexedDB
    db.close();
    await db.open();

    const report = await StorageMonitor.verifyAndRecoverIntegrity();
    expect(report.recoveredInterruptedOps).toBe(1);
    expect(report.repairedEntityStatuses).toBe(1);
    expect(report.unconfirmedOutboxCount).toBe(1);

    const recoveredOp = await db.outbox.get(op.idOperacion);
    expect(recoveredOp?.estado).toBe('unknown_result');
    const repairedLot = await db.lots.get(lot.id);
    expect(repairedLot?.syncStatus).toBe('pending');
  });

  it('actualiza una instalación v12 sin tocar las fotos ni su Outbox y vuelve a leer los retiros de bovinos', async () => {
    const name = `ScopeUpgrade_${generateUuid()}`;
    const original = new Dexie(name);
    configureMigrations(original);
    original.version(9).stores({ localMigrations: 'id' });
    original.version(12).stores({ historicalArchive: 'id' });
    const mediaId = generateUuid();
    const now = new Date().toISOString();
    const operation = OutboxRepository.createOperationRecord({
      entidad: 'media', idEntidad: mediaId, tipoOperacion: 'CREATE', payload: { idArchivo: mediaId }
    });
    const photo = { id: mediaId, tipo: 'FotoPerfil', estadoArchivo: 'pendiente_subida', blobData: new Blob(['foto']) };
    const upgraded = new FarmBoviLocalDB(name);
    try {
      await original.open();
      await original.table('media').add(photo);
      await original.table('outbox').add(operation);
      await original.table('syncCheckpoints').bulkPut([
        { entidad: 'cattle', cursorOpaco: 'cursor-bovinos', actualizadoEn: now },
        { entidad: 'lots', cursorOpaco: 'cursor-lotes', actualizadoEn: now }
      ]);
      original.close();
      await upgraded.open();
      expect(await upgraded.cattleScopeExits.count()).toBe(0);
      expect(await upgraded.syncCheckpoints.get('cattle')).toBeUndefined();
      expect(await upgraded.syncCheckpoints.get('lots')).toMatchObject({ cursorOpaco: 'cursor-lotes' });
      expect(await upgraded.outbox.get(operation.idOperacion)).toEqual(operation);
      expect(await upgraded.media.get(mediaId)).toMatchObject({ id: mediaId, tipo: 'FotoPerfil', blobData: photo.blobData });
    } finally {
      original.close();
      await upgraded.delete();
    }
  });

  it('6. Migración no destructiva desde versión anterior (v6 -> v7 -> v8): conserva todos los datos, normaliza estados, deduplica conflictos y aplica índices nuevos', async () => {
    const testDbName = `FarmBoviUpgradeTest_${generateUuid()}`;
    expect(CURRENT_LOCAL_SCHEMA_VERSION).toBe(13);

    const lotId = generateUuid();
    const pendingOpId = generateUuid();
    const inProgressOpId = generateUuid();
    const sharedConflictOpId = generateUuid();

    // 1. Crear BD real en v6 con datos legados en español y conflictos duplicados por idOperacion
    const legacyDb = new Dexie(testDbName);
    legacyDb.version(6).stores({
      ranches: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
      cattle:
        'id, localNumericId, remoteId, ranchId, arete, areteSiniiga, loteId, estado, syncStatus, updatedAt, createdAt',
      weighings:
        'id, localNumericId, remoteId, ranchId, cattleId, sourceAnalysisJobId, fecha, syncStatus, updatedAt',
      healthRecords:
        'id, localNumericId, remoteId, ranchId, cattleId, tipo, fecha, syncStatus, updatedAt',
      treatments:
        'id, localNumericId, remoteId, ranchId, eventoSanitarioId, cattleId, estado, fechaInicio, syncStatus, updatedAt',
      feedingRecords:
        'id, localNumericId, remoteId, ranchId, lotId, cattleId, fecha, syncStatus, updatedAt',
      reproductionRecords:
        'id, localNumericId, remoteId, ranchId, cattleId, evento, fecha, syncStatus, updatedAt',
      lots: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
      movements: 'id, localNumericId, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
      genealogy:
        'id, localNumericId, remoteId, ranchId, cattleId, padreId, madreId, syncStatus, updatedAt',
      alerts:
        'id, localNumericId, remoteId, ranchId, cattleId, lotId, treatmentId, tipo, prioridad, estado, leida, fecha, syncStatus, updatedAt',
      media:
        'id, remoteId, ranchId, cattleId, idEntidadRelacionada, tipo, estadoArchivo, idOperacionSubida, fechaCaptura, syncStatus, updatedAt',
      weighingAnalysisJobs:
        'idTrabajo, idMedia, idBovino, ranchId, idPesajeConfirmado, estado, proximoIntento, fechaCreacion, actualizadoEn',
      outbox:
        'id, &idOperacion, entidad, idEntidad, [entidad+idEntidad], tipoOperacion, estado, fechaCreacion, proximoIntento',
      syncConflicts:
        'idConflicto, idOperacion, entidad, idEntidad, tipoConflicto, estadoResolucion, fechaDeteccion',
      syncCheckpoints: 'entidad, cursorOpaco, actualizadoEn',
      syncMetadata: 'entityName'
    });

    await legacyDb.open();
    const now = new Date().toISOString();
    await legacyDb.table('lots').put({
      id: lotId,
      ranchId: RANCH_ID,
      nombre: 'Potrero Migrado v6',
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      syncStatus: 'pending',
      deletedAt: null
      // localNumericId intencionalmente ausente para validar backfill v8
    });
    await legacyDb.table('outbox').bulkPut([
      {
        id: pendingOpId,
        idOperacion: pendingOpId,
        entidad: 'lots',
        idEntidad: lotId,
        tipoOperacion: 'CREATE',
        versionBase: null,
        payload: { idRancho: RANCH_ID, nombre: 'Potrero Migrado v6' },
        estado: 'pendiente',
        fechaCreacion: now,
        intentos: 0,
        ultimoError: null,
        proximoIntento: null
      },
      {
        id: inProgressOpId,
        idOperacion: inProgressOpId,
        entidad: 'lots',
        idEntidad: lotId,
        tipoOperacion: 'UPDATE',
        versionBase: 1,
        payload: { idRancho: RANCH_ID, nombre: 'Potrero Migrado v6 Edit' },
        estado: 'en_proceso',
        fechaCreacion: now,
        intentos: 1,
        ultimoError: null,
        proximoIntento: null
      }
    ]);
    await legacyDb.table('syncConflicts').bulkPut([
      {
        idConflicto: generateUuid(),
        idOperacion: sharedConflictOpId,
        entidad: 'lots',
        idEntidad: lotId,
        tipoConflicto: 'VERSION_MISMATCH',
        estadoResolucion: 'resuelto_servidor',
        fechaDeteccion: '2026-11-01T00:00:00.000Z'
      },
      {
        idConflicto: generateUuid(),
        idOperacion: sharedConflictOpId,
        entidad: 'lots',
        idEntidad: lotId,
        tipoConflicto: 'VERSION_MISMATCH',
        estadoResolucion: 'pendiente',
        fechaDeteccion: '2026-11-02T00:00:00.000Z'
      }
    ]);
    legacyDb.close();

    // 2. Abrir con FarmBoviLocalDB (ejecuta v7 y v8 sin pérdida de datos)
    const upgradedDb = new FarmBoviLocalDB(testDbName);
    try {
      await upgradedDb.open();
      expect(upgradedDb.verno).toBe(CURRENT_LOCAL_SCHEMA_VERSION);

      const migratedLot = await upgradedDb.lots.get(lotId);
      expect(migratedLot?.nombre).toBe('Potrero Migrado v6');
      expect(typeof migratedLot?.localNumericId).toBe('number');
      expect(migratedLot!.localNumericId!).toBeLessThan(0);

      const op1 = await upgradedDb.outbox.get(pendingOpId);
      const op2 = await upgradedDb.outbox.get(inProgressOpId);
      expect(op1?.estado).toBe('pending');
      expect(op1?.idRancho).toBe(RANCH_ID);
      expect(op2?.estado).toBe('unknown_result');
      expect(op2?.idRancho).toBe(RANCH_ID);

      // Los conflictos duplicados fueron consolidados conservando el conflicto pendiente
      const remainingConflicts = await upgradedDb.syncConflicts.toArray();
      expect(remainingConflicts).toHaveLength(1);
      expect(remainingConflicts[0].estadoResolucion).toBe('pendiente');
    } finally {
      upgradedDb.close();
      await Dexie.delete(testDbName);
    }
  });
});
