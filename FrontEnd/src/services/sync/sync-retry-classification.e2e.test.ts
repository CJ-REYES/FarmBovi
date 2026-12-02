import { mockLocalStorageKeyApi } from '../../test/mock-local-storage-key';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  PERSISTED_SESSION_META_KEY,
  notifyAuthenticatedSessionEstablished,
  registerTokenRefreshHandler
} from '../../lib/api';
import { setAuthSessionContext } from '../../lib/auth-session-context';
import type { AuthSession } from '../../types/auth';
import { AuthTokenStore } from '../../lib/auth-storage';
import { DatabaseManager, db } from '../../lib/database/db';
import { CheckpointRepository } from '../../lib/database/repositories/checkpoint.repository';
import {
  MAX_PUSH_RETRY_ATTEMPTS,
  OutboxRepository
} from '../../lib/database/repositories/outbox.repository';
import { SyncMetadataRepository } from '../../lib/database/repositories/sync-metadata.repository';
import { generateAccountDataKey } from '../../lib/security/local-crypto';
import { AuthService } from '../auth.service';
import { ConnectivityService } from '../connectivity.service';
import { LotService } from '../lot.service';
import { MediaSyncEngine } from './media-sync.engine';
import { PushSyncEngine } from './push-sync.engine';
import {
  classifySyncError,
  computeBackoffWithJitterMs
} from './sync-error-classifier';
import { SyncHttpClient } from './sync-http.client';
import { SyncCrossTabLock } from './sync-lock';
import { SyncPullEngine } from './sync-pull.engine';
import { SyncScheduler } from './sync-scheduler';

const RANCH_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeJwt(expOffsetSeconds: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const payload = btoa(
    JSON.stringify({
      sub: USER_ID,
      exp: Math.floor(Date.now() / 1000) + expOffsetSeconds
    })
  )
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${header}.${payload}.signature`;
}

function setOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online
  });
}

function seedSession(options?: { accessToken?: string; refreshToken?: string | null }): void {
  const token = options?.accessToken ?? makeJwt(3600);
  const sessionObj: AuthSession = {
    token,
    authMode: 'bearer',
    expiraEn: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    idUsuario: USER_ID,
    nombre: 'Operador Campo',
    correo: 'campo@farmbovi.test',
    ranchos: [{ idRancho: RANCH_ID, nombre: 'Rancho Resiliencia', rol: 'Admin' }],
    fotoPerfilUrl: null,
    configuracion: {
      unidadPeso: 'kg',
      diasAvisoAlertas: 7,
      sincronizacionAutomatica: true,
      formatoFecha: 'dd/MM/yyyy',
      ranchoPredeterminadoId: RANCH_ID
    }
  };
  setAuthSessionContext(sessionObj);
  AuthTokenStore.setAccessToken(token);
  AuthTokenStore.setRefreshToken(options?.refreshToken ?? null);
  window.sessionStorage.setItem('farmbovi_session_user', JSON.stringify(sessionObj));
  window.localStorage.setItem(PERSISTED_SESSION_META_KEY, JSON.stringify(sessionObj));
  window.localStorage.setItem('farmbovi_device_id', 'mobile-retry-test-01');
  notifyAuthenticatedSessionEstablished();
}

async function seedRanch(): Promise<void> {
  const now = new Date().toISOString();
  await db.ranches.put({
    id: RANCH_ID,
    remoteId: RANCH_ID,
    ranchId: RANCH_ID,
    nombre: 'Rancho Resiliencia',
    ubicacionGeneral: 'Chiapas',
    estado: 'Activo',
    createdAt: now,
    updatedAt: now,
    syncStatus: 'synced',
    serverVersion: 1,
    deletedAt: null
  });
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...extraHeaders
    }
  });
}

describe('Clasificación de errores, reintentos con backoff+jitter, renovación JWT y trazabilidad (Push/Pull)', () => {
  beforeEach(async () => {
    DatabaseManager.resetToDefaultDatabase();
    vi.restoreAllMocks();
    mockLocalStorageKeyApi();
    SyncScheduler.stop();
    SyncCrossTabLock.forceReleaseLocalLease();
    window.sessionStorage.clear();
    window.localStorage.clear();
    AuthTokenStore.clearAllTokens();
    registerTokenRefreshHandler(() => AuthService.tryRefreshSession());

    await Promise.all([
      db.ranches.clear(),
      db.lots.clear(),
      db.cattle.clear(),
      db.outbox.clear(),
      db.syncConflicts.clear(),
      db.syncCheckpoints.clear(),
      db.syncMetadata.clear(),
      db.media.clear()
    ]);

    SyncHttpClient.configureEndpoints({
      pushEndpoint: '/api/sync/operaciones',
      pullEndpoint: '/api/sync/cambios'
    });

    vi.spyOn(ConnectivityService, 'checkBackendAvailability').mockImplementation(async () => ({
      state: navigator.onLine ? 'online' : 'offline',
      isOnline: navigator.onLine,
      backendReachable: navigator.onLine,
      checkedEndpoint: 'http://localhost:5000/health',
      httpStatus: navigator.onLine ? 200 : null,
      checkedAt: new Date().toISOString()
    }));

    vi.spyOn(MediaSyncEngine, 'syncPendingMedia').mockResolvedValue({
      uploadedCount: 0,
      deletedCount: 0,
      pulledCount: 0,
      errorCount: 0
    });

    seedSession();
    await seedRanch();
    setOnline(true);
  });

  afterEach(() => {
    setAuthSessionContext(null);
    SyncScheduler.stop();
    SyncCrossTabLock.forceReleaseLocalLease();
    registerTokenRefreshHandler(() => AuthService.tryRefreshSession());
    vi.restoreAllMocks();
    setOnline(true);
  });

  it('1. Clasifica explícitamente red, timeout, 401, 403, 404, 409, 422, 429 y 5xx sin agruparlos en TRANSIENT_ERROR', () => {
    const netOffline = classifySyncError(
      new ApiError('Sin red', 0, null, null, undefined, 'NET_OFFLINE'),
      { phase: 'push', isOnline: false }
    );
    expect(netOffline.category).toBe('NETWORK_ERROR');
    expect(netOffline.consumesRetryBudget).toBe(false);
    expect(netOffline.requiresReconciliation).toBe(true);

    const timeout = classifySyncError(
      new ApiError('Timeout', 0, null, null, undefined, 'NET_TIMEOUT'),
      { phase: 'push', isOnline: true }
    );
    expect(timeout.category).toBe('TIMEOUT');
    expect(timeout.retryable).toBe(true);
    expect(timeout.requiresReconciliation).toBe(true);

    const http408 = classifySyncError(new ApiError('Request Timeout', 408), { phase: 'push' });
    expect(http408.category).toBe('TIMEOUT');

    const http401 = classifySyncError(new ApiError('Unauthorized', 401), { phase: 'push' });
    expect(http401.category).toBe('AUTH_EXPIRED');
    expect(http401.retryable).toBe(false);
    expect(http401.consumesRetryBudget).toBe(false);

    const http403 = classifySyncError(new ApiError('Forbidden', 403), { phase: 'push' });
    expect(http403.category).toBe('FORBIDDEN');
    expect(http403.retryable).toBe(false);
    expect(http403.consumesRetryBudget).toBe(false);
    expect(http403.requiresIntervention).toBe(true);

    const http404 = classifySyncError(new ApiError('Not Found', 404), { phase: 'push' });
    expect(http404.category).toBe('NOT_FOUND');
    expect(http404.retryable).toBe(false);
    expect(http404.requiresIntervention).toBe(true);

    const http409 = classifySyncError(
      new ApiError('Conflict', 409, { tipoConflicto: 'VERSION_MISMATCH' }),
      { phase: 'push' }
    );
    expect(http409.category).toBe('CONFLICT');
    expect(http409.retryable).toBe(false);

    const http422 = classifySyncError(
      new ApiError('Unprocessable', 422, { errors: { nombre: ['Requerido'] } }),
      { phase: 'push' }
    );
    expect(http422.category).toBe('VALIDATION_ERROR');
    expect(http422.retryable).toBe(false);
    expect(http422.erroresCampos).toEqual({ nombre: ['Requerido'] });

    const http429 = classifySyncError(new ApiError('Rate limit', 429, null, 30_000), {
      phase: 'push'
    });
    expect(http429.category).toBe('RATE_LIMITED');
    expect(http429.retryable).toBe(true);
    expect(http429.retryAfterMs).toBe(30_000);
    expect(http429.requiresReconciliation).toBe(false);

    const http500 = classifySyncError(new ApiError('Internal Server Error', 500), {
      phase: 'push'
    });
    expect(http500.category).toBe('SERVER_ERROR');
    expect(http500.retryable).toBe(true);
    expect(http500.requiresReconciliation).toBe(true);
  });

  it('2. Backoff exponencial con jitter proporcional acotado y respeto estricto de Retry-After', () => {
    const low0 = computeBackoffWithJitterMs({ attempt: 0, baseMs: 2000, random: () => 0 });
    const high0 = computeBackoffWithJitterMs({ attempt: 0, baseMs: 2000, random: () => 0.999 });
    expect(low0).toBe(1500); // 2000 * 0.75
    expect(high0).toBeGreaterThanOrEqual(2490);
    expect(high0).toBeLessThanOrEqual(2500);

    const mid1 = computeBackoffWithJitterMs({ attempt: 1, baseMs: 2000, random: () => 0.5 });
    const mid2 = computeBackoffWithJitterMs({ attempt: 2, baseMs: 2000, random: () => 0.5 });
    const mid3 = computeBackoffWithJitterMs({ attempt: 3, baseMs: 2000, random: () => 0.5 });
    expect(mid1).toBe(4000);
    expect(mid2).toBe(8000);
    expect(mid3).toBe(16000);

    // Con Retry-After de 45s: nunca inferior a 45s, con pequeño jitter positivo acotado
    const withRetryAfterLow = computeBackoffWithJitterMs({
      attempt: 0,
      retryAfterMs: 45_000,
      random: () => 0
    });
    const withRetryAfterHigh = computeBackoffWithJitterMs({
      attempt: 0,
      retryAfterMs: 45_000,
      random: () => 0.999
    });
    expect(withRetryAfterLow).toBe(45_000);
    expect(withRetryAfterHigh).toBeGreaterThanOrEqual(45_000);
    expect(withRetryAfterHigh).toBeLessThanOrEqual(46_000);
  });

  it('3. Expiración y renovación automática de JWT (single-flight): renueva con /auth/refresh y completa Push con mismo idOperacion; si falla, pausa sin perder ni quemar intentos', async () => {
    const key = await generateAccountDataKey();
    DatabaseManager.activateForUser(USER_ID, key);
    setOnline(false);
    const created = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero JWT Refresh',
      ubicacion: 'Norte',
      estado: 'Activo'
    });
    const op = (await db.outbox.where('idEntidad').equals(created.lot.id).first())!;

    // Sembrar JWT expirado + refreshToken válido
    const expiredJwt = makeJwt(-60);
    const freshJwt = makeJwt(3600);
    seedSession({ accessToken: expiredJwt, refreshToken: 'refresh-token-valid-1234567890' });

    let refreshCalls = 0;
    const authHeadersSeen: string[] = [];
    const sentOpIds: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);

      if (url.endsWith('/auth/refresh') && init?.method === 'POST') {
        refreshCalls++;
        return jsonResponse(200, {
          token: freshJwt,
          refreshToken: 'refresh-token-rotated-9876543210',
          expiraEn: new Date(Date.now() + 3600_000).toISOString(),
          idUsuario: USER_ID,
          nombre: 'Operador Campo',
          correo: 'campo@farmbovi.test',
          ranchos: [{ idRancho: RANCH_ID, nombre: 'Rancho Resiliencia', rol: 'Admin' }]
        });
      }

      if (url.endsWith('/sync/operaciones') && init?.method === 'POST') {
        authHeadersSeen.push(headers.get('Authorization') || '');
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        sentOpIds.push(String(body.idOperacion));
        return jsonResponse(201, {
          idOperacion: body.idOperacion,
          entidad: 'Lote',
          idRegistro: body.idRegistro,
          operacion: 'Crear',
          version: 1,
          versionResultante: 1,
          idCambio: crypto.randomUUID(),
          ocurrioEn: new Date().toISOString(),
          aplicadoEn: new Date().toISOString(),
          duplicadoIgnorado: false,
          datos: body.payload
        });
      }

      return jsonResponse(404, { mensaje: 'No simulada' });
    });

    setOnline(true);
    const pushWithRefresh = await PushSyncEngine.pushPendingOperations();

    expect(refreshCalls).toBe(1);
    expect(pushWithRefresh.confirmedCount).toBe(1);
    expect(sentOpIds).toEqual([op.idOperacion]);
    expect(authHeadersSeen[0]).toBe(`Bearer ${freshJwt}`);
    expect(AuthTokenStore.getAccessToken()).toBe(freshJwt);
    expect(AuthTokenStore.getRefreshToken()).toBe('refresh-token-rotated-9876543210');

    // Ahora probar fallo de renovación (401 en /auth/refresh): pausa limpiamente sin quemar intentos ni perder Outbox
    setOnline(false);
    const created2 = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero JWT Revocado',
      ubicacion: 'Sur',
      estado: 'Activo'
    });
    const op2 = (await db.outbox.where('idEntidad').equals(created2.lot.id).first())!;
    seedSession({ accessToken: makeJwt(3600), refreshToken: 'refresh-revoked-0000000000' });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/refresh')) {
        return jsonResponse(401, { errorCode: 'AUTH_REFRESH_TOKEN_INVALID', detail: 'Revocado' });
      }
      return jsonResponse(401, { errorCode: 'AUTH_TOKEN_EXPIRED', detail: 'Token expirado' });
    });

    setOnline(true);
    const failedAuthPush = await PushSyncEngine.pushPendingOperations();
    expect(failedAuthPush.status).toBe('session_changed');
    expect(DatabaseManager.isLocked()).toBe(true);
    DatabaseManager.activateForUser(USER_ID, key);
    await OutboxRepository.recoverInterruptedOperations(new Set());
    const op2After = await db.outbox.get(op2.idOperacion);
    expect(op2After?.estado).toBe('unknown_result');
    expect(op2After?.intentos).toBe(0);
    expect(op2After?.idUsuario).toBe(USER_ID);
    expect(await db.lots.get(created2.lot.id)).toBeDefined();
  });

  it('4. HTTP 403 en Push y Pull: conserva operaciones y datos locales, solicita intervención y NO consume reintentos de red', async () => {
    setOnline(false);
    const created = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero 403',
      ubicacion: 'Este',
      estado: 'Activo'
    });
    const op = (await db.outbox.where('idEntidad').equals(created.lot.id).first())!;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      jsonResponse(403, { mensaje: 'Membresía revocada en este rancho.' })
    );

    setOnline(true);
    const pushRes = await PushSyncEngine.pushPendingOperations();
    expect(pushRes.forbiddenCount).toBe(1);
    expect(pushRes.interventionRequiredCount).toBe(1);
    expect(pushRes.transientErrorCount).toBe(0);

    const opAfter403 = await db.outbox.get(op.idOperacion);
    expect(opAfter403?.estado).toBe('failed');
    expect(opAfter403?.intentos).toBe(0); // Jamás consumió intentos de red
    expect(opAfter403?.categoriaError).toBe('FORBIDDEN');
    expect(opAfter403?.ultimoCodigoHttp).toBe(403);
    expect(opAfter403?.requiereIntervencion).toBe(true);
    expect(await db.lots.get(created.lot.id)).toBeDefined(); // Datos locales intactos

    // Trazabilidad por idOperacion en metadata
    const meta = await SyncMetadataRepository.getByEntity('lots');
    expect(meta?.lastOperationId).toBe(op.idOperacion);
    expect(meta?.lastErrorCategory).toBe('FORBIDDEN');
    expect(meta?.lastErrorCode).toBe(403);

    // Pull con 403: NO reintenta y clasifica explícitamente como 'forbidden'
    fetchSpy.mockClear();
    const pullRes = await SyncPullEngine.pullEntity('lots', {
      ranchId: RANCH_ID,
      maxRetriesPerPage: 3,
      retryDelayMs: 0
    });
    expect(pullRes.status).toBe('forbidden');
    expect(pullRes.httpStatus).toBe(403);
    expect(pullRes.errorCategory).toBe('FORBIDDEN');
    expect(pullRes.retriesPerformed).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('conserva el payload íntegro y el UUID del pesaje histórico cuando la API rechaza su procedencia', async () => {
    const animalId = crypto.randomUUID();
    const weighingId = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.cattle.put({
      id: animalId, remoteId: animalId, ranchId: RANCH_ID, gender: 'Hembra', sexo: 'Hembra',
      arete: 'LEGADO-2026', areteSiniiga: 'LEGADO-2026', raza: 'Angus', fechaIngreso: '2026-01-01',
      procedencia: 'PROPIO', estado: 'Activo', createdAt: now, updatedAt: now, syncStatus: 'synced', serverVersion: 1
    });
    const payload = { idAnimal: animalId, peso: 388.75, fecha: now, notaHistorica: 'Dato pendiente de acreditar' };
    const operation = await OutboxRepository.enqueue({
      entidad: 'weighings', idEntidad: weighingId, tipoOperacion: 'CREATE',
      idRancho: RANCH_ID, idUsuario: USER_ID, payload
    });

    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      jsonResponse(400, { errors: { peso: ['Verifica la procedencia.'] } }));
    const result = await PushSyncEngine.pushPendingOperations();
    expect(result.validationErrorCount).toBe(1);
    const sent = transport.mock.calls.find(([url]) => String(url).endsWith('/api/sync/operaciones'));
    expect(sent).toBeDefined();
    expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({
      idOperacion: operation.idOperacion, idRegistro: weighingId, payload: { idAnimal: animalId, peso: 388.75 }
    });
    expect((await OutboxRepository.getByOperationId(operation.idOperacion))).toMatchObject({
      idOperacion: operation.idOperacion, idEntidad: weighingId, payload, estado: 'failed',
      categoriaError: 'VALIDATION_ERROR', ultimoCodigoHttp: 400, intentos: 0, requiereIntervencion: true
    });
  });

  it('5. HTTP 422 preserva detalle de validación por campo, HTTP 404 conserva operación para intervención y HTTP 409 entra a flujo de conflictos (todos con 0 reintentos de red)', async () => {
    setOnline(false);
    const lot422 = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Lote 422',
      ubicacion: null,
      estado: 'Activo'
    });
    const op422 = (await db.outbox.where('idEntidad').equals(lot422.lot.id).first())!;

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(422, {
        mensaje: 'Datos inválidos para el lote.',
        errors: {
          nombre: ['Ya existe un lote con este nombre.'],
          capacidad: ['Debe ser mayor a 0.']
        }
      })
    );

    setOnline(true);
    const push422 = await PushSyncEngine.pushPendingOperations();
    expect(push422.validationErrorCount).toBe(1);
    const op422After = await db.outbox.get(op422.idOperacion);
    expect(op422After?.estado).toBe('failed');
    expect(op422After?.intentos).toBe(0);
    expect(op422After?.categoriaError).toBe('VALIDATION_ERROR');
    expect(op422After?.ultimoCodigoHttp).toBe(422);
    expect(op422After?.requiereIntervencion).toBe(true);
    expect(op422After?.erroresValidacion).toEqual({
      nombre: ['Ya existe un lote con este nombre.'],
      capacidad: ['Debe ser mayor a 0.']
    });
    expect(op422After?.ultimoError).toContain('Ya existe un lote con este nombre.');
    expect(op422After?.ultimoError).toContain('Debe ser mayor a 0.');

    // HTTP 404 en Push
    setOnline(false);
    const lot404 = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Lote 404',
      ubicacion: null,
      estado: 'Activo'
    });
    const op404 = (await db.outbox.where('idEntidad').equals(lot404.lot.id).first())!;
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(404, { mensaje: 'Rancho destino no encontrado en el servidor.' })
    );
    setOnline(true);
    const push404 = await PushSyncEngine.pushPendingOperations();
    expect(push404.notFoundErrorCount).toBe(1);
    const op404After = await db.outbox.get(op404.idOperacion);
    expect(op404After?.estado).toBe('failed');
    expect(op404After?.intentos).toBe(0);
    expect(op404After?.categoriaError).toBe('NOT_FOUND');
    expect(op404After?.ultimoCodigoHttp).toBe(404);
    expect(op404After?.requiereIntervencion).toBe(true);

    // HTTP 409 en Push entra al flujo de conflictos
    setOnline(false);
    const lot409 = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Lote 409',
      ubicacion: null,
      estado: 'Activo'
    });
    const op409 = (await db.outbox.where('idEntidad').equals(lot409.lot.id).first())!;
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(409, {
        tipoConflicto: 'VERSION_MISMATCH',
        mensaje: 'Versión obsoleta',
        idOperacion: op409.idOperacion,
        entidad: 'Lote',
        idRegistro: lot409.lot.id,
        versionServidor: 4,
        estadoServidor: { nombre: 'Lote Servidor v4' }
      })
    );
    setOnline(true);
    const push409 = await PushSyncEngine.pushPendingOperations();
    expect(push409.conflictCount).toBe(1);
    const op409After = await db.outbox.get(op409.idOperacion);
    expect(op409After?.estado).toBe('conflict');
    expect(op409After?.categoriaError).toBe('CONFLICT');
    expect(op409After?.ultimoCodigoHttp).toBe(409);
    expect(op409After?.intentos).toBe(0);
    expect(await db.syncConflicts.where('idOperacion').equals(op409.idOperacion).count()).toBe(1);
  });

  it('6. HTTP 429 con Retry-After y HTTP 500 en Push y Pull: respeta Retry-After, reconcilia 500 y evita reintentos simultáneos', async () => {
    setOnline(false);
    const lot429 = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Lote 429',
      ubicacion: null,
      estado: 'Activo'
    });
    const op429 = (await db.outbox.where('idEntidad').equals(lot429.lot.id).first())!;

    const before429Ms = Date.now();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(429, { mensaje: 'Demasiadas peticiones.' }, { 'Retry-After': '45' })
    );

    setOnline(true);
    const push429 = await PushSyncEngine.pushPendingOperations();
    expect(push429.rateLimitedCount).toBe(1);
    const op429After = await db.outbox.get(op429.idOperacion);
    expect(op429After?.estado).toBe('retryable');
    expect(op429After?.categoriaError).toBe('RATE_LIMITED');
    expect(op429After?.ultimoCodigoHttp).toBe(429);
    expect(op429After?.intentos).toBe(1);
    expect(op429After?.proximoIntento).toBeTruthy();
    const scheduledDelayMs = Date.parse(op429After!.proximoIntento!) - before429Ms;
    expect(scheduledDelayMs).toBeGreaterThanOrEqual(44_500);

    // HTTP 500 en Push -> SERVER_ERROR -> unknown_result -> reconcilia por GET antes de reenviar
    setOnline(false);
    const lot500 = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Lote 500',
      ubicacion: null,
      estado: 'Activo'
    });
    const op500 = (await db.outbox.where('idEntidad').equals(lot500.lot.id).first())!;

    let postCallsFor500 = 0;
    let getStatusCallsFor500 = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/sync/operaciones') && init?.method === 'POST') {
        postCallsFor500++;
        return jsonResponse(500, { mensaje: 'Error interno transitorio' });
      }
      if (url.includes(`/sync/operaciones/${op500.idOperacion}`) && init?.method === 'GET') {
        getStatusCallsFor500++;
        return jsonResponse(200, {
          idOperacion: op500.idOperacion,
          estado: 'applied',
          aplicada: true,
          entidad: 'Lote',
          idRegistro: lot500.lot.id,
          operacion: 'Crear',
          version: 1,
          idCambio: crypto.randomUUID(),
          aplicadoEn: new Date().toISOString(),
          eliminado: false,
          datos: { nombre: 'Lote 500' },
          consultadoEn: new Date().toISOString()
        });
      }
      return jsonResponse(404, { mensaje: 'No simulada' });
    });

    setOnline(true);
    // Disparar 3 llamadas simultáneas sobre la misma operación: solo 1 POST HTTP debe salir
    const [r1, r2, r3] = await Promise.all([
      PushSyncEngine.pushPendingOperations(),
      PushSyncEngine.pushPendingOperations(),
      PushSyncEngine.pushPendingOperations()
    ]);
    expect(postCallsFor500).toBe(1);
    expect(r1.unknownResultCount).toBe(1);
    expect(r2.unknownResultCount).toBe(1);
    expect(r3.unknownResultCount).toBe(1);

    const op500After = await db.outbox.get(op500.idOperacion);
    expect(op500After?.estado).toBe('unknown_result');
    expect(op500After?.categoriaError).toBe('SERVER_ERROR');
    expect(op500After?.ultimoCodigoHttp).toBe(500);

    // Siguiente ciclo reconcilia vía GET -> aplicada -> confirmada sin segundo POST
    const reconciled = await PushSyncEngine.pushPendingOperations({
      ignoreReconciliationBackoff: true
    });
    expect(getStatusCallsFor500).toBe(1);
    expect(postCallsFor500).toBe(1);
    expect(reconciled.reconciledConfirmedCount).toBe(1);
    expect((await db.outbox.get(op500.idOperacion))?.estado).toBe('confirmed');

    // Pull con 500 + 429 reintenta automáticamente y completa sin avanzar cursor antes de éxito
    let pullAttempts = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      pullAttempts++;
      if (pullAttempts === 1) {
        return jsonResponse(500, { mensaje: 'Error interno temporal' });
      }
      if (pullAttempts === 2) {
        return jsonResponse(429, { mensaje: 'Rate limit' }, { 'Retry-After': '0' });
      }
      return jsonResponse(200, {
        entidad: 'lots',
        cambios: [],
        siguienteCursorOpaco: 'cursor_recovered_500_429',
        hayMasPaginas: false,
        fechaServidor: new Date().toISOString()
      });
    });

    const pullRecovered = await SyncPullEngine.pullEntity('lots', {
      ranchId: RANCH_ID,
      maxRetriesPerPage: 3,
      retryDelayMs: 0
    });
    expect(pullRecovered.status).toBe('completed');
    expect(pullRecovered.retriesPerformed).toBe(2);
    expect(await CheckpointRepository.getCursor('lots', RANCH_ID)).toBe('cursor_recovered_500_429');
  });

  it('7. Agotar reintentos nunca pierde la operación: sobrevive cierre/reapertura PWA y se reconcilia limpiamente con el mismo idOperacion', async () => {
    setOnline(false);
    const created = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero Reintentos Agotados',
      ubicacion: 'Sierra',
      estado: 'Activo'
    });
    const op = (await db.outbox.where('idEntidad').equals(created.lot.id).first())!;

    // Simular que la operación alcanzó MAX_PUSH_RETRY_ATTEMPTS - 1 y falla una vez más con 429
    await db.outbox.update(op.idOperacion, {
      estado: 'retryable',
      intentos: MAX_PUSH_RETRY_ATTEMPTS - 1,
      ultimoEnvioEn: new Date().toISOString(),
      proximoIntento: null
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(429, { mensaje: 'Cuota temporalmente agotada' }, { 'Retry-After': '60' })
    );

    setOnline(true);
    await PushSyncEngine.pushPendingOperations();

    const exhaustedOp = await db.outbox.get(op.idOperacion);
    expect(exhaustedOp).toBeDefined(); // Jamás eliminada
    expect(exhaustedOp?.estado).toBe('failed');
    expect(exhaustedOp?.reintentosAgotados).toBe(true);
    expect(exhaustedOp?.requiereIntervencion).toBe(true);
    expect(exhaustedOp?.idOperacion).toBe(op.idOperacion);
    expect(await db.lots.get(created.lot.id)).toBeDefined();

    // Simular cierre y reapertura de la PWA
    db.close();
    await db.open();

    // Reconciliar operaciones agotadas: consulta GET -> not_found -> reenvía con mismo idOperacion -> confirma
    const statusCheckedIds: string[] = [];
    const postResentIds: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/sync/operaciones/${op.idOperacion}`) && init?.method === 'GET') {
        statusCheckedIds.push(op.idOperacion);
        return jsonResponse(404, {
          idOperacion: op.idOperacion,
          estado: 'not_found',
          aplicada: false,
          consultadoEn: new Date().toISOString()
        });
      }
      if (url.endsWith('/sync/operaciones') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        postResentIds.push(String(body.idOperacion));
        return jsonResponse(201, {
          idOperacion: body.idOperacion,
          entidad: 'Lote',
          idRegistro: body.idRegistro,
          operacion: 'Crear',
          version: 1,
          versionResultante: 1,
          idCambio: crypto.randomUUID(),
          ocurrioEn: new Date().toISOString(),
          aplicadoEn: new Date().toISOString(),
          duplicadoIgnorado: false,
          datos: body.payload
        });
      }
      return jsonResponse(200, {
        entidad: 'lots',
        cambios: [],
        siguienteCursorOpaco: null,
        hayMasPaginas: false,
        fechaServidor: new Date().toISOString()
      });
    });

    const recoveredCycle = await SyncScheduler.reconcileExhaustedOperations();
    expect(recoveredCycle?.push.reconciledNotFoundCount).toBe(1);
    expect(recoveredCycle?.push.confirmedCount).toBe(1);
    expect(statusCheckedIds).toEqual([op.idOperacion]);
    expect(postResentIds).toEqual([op.idOperacion]);

    const finalOp = await db.outbox.get(op.idOperacion);
    expect(finalOp?.estado).toBe('confirmed');
    expect(finalOp?.reintentosAgotados).toBe(false);
    expect(finalOp?.requiereIntervencion).toBe(false);
    expect((await db.lots.get(created.lot.id))?.syncStatus).toBe('synced');
  });

  it('8. Separa estado de conectividad (connectivityState) de estado de sincronización (syncState)', async () => {
    // 1. Offline con cambios pendientes: conectividad='offline', sincronización='pending'
    setOnline(false);
    const created = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Lote Estado Separado',
      ubicacion: null,
      estado: 'Activo'
    });
    const op = (await db.outbox.where('idEntidad').equals(created.lot.id).first())!;

    const offlineSnap = await SyncScheduler.refreshState(false);
    expect(offlineSnap.connectivityState).toBe('offline');
    expect(offlineSnap.syncState).toBe('pending');
    expect(offlineSnap.state).toBe('offline');

    // 2. Navegador con red local pero servidor inaccesible: connectivityState='backend_unreachable', syncState='pending'
    setOnline(true);
    const unreachableSnap = await SyncScheduler.refreshState(false);
    expect(unreachableSnap.connectivityState).toBe('backend_unreachable');
    expect(unreachableSnap.syncState).toBe('pending');

    // 3. En línea con error 403 que requiere intervención: connectivityState='online', syncState='intervention_required'
    await OutboxRepository.markInterventionRequired({
      idOperacion: op.idOperacion,
      categoriaError: 'FORBIDDEN',
      codigoHttp: 403,
      mensaje: 'Sin permisos sobre el rancho.'
    });
    const interventionSnap = await SyncScheduler.refreshState(true);
    expect(interventionSnap.connectivityState).toBe('online');
    expect(interventionSnap.syncState).toBe('intervention_required');
    expect(interventionSnap.counts.interventionRequiredCount).toBe(1);
  });
});
