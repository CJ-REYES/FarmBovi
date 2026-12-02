import { mockLocalStorageKeyApi } from '../test/mock-local-storage-key';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DatabaseManager, db } from '../lib/database/db';
import { AuthService } from './auth.service';
import { setAuthSessionContext } from '../lib/auth-session-context';
import { AuthTokenStore } from '../lib/auth-storage';
import { RanchService } from './ranch.service';
import { LotRepository } from '../lib/database/repositories/lot.repository';
import { CattleRepository } from '../lib/database/repositories/cattle.repository';
import { MovementRepository } from '../lib/database/repositories/movement.repository';
import { PushSyncEngine } from './sync/push-sync.engine';
import { SyncHttpClient, getOrCreateDeviceId } from './sync/sync-http.client';
import { mapRemoteChangeToLocalEntity } from './sync/sync-pull.mapper';
import { PULL_ENTITY_ORDER } from './sync/sync-pull.engine';
import type { LocalAlert, LocalCattle, LocalRanch } from '../lib/database/schema';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('Integración extremo a extremo de módulos ganaderos (Sync, Auth, Offline Ranch, Pull)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    mockLocalStorageKeyApi();
    window.localStorage.clear();
    window.sessionStorage.clear();
    AuthTokenStore.clearAllTokens();
    AuthService.logout({ skipServerCall: true });
    DatabaseManager.activateForUser(USER_ID);
    await Promise.all([
      db.ranches.clear(),
      db.lots.clear(),
      db.cattle.clear(),
      db.weighings.clear(),
      db.healthRecords.clear(),
      db.treatments.clear(),
      db.feedingRecords.clear(),
      db.movements.clear(),
      db.alerts.clear(),
      db.outbox.clear(),
      db.syncCheckpoints.clear(),
      db.syncMetadata.clear()
    ]);
  });

  it('envía idDispositivo coherente en login y tryRefreshSession para evitar AUTH_DEVICE_MISMATCH', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, body });

      if (url.includes('/auth/login')) {
        return new Response(
          JSON.stringify({
            token: 'jwt-initial',
            refreshToken: 'refresh-initial',
            expiraEn: new Date(Date.now() + 3600_000).toISOString(),
            idUsuario: USER_ID,
            nombre: 'Productor Test',
            correo: 'prod@test.local',
            idDispositivo: body.idDispositivo,
            ranchos: []
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/auth/refresh')) {
        const loginDeviceId = calls.find((c) => c.url.includes('/auth/login'))?.body.idDispositivo;
        if (!body.idDispositivo || body.idDispositivo !== loginDeviceId) {
          return new Response(JSON.stringify({ code: 'AUTH_DEVICE_MISMATCH' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(
          JSON.stringify({
            token: 'jwt-rotated',
            refreshToken: 'refresh-rotated',
            expiraEn: new Date(Date.now() + 3600_000).toISOString(),
            idUsuario: USER_ID,
            nombre: 'Productor Test',
            correo: 'prod@test.local',
            idDispositivo: body.idDispositivo,
            ranchos: []
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    await AuthService.login('prod@test.local', 'Clave123!');
    const expectedDeviceId = getOrCreateDeviceId();
    const loginCall = calls.find((c) => c.url.includes('/auth/login'));
    expect(loginCall?.body.idDispositivo).toBe(expectedDeviceId);

    const refreshed = await AuthService.tryRefreshSession();
    expect(refreshed).toBe(true);
    const refreshCall = calls.find((c) => c.url.includes('/auth/refresh'));
    expect(refreshCall?.body.idDispositivo).toBe(expectedDeviceId);
  });

  it('permite crear un rancho offline junto con lote y animal hijo y sincronizarlos en el mismo ciclo sin falso 403', async () => {
    const onlineSpy = vi.spyOn(navigator, 'onLine', 'get');
    onlineSpy.mockReturnValue(false);

    setAuthSessionContext({
      idUsuario: USER_ID, nombre: 'Admin Offline', correo: 'admin@test.local',
      expiraEn: new Date(Date.now() + 3600_000).toISOString(), ranchos: [],
      authMode: 'bearer', token: 'jwt-online-ready'
    });
    AuthTokenStore.setAccessToken('jwt-online-ready');

    // Crear rancho + lote + bovino COMPRADO (con procedenciaDetalle) estando offline
    const ranchRes = await RanchService.create({
      nombre: 'Rancho Nuevo Offline',
      ubicacionGeneral: 'Jalisco',
      estado: 'Activo'
    });
    expect(ranchRes.synced).toBe(false);

    const lotId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await LotRepository.create(
      {
        id: lotId,
        ranchId: ranchRes.ranch.id,
        nombre: 'Potrero Offline 1',
        ubicacion: 'Este',
        capacidad: 25,
        estado: 'Activo'
      },
      { idRancho: ranchRes.ranch.id, nombre: 'Potrero Offline 1', ubicacion: 'Este', estado: 'Activo' }
    );

    const animalId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await CattleRepository.create(
      {
        id: animalId,
        ranchId: ranchRes.ranch.id,
        loteId: lotId,
        arete: 'OFF-RANCH-01',
        areteSiniiga: 'OFF-RANCH-01',
        raza: 'Angus',
        sexo: 'Hembra',
        gender: 'Hembra',
        fechaIngreso: '2026-11-28',
        procedencia: 'COMPRADO',
        procedenciaDetalle: { proveedor: 'Proveedor Sierra', precioCompra: 19500 },
        estado: 'Activo'
      },
      {
        idRancho: ranchRes.ranch.id,
        idLote: lotId,
        arete: 'OFF-RANCH-01',
        raza: 'Angus',
        sexo: 'Hembra',
        fechaIngreso: '2026-11-28',
        procedencia: 'COMPRADO',
        procedenciaDetalle: { proveedor: 'Proveedor Sierra', precioCompra: 19500 },
        estado: 'Activo'
      }
    );

    // Reconectar y ejecutar un único ciclo Push
    onlineSpy.mockReturnValue(true);
    const pushedPayloads: Array<{ entidad: string; payload: Record<string, unknown> }> = [];
    vi.spyOn(SyncHttpClient, 'sendOperation').mockImplementation(async (dto) => {
      pushedPayloads.push({
        entidad: dto.entidad,
        payload: dto.payload as Record<string, unknown>
      });
      return {
        idOperacion: dto.idOperacion,
        entidad: dto.entidad,
        idEntidad: dto.idEntidad,
        resultado: 'ACCEPTED',
        remoteId: dto.idEntidad,
        versionServidor: 1,
        codigoHttp: 201
      };
    });

    const summary = await PushSyncEngine.pushPendingOperations();
    expect(summary.confirmedCount).toBe(3);
    expect(summary.forbiddenCount ?? 0).toBe(0);
    expect(pushedPayloads.map((p) => p.entidad)).toEqual(['ranches', 'lots', 'cattle']);

    // Verificar que procedenciaDetalle NO se perdió al serializar Animal hacia el Backend
    const cattleOp = await db.outbox.where('entidad').equals('cattle').first();
    const serialized = SyncHttpClient.serializeOperationDto(cattleOp!, null, ranchRes.ranch.id);
    expect((serialized.payload as Record<string, unknown>).procedenciaDetalle).toEqual({
      proveedor: 'Proveedor Sierra',
      precioCompra: 19500
    });
  });

  it('mapea fielmente ranches, treatments, alerts reabiertas y limpia procedenciaDetalle a null en Pull; Venta limpia loteId', async () => {
    expect(PULL_ENTITY_ORDER).toContain('ranches');
    expect(PULL_ENTITY_ORDER).toContain('treatments');

    const ranchId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const animalId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const lotId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const eventId = '12121212-1212-4121-8121-121212121212';
    const treatmentId = '34343434-3434-4343-8343-343434343434';
    const alertId = '56565656-5656-4565-8565-565656565656';

    const mappedRanch = (await mapRemoteChangeToLocalEntity('ranches', {
      remoteId: ranchId,
      operacion: 'UPSERT',
      eliminado: false,
      versionServidor: 1,
      actualizadoEnServidor: '2026-11-28T12:00:00Z',
      datos: { nombre: 'Rancho Pull', ubicacionGeneral: 'Veracruz', estado: 'Activo' }
    })) as LocalRanch;
    expect(mappedRanch.nombre).toBe('Rancho Pull');

    // Cattle Pull con procedenciaDetalle=null limpia detalle previo en lugar de resucitarlo
    const existingCattle = {
      id: animalId,
      ranchId,
      arete: 'PULL-1',
      areteSiniiga: 'PULL-1',
      raza: 'Angus',
      sexo: 'Hembra',
      gender: 'Hembra',
      fechaIngreso: '2026-01-01',
      procedencia: 'COMPRADO',
      procedenciaDetalle: { proveedor: 'Viejo Proveedor' },
      estado: 'Activo',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      syncStatus: 'synced' as const,
      serverVersion: 1,
      deletedAt: null
    };
    const updatedCattle = (await mapRemoteChangeToLocalEntity(
      'cattle',
      {
        remoteId: animalId,
        operacion: 'UPSERT',
        eliminado: false,
        versionServidor: 2,
        actualizadoEnServidor: '2026-11-28T12:05:00Z',
        datos: {
          ranchId,
          areteSiniiga: 'PULL-1',
          raza: 'Angus',
          gender: 'Hembra',
          procedencia: 'PROPIO',
          procedenciaDetalle: null,
          estado: 'Activo'
        }
      },
      existingCattle
    )) as LocalCattle;
    expect(updatedCattle.procedenciaDetalle).toBeNull();

    // Reabrir alerta Completado -> Pendiente actualiza leida=false y fechaCompletado=null
    const existingAlert = {
      id: alertId,
      ranchId,
      tipo: 'Vacuna',
      prioridad: 'Media',
      mensaje: 'Aplicar refuerzo',
      leida: true,
      estado: 'Completado',
      fecha: '2026-12-01T10:00:00Z',
      fechaCompletado: '2026-11-28T09:00:00Z',
      createdAt: '2026-11-20T00:00:00Z',
      updatedAt: '2026-11-28T09:00:00Z',
      syncStatus: 'synced' as const,
      serverVersion: 1,
      deletedAt: null
    };
    const reopenedAlert = (await mapRemoteChangeToLocalEntity(
      'alerts',
      {
        remoteId: alertId,
        operacion: 'UPSERT',
        eliminado: false,
        versionServidor: 2,
        actualizadoEnServidor: '2026-11-28T12:10:00Z',
        datos: {
          ranchId,
          tipo: 'Vacuna',
          descripcion: 'Aplicar refuerzo',
          fechaProgramada: '2026-12-01T10:00:00Z',
          estado: 'Pendiente',
          fechaCompletado: null,
          leida: false
        }
      },
      existingAlert
    )) as LocalAlert;
    expect(reopenedAlert.estado).toBe('Pendiente');
    expect(reopenedAlert.leida).toBe(false);
    expect(reopenedAlert.fechaCompletado).toBeNull();

    // Treatment Pull hereda ranchId y resuelve cattleId desde healthRecords
    await db.cattle.put({ ...existingCattle, loteId: lotId });
    await db.healthRecords.put({
      id: eventId,
      remoteId: eventId,
      ranchId,
      cattleId: animalId,
      tipo: 'Enfermedad',
      descripcion: 'Fiebre',
      fecha: '2026-11-27T10:00:00Z',
      createdAt: '2026-11-27T10:00:00Z',
      updatedAt: '2026-11-27T10:00:00Z',
      syncStatus: 'synced',
      serverVersion: 1,
      deletedAt: null
    });
    const mappedTreatment = await mapRemoteChangeToLocalEntity('treatments', {
      remoteId: treatmentId,
      operacion: 'UPSERT',
      eliminado: false,
      versionServidor: 1,
      actualizadoEnServidor: '2026-11-28T12:15:00Z',
      datos: {
        eventoSanitarioId: eventId,
        cattleId: animalId,
        producto: 'Antibiótico X',
        dosis: 5,
        unidadDosis: 'ml',
        frecuencia: 'Cada 24h',
        fechaInicio: '2026-11-28T10:00:00Z',
        responsable: 'MVZ',
        estado: 'En curso'
      }
    });
    expect(mappedTreatment.ranchId).toBe(ranchId);

    // Movimiento de Venta limpia loteId del animal localmente y encola idLote: null
    await MovementRepository.createMovementWithSideEffects({
      idMovimiento: '78787878-7878-4787-8787-787878787878',
      cattleId: animalId,
      ranchId,
      tipo: 'Venta',
      fecha: '2026-11-28T15:00:00Z',
      origenLotId: lotId,
      destinoExterno: 'Comprador Regional',
      motivo: 'Venta directa',
      backendPayload: {
        idAnimal: animalId,
        tipo: 'Venta',
        idLoteOrigen: lotId,
        idLoteDestino: null,
        origenExterno: null,
        destinoExterno: 'Comprador Regional',
        fecha: '2026-11-28T15:00:00Z',
        motivo: 'Venta directa'
      }
    });
    const soldAnimal = await db.cattle.get(animalId);
    expect(soldAnimal?.estado).toBe('Vendido');
    expect(soldAnimal?.loteId).toBeUndefined();
  });
});
