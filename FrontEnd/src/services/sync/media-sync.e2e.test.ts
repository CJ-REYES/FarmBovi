import { Blob as NodeBlob } from 'node:buffer';
import { render, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BlobImage from '../../components/shared/BlobImage';
import { ApiError, mediaApi, PERSISTED_SESSION_META_KEY } from '../../lib/api';
import { setAuthSessionContext } from '../../lib/auth-session-context';
import type { AuthSession } from '../../types/auth';
import { DatabaseManager, FarmBoviLocalDB, db } from '../../lib/database/db';
import { readLocalBlobBytes } from '../../lib/database/private-rows';
import { generateAccountDataKey } from '../../lib/security/local-crypto';
import { CattleRepository } from '../../lib/database/repositories/cattle.repository';
import { MediaRepository } from '../../lib/database/repositories/media.repository';
import { WeighingRepository } from '../../lib/database/repositories/weighing.repository';
import { OutboxRepository } from '../../lib/database/repositories/outbox.repository';
import type { LocalCattle, LocalMedia, LocalRanch } from '../../lib/database/schema';
import type { BackendArchivoMultimediaDto } from '../../types/media';
import { loadAnimalPhotos } from '../cattle-history.service';
import { CattleService } from '../cattle.service';
import { ConnectivityService } from '../connectivity.service';
import { PhotoCaptureService } from '../photo-capture.service';
import { MediaSyncEngine } from './media-sync.engine';
import { hasUnconfirmedPushDependency } from './sync-dependencies';
import { SyncEngine } from './sync-engine';
import { SyncHttpClient } from './sync-http.client';
import { SyncCrossTabLock } from './sync-lock';
import { PULL_ENTITY_ORDER, SyncPullEngine } from './sync-pull.engine';
import { SyncScheduler } from './sync-scheduler';

const RANCH_A = '11111111-1111-4111-8111-111111111111';
const RANCH_B = '22222222-2222-4222-8222-222222222222';
const ANIMAL_A = '33333333-3333-4333-8333-333333333333';
const ANIMAL_B = '44444444-4444-4444-8444-444444444444';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const PNG_BYTES_1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
const PNG_BYTES_2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x03, 0x04]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function photoBlob(bytes: Uint8Array<ArrayBuffer>): Blob {
  return Object.defineProperty(new Blob([bytes], { type: 'image/png' }), 'arrayBuffer', {
    value: () => new NodeBlob([bytes]).arrayBuffer()
  });
}

function setOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function seedSession(params: { userId: string; ranchIds: string[]; token?: string }): void {
  const token = params.token ?? `jwt-${params.userId.slice(0, 6)}`;
  const sessionObj = {
    token,
    authMode: 'bearer',
    expiraEn: new Date(Date.now() + 3600_000).toISOString(),
    idUsuario: params.userId,
    nombre: `Usuario ${params.userId.slice(0, 4)}`,
    correo: `${params.userId.slice(0, 4)}@farmbovi.test`,
    ranchos: params.ranchIds.map((id, i) => ({
      idRancho: id,
      nombre: `Rancho ${i + 1}`,
      rol: 'Administrador'
    })),
    fotoPerfilUrl: null,
    configuracion: {
      unidadPeso: 'kg',
      diasAvisoAlertas: 7,
      sincronizacionAutomatica: true,
      formatoFecha: 'dd/MM/yyyy',
      ranchoPredeterminadoId: params.ranchIds[0] ?? null
    }
  };
  setAuthSessionContext(sessionObj as AuthSession);
  window.sessionStorage.setItem('farmbovi_access_token', token);
  window.sessionStorage.setItem('farmbovi_session_user', JSON.stringify(sessionObj));
  window.localStorage.setItem(PERSISTED_SESSION_META_KEY, JSON.stringify(sessionObj));
}

async function seedRanchAndAnimal(
  ranchId: string,
  animalId: string,
  arete: string,
  syncStatus: 'synced' | 'pending' = 'synced'
): Promise<void> {
  const now = new Date().toISOString();
  const ranch: LocalRanch = {
    id: ranchId,
    remoteId: ranchId,
    ranchId,
    nombre: `Rancho ${arete}`,
    ubicacionGeneral: 'Norte',
    estado: 'Activo',
    createdAt: now,
    updatedAt: now,
    syncStatus: 'synced',
    serverVersion: 1,
    deletedAt: null
  };
  const animal: LocalCattle = {
    id: animalId,
    remoteId: syncStatus === 'synced' ? animalId : undefined,
    ranchId,
    arete,
    areteSiniiga: arete,
    raza: 'Holstein',
    sexo: 'Hembra',
    gender: 'Hembra',
    fechaIngreso: '2026-01-01',
    procedencia: 'Propio',
    estado: 'Activo',
    createdAt: now,
    updatedAt: now,
    syncStatus,
    serverVersion: syncStatus === 'synced' ? 1 : null,
    deletedAt: null
  };
  await db.ranches.put(ranch);
  await db.cattle.put(animal);
}

function makeServerDto(overrides: Partial<BackendArchivoMultimediaDto>): BackendArchivoMultimediaDto {
  const idArchivo = overrides.idArchivo ?? crypto.randomUUID();
  const idRancho = overrides.idRancho ?? RANCH_A;
  const idAnimal = overrides.idAnimal ?? ANIMAL_A;
  const now = new Date().toISOString();
  return {
    idArchivo,
    idRancho,
    idAnimal,
    entidadRelacionada: 'cattle',
    idEntidadRelacionada: idAnimal,
    tipo: 'FotoPerfil',
    nombreArchivo: 'vaca.png',
    mimeType: 'image/png',
    extension: '.png',
    tamanoBytes: PNG_BYTES_1.byteLength,
    checksumSha256: null,
    proveedorAlmacenamiento: 'LocalFileSystem',
    rutaArchivo: `${idRancho.replace(/-/g, '')}/perfil-ganado/${idAnimal?.replace(/-/g, '')}/${idArchivo.replace(/-/g, '')}_nonce.png`,
    estado: 'Disponible',
    urlContenido: `/api/media/archivos/${idArchivo}/contenido`,
    urlPublica: `/api/media/archivos/${idArchivo}/contenido`,
    fechaCaptura: now,
    fechaCarga: now,
    creadoEn: now,
    versionRegistro: 1,
    eliminadoEn: null,
    ...overrides
  };
}

function mockCompletedPull(): void {
  vi.spyOn(SyncPullEngine, 'pullAllEntities').mockImplementation(async (opts) =>
    PULL_ENTITY_ORDER.map((entidad) => ({
      entidad,
      ranchId: opts?.ranchId ?? RANCH_A,
      status: 'completed' as const,
      pagesProcessed: 1,
      appliedCount: 0,
      deletedCount: 0,
      conflictCount: 0,
      skippedPendingCount: 0,
      previousCursor: null,
      currentCursor: 'cursor-1'
    }))
  );
}

describe('Flujo completo de sincronización de fotografías integrado en SyncEngine', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    SyncScheduler.stop();
    SyncCrossTabLock.forceReleaseLocalLease();
    window.sessionStorage.clear();
    window.localStorage.clear();
    setOnline(true);

    if (!db.isOpen()) await db.open();
    await Promise.all([
      db.ranches.clear(),
      db.cattle.clear(),
      db.cattleScopeExits.clear(),
      db.weighings.clear(),
      db.media.clear(),
      db.outbox.clear(),
      db.syncCheckpoints.clear(),
      db.syncConflicts.clear(),
      db.syncMetadata.clear()
    ]);

    SyncHttpClient.configureEndpoints({
      pushEndpoint: '/api/sync/operaciones',
      pullEndpoint: '/api/sync/cambios'
    });

    vi.spyOn(ConnectivityService, 'checkBackendAvailability').mockImplementation(async () => ({
      state: navigator.onLine ? 'online' : 'offline',
      isOnline: navigator.onLine,
      backendReachable: navigator.onLine,
      checkedEndpoint: 'http://localhost:5000/api/health',
      httpStatus: navigator.onLine ? 200 : null,
      checkedAt: new Date().toISOString()
    }));
  });

  afterEach(() => {
    SyncScheduler.stop();
    SyncCrossTabLock.forceReleaseLocalLease();
    vi.restoreAllMocks();
    setOnline(true);
    setAuthSessionContext(null);
    DatabaseManager.resetToDefaultDatabase();
  });

  it('ignora el CREATE retirado solo para hijos del destino confirmado', async () => {
    await seedRanchAndAnimal(RANCH_B, ANIMAL_A, 'TRASLADO-001');
    const op = OutboxRepository.createOperationRecord({
      entidad: 'cattle', idEntidad: ANIMAL_A, idRancho: RANCH_A,
      tipoOperacion: 'CREATE', versionBase: null, payload: { arete: 'TRASLADO-001' }
    });
    await db.outbox.put({ ...op, retiroDeRancho: true, estado: 'failed', requiereIntervencion: true });
    await expect(hasUnconfirmedPushDependency('weighings', crypto.randomUUID(), RANCH_B, { idAnimal: ANIMAL_A }))
      .resolves.toBe(false);
    await expect(hasUnconfirmedPushDependency('weighings', crypto.randomUUID(), RANCH_A, { idAnimal: ANIMAL_A }))
      .resolves.toBe(true);
    expect(await db.outbox.get(op.idOperacion)).toMatchObject({ requiereIntervencion: true, payload: op.payload });
  });

  it.each([true, false])('conserva la identidad y envía hijos después del traslado (retiro primero: %s)', async (retiroPrimero) => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A, RANCH_B] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MOVED-CHILD', 'pending');
    await seedRanchAndAnimal(RANCH_B, ANIMAL_B, 'DEST-EXISTENTE');
    const initial = (await db.cattle.get(ANIMAL_A))!;
    const origin = OutboxRepository.createOperationRecord({
      entidad: 'cattle', idEntidad: ANIMAL_A, idRancho: RANCH_A, tipoOperacion: 'CREATE',
      versionBase: null, payload: { idAnimal: ANIMAL_A, idRancho: RANCH_A, arete: initial.arete }
    });
    await db.outbox.put({ ...origin, estado: 'unknown_result' });
    const pull = (ranchId: string, version: number, withdrawn: boolean) => SyncPullEngine.applyBatchAtomically({
      entidad: 'cattle', ranchId, response: {
        entidad: 'cattle', siguienteCursorOpaco: crypto.randomUUID(), hayMasPaginas: false,
        cambios: [{
          remoteId: ANIMAL_A, actualizadoEnServidor: initial.createdAt,
          operacion: withdrawn ? 'DELETE' : 'UPSERT', versionServidor: version,
          retiradoDelRancho: withdrawn, eliminado: withdrawn,
          datos: { ...initial, ranchId }
        }]
      }
    });
    if (retiroPrimero) await pull(RANCH_A, 2, true);
    await pull(RANCH_B, 2, false);
    if (!retiroPrimero) await pull(RANCH_A, 2, true);
    await CattleRepository.upsertFromServer([{ ...initial, remoteId: ANIMAL_A, serverVersion: 1, syncStatus: 'synced' }]);
    expect(await db.cattle.get(ANIMAL_A)).toMatchObject({ id: ANIMAL_A, ranchId: RANCH_B, serverVersion: 2 });

    const weighing = await WeighingRepository.executeOutboxTransaction({
      cattleId: ANIMAL_A, ranchId: RANCH_B, fecha: initial.createdAt, peso: 430, origenPesaje: 'manual'
    }, 'CREATE', { idAnimal: ANIMAL_A, idRancho: RANCH_B, pesoRealKg: 430, fecha: initial.createdAt });
    const photo = await PhotoCaptureService.savePhoto({
      tipo: 'FotoPerfil', cattleId: ANIMAL_A, expectedRanchId: RANCH_B, deferUpload: true,
      blob: new Blob([PNG_BYTES_1], { type: 'image/png' })
    });
    const push = vi.spyOn(SyncHttpClient, 'sendOperation').mockImplementation(async (dto) => ({
      idOperacion: dto.idOperacion, entidad: dto.entidad, idEntidad: dto.idEntidad,
      remoteId: dto.idEntidad, versionServidor: 1, resultado: 'ACCEPTED'
    }));
    mockCompletedPull();
    const upload = vi.spyOn(mediaApi, 'upload').mockImplementation(async (form) => {
      expect(form.get('idRancho')).toBe(RANCH_B);
      return makeServerDto({
        idArchivo: String(form.get('idArchivo')), idRancho: RANCH_B, idAnimal: ANIMAL_A,
        fechaSeleccionPerfil: String(form.get('fechaSeleccionPerfil'))
      });
    });
    vi.spyOn(mediaApi, 'list').mockResolvedValue([]);
    await SyncEngine.sync();
    await SyncEngine.sync();
    expect(push).toHaveBeenCalledOnce();
    expect(push.mock.calls[0][0]).toMatchObject({ idEntidad: weighing.id, ranchId: RANCH_B });
    expect(upload).toHaveBeenCalledOnce();
    expect(await db.media.get(photo.photo.id)).toMatchObject({ ranchId: RANCH_B, estadoArchivo: 'subido' });
    expect(await db.outbox.get(origin.idOperacion)).toMatchObject({
      estado: 'failed', retiroDeRancho: true, requiereIntervencion: true, payload: origin.payload
    });

    await pull(RANCH_B, 3, true);
    await CattleRepository.upsertFromServer([{ ...initial, ranchId: RANCH_B, remoteId: ANIMAL_A, serverVersion: 2, syncStatus: 'synced' }]);
    expect(await db.cattle.get(ANIMAL_A)).toBeUndefined();
    await pull(RANCH_A, 3, false);
    expect(await db.cattle.get(ANIMAL_A)).toMatchObject({ id: ANIMAL_A, ranchId: RANCH_A, serverVersion: 3 });
  });

  it('abre offline una foto histórica cifrada con el UUID remoto y respeta el rancho', async () => {
    const accountId = crypto.randomUUID();
    const key = await generateAccountDataKey();
    const installed = DatabaseManager.activateForUser(accountId, key);
    const raw = new FarmBoviLocalDB(installed.name);
    try {
      await installed.protectExistingRows();
      seedSession({ userId: accountId, ranchIds: [RANCH_A, RANCH_B] });
      const remoteAnimalId = crypto.randomUUID();
      await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MEDIA-HISTÓRICA');
      await db.cattle.update(ANIMAL_A, { remoteId: remoteAnimalId });
      const { media: historical } = await MediaRepository.saveCapture({
        cattleId: ANIMAL_A, ranchId: RANCH_A, tipo: 'FotoPerfil',
        fileOrBlob: new Blob([PNG_BYTES_1], { type: 'image/png' })
      });
      await db.media.update(historical.id, {
        cattleId: remoteAnimalId, idEntidadRelacionada: remoteAnimalId, estadoArchivo: 'subido',
        syncStatus: 'synced', fechaSeleccionPerfil: '2026-11-29T00:00:00Z'
      });
      const stored = (await db.media.get(historical.id))!;
      await db.media.bulkPut([
        { ...stored, id: crypto.randomUUID(), scopeRemoved: true, fechaSeleccionPerfil: '2026-11-30T00:00:00Z' },
        { ...stored, id: crypto.randomUUID(), ranchId: RANCH_B, fechaSeleccionPerfil: '2026-12-01T00:00:00Z' },
        { ...stored, id: crypto.randomUUID(), ranchId: undefined, fechaSeleccionPerfil: '2026-12-02T00:00:00Z' }
      ]);
      const ciphertext = await raw.media.get(historical.id);
      const outbox = await db.outbox.toArray();
      setOnline(false);
      DatabaseManager.lockActiveDatabase();
      await DatabaseManager.activateForUser(accountId, key).protectExistingRows();
      const list = vi.spyOn(mediaApi, 'list');

      const detail = await loadAnimalPhotos(ANIMAL_A, RANCH_A);
      expect(detail.photos).toEqual([
        expect.objectContaining({ id: historical.id, cattleId: ANIMAL_A, idEntidadRelacionada: ANIMAL_A })
      ]);
      expect(Array.from(new Uint8Array(await readLocalBlobBytes(detail.photos[0].blobData!)))).toEqual(Array.from(PNG_BYTES_1));
      const profile = await MediaRepository.getProfilePhotosByCattleIds([ANIMAL_A], new Map([[ANIMAL_A, RANCH_A]]));
      expect(profile.get(ANIMAL_A)?.id).toBe(historical.id);
      expect((await MediaRepository.getProfilePhotosByCattleIds([ANIMAL_A], new Map([[ANIMAL_A, RANCH_B]]))).size).toBe(0);
      expect(await raw.media.get(historical.id)).toEqual(ciphertext);
      expect(await db.outbox.toArray()).toEqual(outbox);
      expect(list).not.toHaveBeenCalled();
      await db.cattle.update(ANIMAL_A, { scopeRemoved: true });
      expect(await MediaRepository.getByCattleId(ANIMAL_A)).toEqual([]);
      expect((await MediaRepository.getProfilePhotosByCattleIds([ANIMAL_A])).size).toBe(0);
    } finally {
      DatabaseManager.resetToDefaultDatabase();
      raw.close();
      await raw.delete();
    }
  });

  it.each([
    { vínculo: 'UUID remoto', historical: true, confirmed: true },
    { vínculo: 'UUID local', historical: false, confirmed: true },
    { vínculo: 'UUID remoto con CREATE pendiente', historical: true, confirmed: false }
  ])('reactiva offline una foto con $vínculo sin duplicar el archivo cifrado', async ({ historical, confirmed }) => {
    const accountId = crypto.randomUUID();
    const key = await generateAccountDataKey();
    const installed = DatabaseManager.activateForUser(accountId, key);
    const raw = new FarmBoviLocalDB(installed.name);
    const saveProfile = (bytes: Uint8Array<ArrayBuffer>, nombreArchivo: string) => PhotoCaptureService.savePhoto({
      blob: photoBlob(bytes),
      cattleId: ANIMAL_A, expectedRanchId: RANCH_A, tipo: 'FotoPerfil', nombreArchivo, deferUpload: true
    });
    try {
      await installed.protectExistingRows();
      seedSession({ userId: accountId, ranchIds: [RANCH_A] });
      const remoteAnimalId = crypto.randomUUID();
      await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'PERFIL-HISTÓRICO');
      await db.cattle.update(ANIMAL_A, { remoteId: remoteAnimalId });

      const a = await saveProfile(PNG_BYTES_1, 'a.png');
      const original = (await db.media.get(a.photo.id))!;
      if (historical) await db.media.update(original.id, { cattleId: remoteAnimalId, idEntidadRelacionada: remoteAnimalId });
      if (confirmed) {
        await db.media.update(original.id, {
          remoteId: original.id, estadoArchivo: 'subido', syncStatus: 'synced', serverVersion: 2,
          fechaSeleccionPerfilRemota: original.fechaSeleccionPerfil
        });
        await db.outbox.update(original.idOperacionSubida!, { estado: 'confirmed' });
      }
      const originalUpload = await db.outbox.get(original.idOperacionSubida!);
      expect(originalUpload).toMatchObject({ tipoOperacion: 'CREATE', estado: confirmed ? 'confirmed' : 'pending' });
      expect(await raw.media.get(original.id)).toMatchObject({
        _ganabiviEncrypted: { attachment: expect.anything() }
      });
      const b = await saveProfile(PNG_BYTES_2, 'b.png');
      expect((await MediaRepository.getProfilePhotosByCattleIds([ANIMAL_A])).get(ANIMAL_A)?.id).toBe(b.photo.id);

      setOnline(false);
      const selection = await saveProfile(PNG_BYTES_1, 'a-repetida.png');
      expect(await db.media.count()).toBe(2);
      expect(selection).toMatchObject({ duplicated: true, synced: false, photo: { id: original.id } });
      const selected = (await db.media.get(original.id))!;
      expect(selected).toMatchObject({ fechaCaptura: original.fechaCaptura, nombreArchivo: original.nombreArchivo });
      expect(Array.from(new Uint8Array(await readLocalBlobBytes(selected.blobData!)))).toEqual(Array.from(PNG_BYTES_1));
      expect(selected.fechaSeleccionPerfil! > original.fechaSeleccionPerfil!).toBe(true);
      const operations = await db.outbox.where('idEntidad').equals(original.id).toArray();
      expect(operations).toHaveLength(2);
      expect(operations).toEqual(expect.arrayContaining([
        originalUpload,
        expect.objectContaining({
          tipoOperacion: 'UPDATE', estado: 'pending', idRancho: RANCH_A, versionBase: confirmed ? 2 : null,
          payload: { fechaSeleccionPerfil: selected.fechaSeleccionPerfil }
        })
      ]));
      const repeated = await saveProfile(PNG_BYTES_1, 'a-confirmada-otra-vez.png');
      expect(repeated).toMatchObject({ duplicated: true, photo: { id: original.id } });
      expect(await db.outbox.filter((op) => op.tipoOperacion === 'UPDATE').count()).toBe(1);

      DatabaseManager.lockActiveDatabase();
      await DatabaseManager.activateForUser(accountId, key).protectExistingRows();
      expect((await loadAnimalPhotos(ANIMAL_A, RANCH_A)).photos).toHaveLength(2);
      expect((await MediaRepository.getProfilePhotosByCattleIds([ANIMAL_A])).get(ANIMAL_A)?.id).toBe(original.id);
      const repeatedAfterUnlock = await saveProfile(PNG_BYTES_1, 'a-confirmada-al-reabrir.png');
      expect(repeatedAfterUnlock).toMatchObject({ duplicated: true, photo: { id: original.id } });
      expect(await db.outbox.where('idEntidad').equals(original.id).toArray()).toEqual(operations);

      setOnline(true);
      const upload = vi.spyOn(mediaApi, 'upload').mockImplementation(async (form) => makeServerDto({
        idArchivo: String(form.get('idArchivo')), idAnimal: remoteAnimalId,
        fechaSeleccionPerfil: String(form.get('fechaSeleccionPerfil'))
      }));
      const select = vi.spyOn(mediaApi, 'selectProfilePhoto').mockImplementation(async (idArchivo, fechaSeleccionPerfil) =>
        makeServerDto({ idArchivo, idAnimal: remoteAnimalId, fechaSeleccionPerfil }));
      await MediaSyncEngine.syncPendingMedia({ skipPull: true });
      expect(upload.mock.calls.map(([form]) => form.get('idArchivo')).sort()).toEqual(
        (confirmed ? [b.photo.id] : [b.photo.id, original.id]).sort()
      );
      expect(select).toHaveBeenCalledExactlyOnceWith(original.id, selected.fechaSeleccionPerfil);
      expect((await db.outbox.where('idEntidad').equals(original.id).toArray()).map((op) => op.estado))
        .toEqual(['confirmed', 'confirmed']);
    } finally {
      DatabaseManager.resetToDefaultDatabase();
      raw.close();
      await raw.delete();
    }
  });

  it('excluye perfiles ajenos o retirados y conserva la deduplicación documentada de BoviScale', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A, RANCH_B] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'PERFIL-A');
    await seedRanchAndAnimal(RANCH_B, ANIMAL_B, 'PERFIL-B');
    const remoteAnimalId = crypto.randomUUID();
    await db.cattle.update(ANIMAL_A, { remoteId: remoteAnimalId });
    setOnline(false);
    const evidence = {
      blob: photoBlob(PNG_BYTES_1), cattleId: ANIMAL_A, tipo: 'BoviScaleVision' as const, vistaCaptura: 'Lateral'
    };
    const first = await PhotoCaptureService.savePhoto(evidence);
    const source = (await db.media.get(first.photo.id))!;
    const historical = {
      ...source, tipo: 'FotoPerfil' as const, cattleId: remoteAnimalId, idEntidadRelacionada: remoteAnimalId
    };
    await db.media.bulkPut([
      { ...historical, id: crypto.randomUUID(), ranchId: RANCH_B },
      { ...historical, id: crypto.randomUUID(), idEntidadRelacionada: ANIMAL_B },
      { ...historical, id: crypto.randomUUID(), deletedAt: new Date().toISOString() },
      { ...historical, id: crypto.randomUUID(), scopeRemoved: true }
    ]);

    const profile = await PhotoCaptureService.savePhoto({ ...evidence, tipo: 'FotoPerfil' });
    expect(profile.duplicated).toBeUndefined();
    expect(await MediaRepository.getAllActive({ cattleId: ANIMAL_A, tipo: 'FotoPerfil' })).toEqual([
      expect.objectContaining({ id: profile.photo.id, ranchId: RANCH_A })
    ]);
    expect(await PhotoCaptureService.savePhoto(evidence)).toMatchObject({ duplicated: true, photo: { id: first.photo.id } });
    const otherView = await PhotoCaptureService.savePhoto({ ...evidence, vistaCaptura: 'Posterior' });
    expect(otherView.duplicated).toBeUndefined();
    expect(otherView.photo.id).not.toBe(first.photo.id);
    expect(await db.outbox.count()).toBe(3);
  });

  it('envía ambos vínculos con el UUID remoto y guarda el recibo con el UUID local', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    const remoteAnimalId = crypto.randomUUID();
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MEDIA-LOCAL');
    await db.cattle.update(ANIMAL_A, { remoteId: remoteAnimalId });
    const saved = await PhotoCaptureService.savePhoto({
      cattleId: ANIMAL_A, tipo: 'FotoPerfil', deferUpload: true,
      blob: new Blob([PNG_BYTES_1], { type: 'image/png' })
    });
    const upload = vi.spyOn(mediaApi, 'upload').mockResolvedValue(makeServerDto({
      idArchivo: saved.photo.id, idAnimal: remoteAnimalId, idEntidadRelacionada: remoteAnimalId
    }));

    expect((await MediaSyncEngine.syncSingleMedia(saved.photo.id)).synced).toBe(true);
    expect(upload.mock.calls[0][0].get('idAnimal')).toBe(remoteAnimalId);
    expect(upload.mock.calls[0][0].get('idEntidadRelacionada')).toBe(remoteAnimalId);
    expect(await db.media.get(saved.photo.id)).toMatchObject({
      cattleId: ANIMAL_A, idEntidadRelacionada: ANIMAL_A, estadoArchivo: 'subido'
    });
    expect((await MediaRepository.getProfilePhotosByCattleIds([ANIMAL_A])).get(ANIMAL_A)?.id).toBe(saved.photo.id);
  });

  it('consulta por UUID remoto y vincula fotos descargadas al UUID local en ficha e inventario', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    const remoteAnimalId = crypto.randomUUID();
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MEDIA-DESCARGA');
    await db.cattle.update(ANIMAL_A, { remoteId: remoteAnimalId });
    const dto = makeServerDto({ idAnimal: remoteAnimalId, idEntidadRelacionada: remoteAnimalId });
    const list = vi.spyOn(mediaApi, 'list').mockResolvedValue([dto]);

    expect(await MediaSyncEngine.pullRemoteMedia({ cattleId: ANIMAL_A, ranchId: RANCH_A })).toBe(1);
    expect(list).toHaveBeenCalledWith({ idAnimal: remoteAnimalId, idRancho: RANCH_A, incluirEliminados: true });
    expect(await MediaRepository.getByCattleId(ANIMAL_A)).toMatchObject([
      { id: dto.idArchivo, cattleId: ANIMAL_A, idEntidadRelacionada: ANIMAL_A }
    ]);
    expect((await MediaRepository.getProfilePhotosByCattleIds([ANIMAL_A])).get(ANIMAL_A)?.id).toBe(dto.idArchivo);

    // Reparar una asociación guardada por una versión anterior, conservando su Blob.
    const blob = new Blob([PNG_BYTES_1], { type: 'image/png' });
    await db.media.update(dto.idArchivo, { cattleId: remoteAnimalId, idEntidadRelacionada: remoteAnimalId, blobData: blob });
    expect(await MediaSyncEngine.pullRemoteMedia()).toBe(1);
    expect(await db.media.get(dto.idArchivo)).toMatchObject({ cattleId: ANIMAL_A, idEntidadRelacionada: ANIMAL_A, blobData: blob });
  });

  it.each([false, true])('retiene para revisión una foto previa al traslado (destino sincronizado: %s)', async (destinationVisible) => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MEDIA-RETIRADO');
    const initial = (await db.cattle.get(ANIMAL_A))!;
    const saved = await PhotoCaptureService.savePhoto({
      cattleId: ANIMAL_A, tipo: 'FotoPerfil', deferUpload: true,
      blob: new Blob([PNG_BYTES_1], { type: 'image/png' })
    });
    const operation = (await OutboxRepository.getByEntity('media', saved.photo.id))[0];
    await SyncPullEngine.applyBatchAtomically({
      entidad: 'cattle', ranchId: RANCH_A, response: {
        entidad: 'cattle', siguienteCursorOpaco: 'cattle-exit', hayMasPaginas: false,
        cambios: [{ remoteId: ANIMAL_A, operacion: 'DELETE', versionServidor: 2,
          retiradoDelRancho: true, eliminado: true, actualizadoEnServidor: new Date().toISOString(), datos: {} }]
      }
    });
    expect(await db.cattle.get(ANIMAL_A)).toBeUndefined();
    if (destinationVisible) {
      await seedRanchAndAnimal(RANCH_B, ANIMAL_B, 'MEDIA-DESTINO');
      await SyncPullEngine.applyBatchAtomically({
        entidad: 'cattle', ranchId: RANCH_B, response: {
          entidad: 'cattle', siguienteCursorOpaco: 'cattle-arrival', hayMasPaginas: false,
          cambios: [{ remoteId: ANIMAL_A, operacion: 'UPSERT', versionServidor: 2, eliminado: false,
            actualizadoEnServidor: initial.createdAt, datos: { ...initial, ranchId: RANCH_B } }]
        }
      });
      expect(await db.cattle.get(ANIMAL_A)).toMatchObject({ ranchId: RANCH_B });
    }

    const upload = vi.spyOn(mediaApi, 'upload').mockResolvedValue(makeServerDto({ idArchivo: saved.photo.id }));
    await MediaSyncEngine.syncPendingMedia({ skipPull: true });
    await MediaSyncEngine.syncPendingMedia({ skipPull: true });
    await MediaSyncEngine.retryFailedMedia(saved.photo.id);
    expect(upload).not.toHaveBeenCalled();
    expect(await db.outbox.get(operation.idOperacion)).toMatchObject({
      idOperacion: operation.idOperacion, payload: operation.payload, idRancho: RANCH_A, estado: 'failed',
      retiroDeRancho: true, requiereIntervencion: true, ultimoError: expect.stringMatching(/traslad/i)
    });
    expect(await db.media.get(saved.photo.id)).toMatchObject({
      ranchId: RANCH_A, cattleId: ANIMAL_A, blobData: saved.photo.blobData,
      errorSubidaPermanente: true, estadoArchivo: 'error_subida', ultimoErrorSubida: expect.stringMatching(/traslad/i)
    });
  });

  it('un recibo de subida tardío conserva la foto en revisión si Pull confirma el traslado', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MEDIA-RECIBO-TARDIO');
    const saved = await PhotoCaptureService.savePhoto({
      cattleId: ANIMAL_A, tipo: 'FotoPerfil', deferUpload: true,
      blob: new Blob([PNG_BYTES_1], { type: 'image/png' })
    });
    const sent = deferred<void>();
    const receipt = deferred<BackendArchivoMultimediaDto>();
    vi.spyOn(mediaApi, 'upload').mockImplementation(() => {
      sent.resolve();
      return receipt.promise;
    });

    const syncing = MediaSyncEngine.syncSingleMedia(saved.photo.id);
    try {
      await sent.promise;
      await SyncPullEngine.applyBatchAtomically({
        entidad: 'cattle', ranchId: RANCH_A, response: {
          entidad: 'cattle', siguienteCursorOpaco: 'media-exit-in-flight', hayMasPaginas: false,
          cambios: [{ remoteId: ANIMAL_A, operacion: 'DELETE', versionServidor: 2,
            retiradoDelRancho: true, eliminado: true, actualizadoEnServidor: new Date().toISOString(), datos: {} }]
        }
      });
    } finally {
      receipt.resolve(makeServerDto({ idArchivo: saved.photo.id }));
    }
    expect(await syncing).toMatchObject({ synced: false, error: expect.stringMatching(/traslad/i) });
    expect(await OutboxRepository.getByEntity('media', saved.photo.id)).toMatchObject([
      { estado: 'failed', requiereIntervencion: true, retiroDeRancho: true }
    ]);
    expect(await db.media.get(saved.photo.id)).toMatchObject({ blobData: saved.photo.blobData, scopeRemoved: true });
  });

  it('recupera una foto histórica rechazada cuando el UUID del animal se conservó como relación', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'RECUPERA-FOTO');
    const { media } = await MediaRepository.saveCapture({
      fileOrBlob: new Blob([PNG_BYTES_1], { type: 'image/png' }),
      tipo: 'FotoPerfil', cattleId: ANIMAL_A, idEntidadRelacionada: ANIMAL_A, ranchId: RANCH_A
    });
    await db.media.update(media.id, {
      cattleId: undefined, ranchId: undefined,
      estadoArchivo: 'error_subida',
      ultimoErrorSubida: 'Debes indicar el animal o rancho al que pertenece la fotografía.',
      errorSubidaPermanente: true,
      syncStatus: 'error'
    });
    await db.outbox.update(media.idOperacionSubida!, { estado: 'failed' });
    const upload = vi.spyOn(mediaApi, 'upload').mockImplementation(async (form) => {
      expect(form.get('idArchivo')).toBe(media.id);
      expect(form.get('idAnimal')).toBe(ANIMAL_A);
      expect(form.get('idEntidadRelacionada')).toBe(ANIMAL_A);
      expect(form.get('idRancho')).toBe(RANCH_A);
      return makeServerDto({ idArchivo: media.id });
    });

    expect((await MediaSyncEngine.syncPendingMedia({ skipPull: true })).uploadedCount).toBe(1);
    expect(await db.media.get(media.id)).toMatchObject({ cattleId: ANIMAL_A, syncStatus: 'synced', ultimoErrorSubida: null });
    expect(await db.outbox.get(media.idOperacionSubida!)).toMatchObject({ estado: 'confirmed' });
    await MediaSyncEngine.syncPendingMedia({ skipPull: true });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('una solicitud directa espera el mismo envío de la foto que inició Sync', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'FOTO-COMPARTIDA');
    const { media } = await MediaRepository.saveCapture({
      fileOrBlob: new Blob([PNG_BYTES_1], { type: 'image/png' }),
      tipo: 'BoviScaleVision', cattleId: ANIMAL_A, idEntidadRelacionada: ANIMAL_A, ranchId: RANCH_A
    });
    const started = deferred<void>();
    const receipt = deferred<ReturnType<typeof makeServerDto>>();
    const upload = vi.spyOn(mediaApi, 'upload').mockImplementation(() => {
      started.resolve();
      return receipt.promise;
    });

    const background = MediaSyncEngine.syncPendingMedia({ skipPull: true });
    try {
      await started.promise;
      const foreground = MediaSyncEngine.syncSingleMedia(media.id);
      const waiting = Symbol('espera recibo');
      await expect(Promise.race([
        foreground,
        new Promise((resolve) => setTimeout(() => resolve(waiting), 50))
      ])).resolves.toBe(waiting);

      receipt.resolve(makeServerDto({ idArchivo: media.id }));
      await expect(foreground).resolves.toMatchObject({ synced: true });
      expect(upload).toHaveBeenCalledOnce();
    } finally {
      receipt.resolve(makeServerDto({ idArchivo: media.id }));
      await background;
    }
  });

  it('cuenta una sola vez la fotografía y distingue el reintento de un error que requiere atención', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    const { media } = await MediaRepository.saveCapture({
      fileOrBlob: new Blob([PNG_BYTES_1], { type: 'image/png' }), tipo: 'FotoPerfil', ranchId: RANCH_A
    });
    const pending = await SyncScheduler.refreshState(true);
    expect(pending.totalPendingWork).toBe(1);
    expect(pending.counts.pendingFilesCount).toBe(1);
    expect(pending.counts.pendingOperationsCount).toBe(0);

    await db.media.update(media.id, { estadoArchivo: 'error_subida', intentosSubida: 1, errorSubidaPermanente: false });
    await db.outbox.update(media.idOperacionSubida!, { estado: 'retryable' });
    const retrying = await SyncScheduler.refreshState(true);
    expect(retrying.totalPendingWork).toBe(1);
    expect(retrying.totalAttentionCount).toBe(0);

    await db.media.update(media.id, { errorSubidaPermanente: true });
    await db.outbox.update(media.idOperacionSubida!, { estado: 'failed' });
    const failed = await SyncScheduler.refreshState(true);
    expect(failed.totalPendingWork).toBe(0);
    expect(failed.totalAttentionCount).toBe(1);
    expect(failed.counts.failedFilesCount).toBe(1);
    expect(failed.counts.failedOperationsCount).toBe(0);
  });

  it('cancela una fotografía eliminada antes de que se reclame su envío', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    const { media } = await MediaRepository.saveCapture({
      fileOrBlob: new Blob([PNG_BYTES_1], { type: 'image/png' }), tipo: 'FotoPerfil', ranchId: RANCH_A
    });
    const upload = vi.spyOn(mediaApi, 'upload');
    const remove = vi.spyOn(mediaApi, 'remove');
    await MediaRepository.softDeleteMedia(media.id);
    await MediaSyncEngine.syncPendingMedia({ skipPull: true });

    expect(upload).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(await db.media.get(media.id)).toMatchObject({ deletedAt: expect.any(String) });
    expect(await OutboxRepository.getByEntity('media', media.id)).toEqual([]);
  });

  it.each(['recepción tardía', 'respuesta perdida'] as const)(
    'conserva la baja durante la subida con %s y confirma el UUID original', async (timing) => {
      seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
      await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MEDIA-CANCEL');
      const { media } = await MediaRepository.saveCapture({
        fileOrBlob: new Blob([PNG_BYTES_1], { type: 'image/png' }), tipo: 'FotoPerfil', ranchId: RANCH_A,
        cattleId: ANIMAL_A, idEntidadRelacionada: ANIMAL_A
      });
      const original = makeServerDto({ idArchivo: media.id });
      const storedBlob = (await db.media.get(media.id))?.blobData;
      expect(storedBlob).toBeDefined();
      const received = deferred<void>();
      const uploading = deferred<void>();
      const upload = vi.spyOn(mediaApi, 'upload').mockImplementation(async (form) => {
        expect(form.get('idArchivo')).toBe(media.id);
        expect(form.get('idAnimal')).toBe(ANIMAL_A);
        if (form.get('confirmarBaja') === 'true') {
          expect(form.has('archivo')).toBe(false);
          return { ...original, estado: 'Eliminado', eliminadoEn: new Date().toISOString() };
        }
        received.resolve();
        await uploading.promise;
        if (timing === 'respuesta perdida') throw new ApiError('Respuesta perdida', 0);
        return original;
      });
      const remove = vi.spyOn(mediaApi, 'remove').mockResolvedValue(undefined);

      const uploadTask = MediaSyncEngine.syncSingleMedia(media.id);
      await received.promise;
      expect((await PhotoCaptureService.deletePhoto(media.id)).synced).toBe(false);
      expect(remove).not.toHaveBeenCalled();
      const pending = await OutboxRepository.getByEntity('media', media.id);
      expect(pending).toEqual(expect.arrayContaining([
        expect.objectContaining({ idOperacion: media.idOperacionSubida, estado: 'processing' }),
        expect.objectContaining({ tipoOperacion: 'DELETE', estado: 'pending', idEntidad: media.id })
      ]));
      expect((await db.media.get(media.id))?.blobData).toEqual(storedBlob);

      uploading.resolve();
      expect((await uploadTask).synced).toBe(false);
      expect(await MediaRepository.getById(media.id)).toBeUndefined();
      expect(await db.media.get(media.id)).toMatchObject({ deletedAt: expect.any(String), syncStatus: 'pending' });
      expect((await MediaSyncEngine.syncPendingMedia({ skipPull: true })).deletedCount).toBe(1);
      expect(await db.media.get(media.id)).toMatchObject({ id: media.id, estadoRemoto: 'Eliminado', syncStatus: 'synced' });
      expect((await db.media.get(media.id))?.blobData).toBeUndefined();
      expect((await OutboxRepository.getByEntity('media', media.id)).every((op) => op.estado === 'confirmed')).toBe(true);
      if (timing === 'recepción tardía') {
        expect(upload).toHaveBeenCalledOnce();
        expect(remove).toHaveBeenCalledWith(media.id);
      } else {
        expect(upload).toHaveBeenCalledTimes(2);
        expect(remove).not.toHaveBeenCalled();
      }
    }
  );

  it('descarta el recibo de una subida al cambiar de cuenta y recupera la baja al volver', async () => {
    const previous = DatabaseManager.activateForUser(USER_A);
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MEDIA-CLOSE');
    const { media } = await MediaRepository.saveCapture({
      fileOrBlob: new Blob([PNG_BYTES_1], { type: 'image/png' }), tipo: 'FotoPerfil', ranchId: RANCH_A,
      cattleId: ANIMAL_A, idEntidadRelacionada: ANIMAL_A
    });
    const received = deferred<void>();
    const reply = deferred<BackendArchivoMultimediaDto>();
    const upload = vi.spyOn(mediaApi, 'upload').mockImplementationOnce(() => {
      received.resolve();
      return reply.promise;
    });
    const task = MediaSyncEngine.syncSingleMedia(media.id);
    await received.promise;
    await MediaRepository.softDeleteMedia(media.id);
    DatabaseManager.activateForUser(USER_B);
    seedSession({ userId: USER_B, ranchIds: [RANCH_A] });
    const other = { ...media, nombreArchivo: 'foto-de-b.png' };
    await db.media.put(other);
    const storedOther = await db.media.get(media.id);
    reply.resolve(makeServerDto({ idArchivo: media.id }));
    expect((await task).synced).toBe(false);
    expect(await db.media.get(media.id)).toEqual(storedOther);
    expect(await db.outbox.count()).toBe(0);

    const recovered = DatabaseManager.activateForUser(USER_A);
    expect(recovered).not.toBe(previous);
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await MediaSyncEngine.recoverInterruptedUploads();
    expect((await db.outbox.get(media.idOperacionSubida!))?.estado).toBe('unknown_result');
    upload.mockResolvedValueOnce(makeServerDto({ idArchivo: media.id, estado: 'Eliminado', eliminadoEn: new Date().toISOString() }));
    expect((await MediaSyncEngine.syncPendingMedia({ skipPull: true })).deletedCount).toBe(1);
    expect(await db.media.get(media.id)).toMatchObject({ deletedAt: expect.any(String), estadoRemoto: 'Eliminado' });
    DatabaseManager.resetToDefaultDatabase();
    for (const userId of [USER_A, USER_B]) {
      await new FarmBoviLocalDB(DatabaseManager.getDatabaseNameForUser(userId)).delete();
    }
  });

  it('1. Captura offline + recuperación de conexión integrada en SyncEngine: sube animal primero, luego fotografía y conserva Blob local', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MX-001');
    // Crear segundo animal completamente offline para probar orden Push -> Media
    setOnline(false);

    const createdAnimal = await CattleService.create({
      idRancho: RANCH_A,
      idLote: null,
      arete: 'MX-OFF-900',
      raza: 'Angus',
      sexo: 'Hembra',
      fechaNacimiento: null,
      fechaIngreso: '2026-11-24',
      procedencia: 'Propio',
      estado: 'Activo',
      fechaSalida: null,
      observaciones: null
    });

    const blob = new Blob([PNG_BYTES_1], { type: 'image/png' });
    const saved = await PhotoCaptureService.savePhoto({
      blob,
      cattleId: createdAnimal.animal.id,
      tipo: 'FotoPerfil',
      nombreArchivo: 'offline_angus.png'
    });

    expect(saved.synced).toBe(false);
    expect(saved.photo.estadoArchivo).toBe('pendiente_subida');
    expect(saved.photo.cattleId).toBe(createdAnimal.animal.id);
    expect(saved.photo.ranchId).toBe(RANCH_A);
    expect(saved.photo.blobData).toBeInstanceOf(Blob);

    const callOrder: string[] = [];
    vi.spyOn(SyncHttpClient, 'sendOperation').mockImplementation(async (dto) => {
      callOrder.push(`push:${dto.entidad}`);
      return {
        idOperacion: dto.idOperacion,
        entidad: dto.entidad,
        idEntidad: dto.idEntidad,
        remoteId: dto.idEntidad,
        versionServidor: 1,
        resultado: 'ACCEPTED'
      };
    });
    mockCompletedPull();

    const uploadedServerItems: BackendArchivoMultimediaDto[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/media/archivos') && init?.method === 'POST') {
        callOrder.push('media:upload');
        const fd = init.body as FormData;
        const dto = makeServerDto({
          idArchivo: String(fd.get('idArchivo')),
          idRancho: String(fd.get('idRancho')),
          idAnimal: String(fd.get('idAnimal')),
          nombreArchivo: String(fd.get('nombreArchivo')),
          tamanoBytes: PNG_BYTES_1.byteLength
        });
        uploadedServerItems.push(dto);
        return new Response(JSON.stringify(dto), {
          status: 201,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.includes('/media/archivos') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(uploadedServerItems), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    // Recuperar conexión -> ejecutar ciclo único del SyncEngine existente
    setOnline(true);
    const cycle = await SyncEngine.sync();

    expect(cycle).not.toBeNull();
    expect(cycle?.allTasksCompleted).toBe(true);
    expect(cycle?.media?.uploadedCount).toBe(1);
    expect(cycle?.hasDataChanges).toBe(true);

    // El animal se envió en Push antes de subir la fotografía
    expect(callOrder.indexOf('push:cattle')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('media:upload')).toBeGreaterThan(callOrder.indexOf('push:cattle'));

    // Metadatos remotos asociados, outbox confirmado y Blob local intacto
    const syncedMedia = (await db.media.get(saved.photo.id))!;
    expect(syncedMedia.estadoArchivo).toBe('subido');
    expect(syncedMedia.syncStatus).toBe('synced');
    expect(syncedMedia.remoteId).toBe(saved.photo.id);
    expect(syncedMedia.urlRemota).toBe(`/api/media/archivos/${saved.photo.id}/contenido`);
    expect(syncedMedia.proveedorAlmacenamiento).toBe('LocalFileSystem');
    expect(syncedMedia.estadoRemoto).toBe('Disponible');
    expect(syncedMedia.fechaCarga).toBeTruthy();
    expect(syncedMedia.blobData).toBeDefined();

    const ops = await OutboxRepository.getByEntity('media', saved.photo.id);
    expect(ops[0].estado).toBe('confirmed');
  });

  it('2. Subida interrumpida (cierre abrupto y caída de red en vuelo): recupera tras reinicio sin perder el Blob ni duplicar', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MX-INT-1');

    // Guardar offline y simular cierre abrupto dejando estado en 'subiendo' y outbox 'processing'
    setOnline(false);
    const saved = await PhotoCaptureService.savePhoto({
      blob: new Blob([PNG_BYTES_1], { type: 'image/png' }),
      cattleId: ANIMAL_A,
      tipo: 'BoviScaleVision'
    });
    const op = (await OutboxRepository.getByEntity('media', saved.photo.id))[0];
    await db.media.update(saved.photo.id, { estadoArchivo: 'subiendo' });
    await db.outbox.update(op.idOperacion, { estado: 'processing' });

    // Simular cierre y reapertura de la aplicación (IndexedDB close -> open)
    db.close();
    await db.open();

    // Intento 1 tras reabrir: se cae la red a mitad del POST
    setOnline(true);
    mockCompletedPull();
    const sentMediaIds: string[] = [];
    let attempt = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/media/archivos') && init?.method === 'POST') {
        attempt++;
        const fd = init.body as FormData;
        const idArchivo = String(fd.get('idArchivo'));
        sentMediaIds.push(idArchivo);

        if (attempt === 1) {
          setOnline(false);
          throw new TypeError('Failed to fetch');
        }

        return new Response(
          JSON.stringify(
            makeServerDto({
              idArchivo,
              idRancho: RANCH_A,
              idAnimal: ANIMAL_A,
              tipo: 'BoviScaleVision'
            })
          ),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    const droppedSummary = await MediaSyncEngine.syncPendingMedia();
    expect(droppedSummary.offlineInterrupted).toBe(true);
    expect(droppedSummary.uploadedCount).toBe(0);

    // Confirmar que tras caída de red: vuelve a 'pendiente_subida', NO pierde Blob y NO quema intentos
    const afterDrop = (await db.media.get(saved.photo.id))!;
    expect(afterDrop.estadoArchivo).toBe('pendiente_subida');
    expect(afterDrop.intentosSubida).toBe(0);
    expect(afterDrop.blobData).toBeDefined();

    // Intento 2: regresa la red -> sube el mismo idArchivo y confirma
    setOnline(true);
    const recoveredCycle = await SyncEngine.sync();
    expect(recoveredCycle?.media?.uploadedCount).toBe(1);
    expect(sentMediaIds).toEqual([saved.photo.id, saved.photo.id]);

    const afterRecovery = (await db.media.get(saved.photo.id))!;
    expect(afterRecovery.estadoArchivo).toBe('subido');
    expect(afterRecovery.syncStatus).toBe('synced');
    expect(afterRecovery.blobData).toBeDefined();
  });

  it('3. Reintentos con backoff, errores recuperables, archivos demasiado grandes y no bloqueo de otras fotografías', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MX-RET-1');
    setOnline(false);

    // Foto 1: sufrirá un error 503 recuperable en el primer intento
    const photoTransient = await PhotoCaptureService.savePhoto({
      blob: new Blob([PNG_BYTES_1], { type: 'image/png' }),
      cattleId: ANIMAL_A,
      tipo: 'FotoPerfil',
      nombreArchivo: 'recuperable.png'
    });

    // Foto 2: fotografía válida en la misma cola que NO debe quedar bloqueada por Foto 1
    const photoHealthy = await PhotoCaptureService.savePhoto({
      blob: new Blob([PNG_BYTES_2], { type: 'image/png' }),
      cattleId: ANIMAL_A,
      tipo: 'BoviScaleVision',
      nombreArchivo: 'sana.png'
    });

    // Foto 3: archivo que supera 10 MB insertado en cola (p. ej. límite previo/413)
    const oversizedId = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.media.put({
      id: oversizedId,
      ranchId: RANCH_A,
      cattleId: ANIMAL_A,
      entidadRelacionada: 'cattle',
      idEntidadRelacionada: ANIMAL_A,
      tipo: 'FotoPerfil',
      nombreArchivo: 'gigante.jpg',
      mimeType: 'image/jpeg',
      tamanoBytes: 12 * 1024 * 1024,
      blobData: { size: 12 * 1024 * 1024, type: 'image/jpeg' } as Blob,
      estadoArchivo: 'pendiente_subida',
      intentosSubida: 0,
      ultimoErrorSubida: null,
      fechaCaptura: now,
      createdAt: now,
      updatedAt: now,
      syncStatus: 'pending',
      deletedAt: null
    });

    setOnline(true);
    let transientCalls = 0;
    let oversizedCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/media/archivos') && init?.method === 'POST') {
        const fd = init.body as FormData;
        const idArchivo = String(fd.get('idArchivo'));

        if (idArchivo === oversizedId) {
          oversizedCalls++;
          return new Response(JSON.stringify({ detail: 'Archivo demasiado grande' }), {
            status: 413,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        if (idArchivo === photoTransient.photo.id) {
          transientCalls++;
          if (transientCalls === 1) {
            return new Response(JSON.stringify({ detail: 'Servicio temporalmente saturado' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' }
            });
          }
        }

        return new Response(
          JSON.stringify(makeServerDto({ idArchivo, idRancho: RANCH_A, idAnimal: ANIMAL_A })),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    // Ciclo 1: Foto 1 falla (503 recuperable), Foto 2 SÍ sube sin bloquearse, Foto 3 se rechaza por tamaño (> 10 MB) sin transmitir
    const cycle1 = await MediaSyncEngine.syncPendingMedia({ skipPull: true });
    expect(cycle1.uploadedCount).toBe(1);
    expect(cycle1.errorCount).toBe(2);
    expect(oversizedCalls).toBe(0);

    const healthyInDb = (await db.media.get(photoHealthy.photo.id))!;
    expect(healthyInDb.estadoArchivo).toBe('subido');

    const transientInDb = (await db.media.get(photoTransient.photo.id))!;
    expect(transientInDb.estadoArchivo).toBe('error_subida');
    expect(transientInDb.errorSubidaPermanente).toBe(false);
    expect(transientInDb.intentosSubida).toBe(1);
    expect(transientInDb.proximoIntentoSubida).toBeTruthy();
    expect(transientInDb.ultimoErrorSubida).toMatch(/saturado/i);
    expect(transientInDb.blobData).toBeDefined(); // Blob local conservado

    const oversizedInDb = (await db.media.get(oversizedId))!;
    expect(oversizedInDb.estadoArchivo).toBe('error_subida');
    expect(oversizedInDb.errorSubidaPermanente).toBe(true);
    expect(oversizedInDb.ultimoErrorSubida).toMatch(/10 MB/i);
    expect(oversizedInDb.blobData).toBeDefined(); // Nunca borrar Blob sin confirmación

    // Ciclo 2 inmediato: respeta backoff de Foto 1 y NO reintenta Foto 3 (permanente)
    const cycle2 = await MediaSyncEngine.syncPendingMedia({ skipPull: true });
    expect(cycle2.skippedBackoffCount).toBe(1);
    expect(cycle2.uploadedCount).toBe(0);
    expect(transientCalls).toBe(1);

    // Reintento manual/recuperado de Foto 1 -> sube y confirma
    const retryRes = await PhotoCaptureService.retryPhotoUpload(photoTransient.photo.id);
    expect(retryRes.synced).toBe(true);
    expect(transientCalls).toBe(2);

    const recoveredTransient = (await db.media.get(photoTransient.photo.id))!;
    expect(recoveredTransient.estadoArchivo).toBe('subido');
    expect(recoveredTransient.ultimoErrorSubida).toBeNull();
  });

  it('4. Archivo duplicado: evita guardar y subir dos veces exactamente la misma fotografía para el mismo animal', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MX-DUP-1');

    let uploadCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/media/archivos') && init?.method === 'POST') {
        uploadCalls++;
        const fd = init.body as FormData;
        return new Response(
          JSON.stringify(
            makeServerDto({
              idArchivo: String(fd.get('idArchivo')),
              idRancho: RANCH_A,
              idAnimal: ANIMAL_A
            })
          ),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    const first = await PhotoCaptureService.savePhoto({
      blob: new Blob([JPEG_BYTES], { type: 'image/jpeg' }),
      cattleId: ANIMAL_A,
      tipo: 'FotoPerfil',
      nombreArchivo: 'misma_vaca.jpg'
    });
    expect(first.synced).toBe(true);
    expect(first.duplicated).toBeFalsy();
    expect(uploadCalls).toBe(1);

    // Capturar/seleccionar exactamente los mismos bytes otra vez para el mismo animal y tipo
    const second = await PhotoCaptureService.savePhoto({
      blob: new Blob([JPEG_BYTES], { type: 'image/jpeg' }),
      cattleId: ANIMAL_A,
      tipo: 'FotoPerfil',
      nombreArchivo: 'copia_misma_vaca.jpg'
    });
    expect(second.duplicated).toBe(true);
    expect(second.photo.id).toBe(first.photo.id);
    expect(uploadCalls).toBe(1); // No se subió una segunda vez

    const activePhotos = await MediaRepository.getByCattleId(ANIMAL_A);
    expect(activePhotos).toHaveLength(1);

    // Re-ejecutar syncPendingMedia tampoco vuelve a subir el archivo ya sincronizado
    const extraSync = await MediaSyncEngine.syncPendingMedia({ skipPull: true });
    expect(extraSync.uploadedCount).toBe(0);
    expect(uploadCalls).toBe(1);
  });

  it('preserva el registro de una fotografía con los mismos bytes y otra documentación', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'DOC-FOTO');
    const upload = vi.spyOn(mediaApi, 'upload').mockImplementation(async (form) => makeServerDto({
      idArchivo: String(form.get('idArchivo')),
      idRancho: RANCH_A,
      idAnimal: ANIMAL_A,
      vistaCaptura: String(form.get('vistaCaptura')),
      origenFechaCaptura: 'registro'
    }));
    const capture = {
      fileOrBlob: new Blob([PNG_BYTES_1], { type: 'image/png' }),
      tipo: 'FotoPerfil' as const,
      ranchId: RANCH_A,
      cattleId: ANIMAL_A
    };
    const first = await MediaRepository.saveCapture({ ...capture, vistaCaptura: 'Frontal' });
    expect((await MediaSyncEngine.syncPendingMedia({ skipPull: true })).uploadedCount).toBe(1);

    const second = await MediaRepository.saveCapture({ ...capture, vistaCaptura: 'Lateral' });
    expect(second.duplicated).toBeFalsy();
    expect((await MediaSyncEngine.syncPendingMedia({ skipPull: true })).uploadedCount).toBe(1);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls[1][0].get('vistaCaptura')).toBe('Lateral');
    expect(await db.media.get(first.media.id)).toMatchObject({ remoteId: first.media.id, vistaCaptura: 'Frontal' });
    expect(await db.media.get(second.media.id)).toMatchObject({ remoteId: second.media.id, vistaCaptura: 'Lateral' });
  });

  it('5. Cambio de dispositivo: sincroniza solo metadatos sin descargar binarios innecesarios y visualiza bajo demanda con autorización', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A], token: 'jwt-device-2' });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MX-DEV2');
    mockCompletedPull();

    const remoteId = crypto.randomUUID();
    const remoteDto = makeServerDto({
      idArchivo: remoteId,
      idRancho: RANCH_A,
      idAnimal: ANIMAL_A,
      nombreArchivo: 'foto_dispositivo_1.png'
    });

    const contentDownloadHeaders: Array<string | null> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/media/archivos/${remoteId}/contenido`)) {
        const headers = new Headers(init?.headers);
        contentDownloadHeaders.push(headers.get('Authorization'));
        const response = new Response(PNG_BYTES_1, { headers: { 'Content-Type': 'image/png' } });
        Object.defineProperty(response, 'blob', {
          value: async () => new NodeBlob([PNG_BYTES_1], { type: 'image/png' })
        });
        return response;
      }
      if (url.includes('/media/archivos')) {
        return new Response(JSON.stringify([remoteDto]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    // Dispositivo 2 inicia con IndexedDB sin fotos locales y sincroniza vía SyncEngine
    const cycle = await SyncEngine.sync();
    expect(cycle?.media?.pulledCount).toBe(1);

    // Regla: NO descargar binarios innecesarios durante la sincronización
    expect(contentDownloadHeaders).toHaveLength(0);

    const pulled = (await db.media.get(remoteId))!;
    expect(pulled).toBeDefined();
    expect(pulled.cattleId).toBe(ANIMAL_A);
    expect(pulled.estadoArchivo).toBe('subido');
    expect(pulled.blobData).toBeUndefined();
    expect(pulled.urlRemota).toBe(`/api/media/archivos/${remoteId}/contenido`);
    expect(pulled.proveedorAlmacenamiento).toBe('LocalFileSystem');

    // Al visualizar en UI con <BlobImage>, descarga bajo demanda adjuntando Authorization Bearer
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:farmbovi-device2-img');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { container, unmount } = render(
      createElement(BlobImage, {
        blob: pulled.blobData,
        remoteUrl: pulled.urlRemota,
        alt: 'Foto sincronizada desde otro dispositivo'
      })
    );

    await waitFor(() => {
      const img = container.querySelector('img');
      expect(img).not.toBeNull();
      expect(img?.getAttribute('src')).toBe('blob:farmbovi-device2-img');
      expect(img?.getAttribute('loading')).toBe('lazy');
    });

    await vi.waitFor(async () => {
      expect((await db.media.get(remoteId))?.blobData?.size).toBe(PNG_BYTES_1.byteLength);
    });
    expect(contentDownloadHeaders).toEqual(['Bearer jwt-device-2']);
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);

    unmount();
    expect(revokeSpy).toHaveBeenCalledWith('blob:farmbovi-device2-img');
  });

  it('6. Eliminación autorizada y aislamiento por rancho: propaga baja a otro dispositivo y bloquea acceso de rancho ajeno', async () => {
    seedSession({ userId: USER_A, ranchIds: [RANCH_A] });
    await seedRanchAndAnimal(RANCH_A, ANIMAL_A, 'MX-DEL-A');
    await seedRanchAndAnimal(RANCH_B, ANIMAL_B, 'MX-DEL-B');

    const mediaId = crypto.randomUUID();
    const now = new Date().toISOString();
    const syncedA: LocalMedia = {
      id: mediaId,
      remoteId: mediaId,
      ranchId: RANCH_A,
      cattleId: ANIMAL_A,
      entidadRelacionada: 'cattle',
      idEntidadRelacionada: ANIMAL_A,
      tipo: 'FotoPerfil',
      nombreArchivo: 'a_eliminar.png',
      mimeType: 'image/png',
      tamanoBytes: PNG_BYTES_1.byteLength,
      blobData: new Blob([PNG_BYTES_1], { type: 'image/png' }),
      urlRemota: `/api/media/archivos/${mediaId}/contenido`,
      estadoArchivo: 'subido',
      intentosSubida: 0,
      fechaCaptura: now,
      createdAt: now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: 1,
      deletedAt: null
    };
    await db.media.put(syncedA);

    // También guardar una foto pendiente perteneciente a Rancho B (ajeno a Usuario A)
    const foreignMediaId = crypto.randomUUID();
    await db.media.put({
      ...syncedA,
      id: foreignMediaId,
      remoteId: undefined,
      ranchId: RANCH_B,
      cattleId: ANIMAL_B,
      idEntidadRelacionada: ANIMAL_B,
      urlRemota: null,
      estadoArchivo: 'pendiente_subida',
      syncStatus: 'pending'
    });

    const deletedRemoteIds: string[] = [];
    const uploadedRemoteIds: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/media/archivos/${mediaId}`) && init?.method === 'DELETE') {
        deletedRemoteIds.push(mediaId);
        return new Response(null, { status: 204 });
      }
      if (url.includes('/media/archivos') && init?.method === 'POST') {
        const fd = init.body as FormData;
        uploadedRemoteIds.push(String(fd.get('idArchivo')));
        return new Response(JSON.stringify({ detail: 'Forbidden' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.includes('/media/archivos')) {
        // Simular que el servidor ahora reporta el registro como eliminado
        return new Response(
          JSON.stringify([
            makeServerDto({
              idArchivo: mediaId,
              idRancho: RANCH_A,
              idAnimal: ANIMAL_A,
              estado: 'Eliminado',
              eliminadoEn: now,
              versionRegistro: 2
            })
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    // Usuario A elimina su fotografía de Rancho A -> sincroniza DELETE y NO toca la foto de Rancho B
    const delRes = await PhotoCaptureService.deletePhoto(mediaId);
    expect(delRes.synced).toBe(true);
    expect(deletedRemoteIds).toEqual([mediaId]);
    expect(uploadedRemoteIds).toHaveLength(0);

    const afterDelete = (await db.media.get(mediaId))!;
    expect(afterDelete.deletedAt).toBeTruthy();
    expect(afterDelete.estadoRemoto).toBe('Eliminado');
    expect(afterDelete.blobData).toBeUndefined();

    // Foto de Rancho B sigue intacta en cola local (respeto estricto de permisos por rancho)
    const foreignAfter = (await db.media.get(foreignMediaId))!;
    expect(foreignAfter.estadoArchivo).toBe('pendiente_subida');
    expect(foreignAfter.ultimoErrorSubida ?? null).toBeNull();

    // Simular Dispositivo 2 que todavía tenía la foto en caché -> al hacer pullRemoteMedia se marca eliminada
    await db.media.put({
      ...syncedA,
      deletedAt: null,
      blobData: undefined,
      syncStatus: 'synced'
    });
    const reconciled = await MediaSyncEngine.pullRemoteMedia({ ranchId: RANCH_A });
    expect(reconciled).toBe(1);
    const device2After = (await db.media.get(mediaId))!;
    expect(device2After.deletedAt).toBeTruthy();
    expect(device2After.estadoRemoto).toBe('Eliminado');

    // Intento de eliminación no autorizada (servidor responde 403) -> NO confirma falsamente el outbox
    seedSession({ userId: USER_B, ranchIds: [RANCH_A] });
    const unauthorizedMediaId = crypto.randomUUID();
    await db.media.put({
      ...syncedA,
      id: unauthorizedMediaId,
      remoteId: unauthorizedMediaId,
      deletedAt: null
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'No tienes permisos sobre el rancho.' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const forbiddenDel = await PhotoCaptureService.deletePhoto(unauthorizedMediaId);
    expect(forbiddenDel.synced).toBe(false);
    const delOps = await OutboxRepository.getByEntity('media', unauthorizedMediaId);
    expect(delOps.some((o) => o.tipoOperacion === 'DELETE' && o.estado === 'failed')).toBe(true);
  });
});
