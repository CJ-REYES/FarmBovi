import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERSISTED_SESSION_META_KEY } from '../../lib/api';
import { db } from '../../lib/database/db';
import { migrateLegacyOutboxStateV7 } from '../../lib/database/migrations';
import { CheckpointRepository } from '../../lib/database/repositories/checkpoint.repository';
import { OutboxRepository } from '../../lib/database/repositories/outbox.repository';
import type { LocalLot, LocalOutboxQueue } from '../../lib/database/schema';
import { ConnectivityService } from '../connectivity.service';
import { LotService } from '../lot.service';
import { MediaSyncEngine } from './media-sync.engine';
import { PushSyncEngine } from './push-sync.engine';
import { SyncHttpClient } from './sync-http.client';
import { SyncCrossTabLock } from './sync-lock';
import { PULL_ENTITY_ORDER, SyncPullEngine } from './sync-pull.engine';
import { SyncScheduler } from './sync-scheduler';

const RANCH_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

interface SimulatedServerRecord {
  id: string;
  entidad: string;
  idRancho: string;
  version: number;
  eliminadoEn: string | null;
  datos: Record<string, unknown>;
}

interface SimulatedServerReceipt {
  idOperacion: string;
  entidad: string;
  idRegistro: string;
  operacion: 'Crear' | 'Actualizar' | 'Eliminar';
  version: number;
  idCambio: string;
  idRancho: string;
  idDispositivo: string;
  aplicadoEn: string;
  eliminado: boolean;
  datos: Record<string, unknown> | null;
}

interface SimulatedChangeEntry {
  seq: number;
  idCambio: string;
  idOperacion: string;
  idRancho: string;
  entidad: string;
  idRegistro: string;
  operacion: 'Crear' | 'Actualizar' | 'Eliminar';
  version: number;
  datos: Record<string, unknown> | null;
  ocurrioEn: string;
}

/**
 * Simulador completo del contrato de reconciliación Backend:
 * - POST /api/sync/operaciones (idempotencia + 409 VERSION_MISMATCH + opción de perder respuesta tras persistir)
 * - GET /api/sync/operaciones/{idOperacion} (200 applied | 404 not_found estructurado | 503/proxy para pruebas)
 * - GET /api/sync/cambios (incluye `idOperacion` en `CambioPullResponse` para correlación sin conflictos falsos)
 */
class ReconciliationBackendSimulator {
  readonly records = new Map<string, SimulatedServerRecord>();
  readonly receipts = new Map<string, SimulatedServerReceipt>();
  readonly changes: SimulatedChangeEntry[] = [];
  readonly postCalls: Array<Record<string, unknown>> = [];
  readonly statusCalls: string[] = [];

  private seq = 0;

  /** Si es > 0, guarda la operación en el servidor PERO simula pérdida de respuesta HTTP (TypeError: Failed to fetch). */
  dropResponseAfterCommitCount = 0;

  /** Si es > 0, rechaza la solicitud POST antes de tocar la BD (simula red caída antes de llegar al servidor). */
  dropRequestBeforeCommitCount = 0;

  /** Si es > 0, GET /api/sync/operaciones/{id} responde 503 (estado indeterminado). */
  failStatusWith503Count = 0;

  /** Si es true, GET /api/sync/operaciones/{id} devuelve un 404 HTML/genérico de proxy sin cuerpo estructurado. */
  returnGenericProxy404OnStatus = false;

  private encodeCursor(seq: number): string {
    return btoa(`2026-11-28T00:00:00.000Z|${seq}`)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  private decodeCursor(cursor: string): number {
    const padded = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (padded.length % 4)) % 4;
    const decoded = atob(`${padded}${'='.repeat(pad)}`);
    const [, seqStr] = decoded.split('|');
    return Number(seqStr || '0');
  }

  private json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  /** Permite simular un cambio realizado desde otro dispositivo (ej. Web) directamente en el servidor. */
  commitRemoteOperation(params: {
    idOperacion?: string;
    idDispositivo?: string;
    entidad: string;
    idRegistro: string;
    operacion: 'Crear' | 'Actualizar' | 'Eliminar';
    versionBase?: number | null;
    payload: Record<string, unknown>;
  }): { status: number; body: Record<string, unknown> } {
    const idOperacion = params.idOperacion ?? crypto.randomUUID();
    const idDispositivo = params.idDispositivo ?? 'web-desktop-01';
    const existingReceipt = this.receipts.get(idOperacion);
    if (existingReceipt) {
      return {
        status: 200,
        body: {
          ...existingReceipt,
          versionResultante: existingReceipt.version,
          ocurrioEn: existingReceipt.aplicadoEn,
          estadoServidor: existingReceipt.datos,
          duplicadoIgnorado: true
        }
      };
    }

    const key = `${params.entidad}:${params.idRegistro}`;
    const existing = this.records.get(key);
    const now = new Date(Date.now() + (this.seq + 1) * 1000).toISOString();

    if (params.operacion === 'Crear') {
      const record: SimulatedServerRecord = {
        id: params.idRegistro,
        entidad: params.entidad,
        idRancho: RANCH_ID,
        version: 1,
        eliminadoEn: null,
        datos: { ...params.payload, idRancho: RANCH_ID }
      };
      this.records.set(key, record);
      const idCambio = crypto.randomUUID();
      this.seq++;
      this.changes.push({
        seq: this.seq,
        idCambio,
        idOperacion,
        idRancho: RANCH_ID,
        entidad: params.entidad,
        idRegistro: params.idRegistro,
        operacion: 'Crear',
        version: 1,
        datos: { ...record.datos },
        ocurrioEn: now
      });
      const receipt: SimulatedServerReceipt = {
        idOperacion,
        entidad: params.entidad,
        idRegistro: params.idRegistro,
        operacion: 'Crear',
        version: 1,
        idCambio,
        idRancho: RANCH_ID,
        idDispositivo,
        aplicadoEn: now,
        eliminado: false,
        datos: { ...record.datos }
      };
      this.receipts.set(idOperacion, receipt);
      return {
        status: 201,
        body: {
          ...receipt,
          versionResultante: 1,
          ocurrioEn: now,
          estadoServidor: receipt.datos,
          duplicadoIgnorado: false
        }
      };
    }

    if (!existing) {
      return { status: 404, body: { mensaje: 'Registro no encontrado' } };
    }

    if (params.versionBase !== existing.version) {
      return {
        status: 409,
        body: {
          tipoConflicto: 'VERSION_MISMATCH',
          mensaje: `Conflicto de versión: enviado v${params.versionBase}, servidor v${existing.version}.`,
          idOperacion,
          entidad: params.entidad,
          idRegistro: params.idRegistro,
          versionEnviada: params.versionBase,
          versionServidor: existing.version,
          camposModificados: Object.keys(params.payload).map((campo) => ({
            campo,
            valorServidor: existing.datos[campo] ?? null,
            valorCliente: params.payload[campo] ?? null
          })),
          estadoServidor: { ...existing.datos }
        }
      };
    }

    const nextVersion = existing.version + 1;
    if (params.operacion === 'Actualizar') {
      existing.datos = { ...existing.datos, ...params.payload };
    } else {
      existing.eliminadoEn = now;
    }
    existing.version = nextVersion;

    const idCambio = crypto.randomUUID();
    this.seq++;
    this.changes.push({
      seq: this.seq,
      idCambio,
      idOperacion,
      idRancho: RANCH_ID,
      entidad: params.entidad,
      idRegistro: params.idRegistro,
      operacion: params.operacion,
      version: nextVersion,
      datos: params.operacion === 'Eliminar' ? null : { ...existing.datos },
      ocurrioEn: now
    });

    const receipt: SimulatedServerReceipt = {
      idOperacion,
      entidad: params.entidad,
      idRegistro: params.idRegistro,
      operacion: params.operacion,
      version: nextVersion,
      idCambio,
      idRancho: RANCH_ID,
      idDispositivo,
      aplicadoEn: now,
      eliminado: params.operacion === 'Eliminar',
      datos: params.operacion === 'Eliminar' ? null : { ...existing.datos }
    };
    this.receipts.set(idOperacion, receipt);
    return {
      status: 200,
      body: {
        ...receipt,
        versionResultante: nextVersion,
        ocurrioEn: now,
        estadoServidor: receipt.datos,
        duplicadoIgnorado: false
      }
    };
  }

  handleFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl, 'http://localhost:5173');
    const method = (init?.method || 'GET').toUpperCase();

    if (url.pathname.endsWith('/health') && (method === 'GET' || method === 'HEAD')) {
      return this.json(200, { status: 'Healthy' });
    }

    if (url.pathname.endsWith('/media/archivos') && method === 'GET') {
      return this.json(200, []);
    }

    if (url.pathname.endsWith('/sync/operaciones') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      this.postCalls.push(body);

      if (this.dropRequestBeforeCommitCount > 0) {
        this.dropRequestBeforeCommitCount--;
        throw new TypeError('Failed to fetch');
      }

      const result = this.commitRemoteOperation({
        idOperacion: String(body.idOperacion),
        idDispositivo: String(body.idDispositivo || 'mobile-dev-01'),
        entidad: String(body.entidad),
        idRegistro: String(body.idRegistro),
        operacion: String(body.operacion) as 'Crear' | 'Actualizar' | 'Eliminar',
        versionBase:
          body.versionBase !== null && body.versionBase !== undefined
            ? Number(body.versionBase)
            : null,
        payload: (body.payload ?? body.datos ?? {}) as Record<string, unknown>
      });

      if (this.dropResponseAfterCommitCount > 0) {
        this.dropResponseAfterCommitCount--;
        throw new TypeError('Failed to fetch');
      }

      return this.json(result.status, result.body);
    }

    const opStatusMatch = url.pathname.match(/\/sync\/operaciones\/([^/]+)$/);
    if (opStatusMatch && method === 'GET') {
      const idOperacion = decodeURIComponent(opStatusMatch[1]);
      this.statusCalls.push(idOperacion);

      if (this.failStatusWith503Count > 0) {
        this.failStatusWith503Count--;
        return this.json(503, { mensaje: 'Servicio temporalmente no disponible' });
      }

      if (this.returnGenericProxy404OnStatus) {
        return new Response('<html>404 Not Found</html>', {
          status: 404,
          headers: { 'Content-Type': 'text/html' }
        });
      }

      const receipt = this.receipts.get(idOperacion);
      if (!receipt) {
        return this.json(404, {
          idOperacion,
          estado: 'not_found',
          aplicada: false,
          consultadoEn: new Date().toISOString()
        });
      }

      return this.json(200, {
        idOperacion: receipt.idOperacion,
        estado: 'applied',
        aplicada: true,
        entidad: receipt.entidad,
        idRegistro: receipt.idRegistro,
        operacion: receipt.operacion,
        version: receipt.version,
        idCambio: receipt.idCambio,
        idRancho: receipt.idRancho,
        idDispositivo: receipt.idDispositivo,
        aplicadoEn: receipt.aplicadoEn,
        eliminado: receipt.eliminado,
        datos: receipt.datos,
        consultadoEn: new Date().toISOString()
      });
    }

    if (url.pathname.endsWith('/sync/cambios') && method === 'GET') {
      const entidad = url.searchParams.get('entidad') || '';
      const ranchId = url.searchParams.get('ranchId') || url.searchParams.get('idRancho') || '';
      const cursor = url.searchParams.get('cursorOpaco') || url.searchParams.get('cursor') || '';
      const limite = Number(url.searchParams.get('limite') || '100');

      const entityMap: Record<string, string[]> = {
        lots: ['Lote'],
        cattle: ['Animal']
      };
      const serverEntities = entityMap[entidad] ?? [];
      const afterSeq = cursor ? this.decodeCursor(cursor) : 0;

      const matching = this.changes.filter(
        (c) => c.idRancho === ranchId && serverEntities.includes(c.entidad) && c.seq > afterSeq
      );
      const page = matching.slice(0, limite);
      const last = page[page.length - 1] ?? null;

      return this.json(200, {
        entidad,
        cambios: page.map((item) => ({
          remoteId: item.idRegistro,
          clientUuid: item.idRegistro,
          operacion: item.operacion === 'Eliminar' ? 'DELETE' : 'UPSERT',
          versionServidor: item.version,
          datos:
            item.datos && entidad === 'lots'
              ? {
                  ranchId: item.idRancho,
                  nombre: item.datos.nombre,
                  ubicacion: item.datos.ubicacion ?? null
                }
              : item.datos,
          eliminado: item.operacion === 'Eliminar',
          actualizadoEnServidor: item.ocurrioEn,
          idOperacion: item.idOperacion
        })),
        siguienteCursorOpaco: last ? this.encodeCursor(last.seq) : cursor || null,
        hayMasPaginas: matching.length > limite,
        fechaServidor: new Date().toISOString()
      });
    }

    return this.json(404, { mensaje: `Ruta no simulada: ${method} ${url.pathname}` });
  };
}

function setOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online
  });
}

function seedAuthSession(): void {
  const sessionObj = {
    token: 'jwt-reconciliation-test',
    authMode: 'bearer',
    expiraEn: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    idUsuario: USER_ID,
    nombre: 'Operador Móvil',
    correo: 'movil@farmbovi.test',
    ranchos: [{ idRancho: RANCH_ID, nombre: 'Rancho Reconciliación', rol: 'Admin' }],
    fotoPerfilUrl: null,
    configuracion: {
      unidadPeso: 'kg',
      diasAvisoAlertas: 7,
      sincronizacionAutomatica: true,
      formatoFecha: 'dd/MM/yyyy',
      ranchoPredeterminadoId: RANCH_ID
    }
  };
  window.sessionStorage.setItem('farmbovi_access_token', sessionObj.token);
  window.sessionStorage.setItem('farmbovi_session_user', JSON.stringify(sessionObj));
  window.localStorage.setItem(PERSISTED_SESSION_META_KEY, JSON.stringify(sessionObj));
  window.localStorage.setItem('farmbovi_device_id', 'mobile-reconcile-01');
}

async function seedRanch(): Promise<void> {
  const now = new Date().toISOString();
  await db.ranches.put({
    id: RANCH_ID,
    remoteId: RANCH_ID,
    ranchId: RANCH_ID,
    nombre: 'Rancho Reconciliación',
    ubicacionGeneral: 'Veracruz',
    estado: 'Activo',
    createdAt: now,
    updatedAt: now,
    syncStatus: 'synced',
    serverVersion: 1,
    deletedAt: null
  });
}

describe('Reconciliación transaccional de operaciones de sincronización (Escenarios A–I + Migración v7)', () => {
  let server: ReconciliationBackendSimulator;

  beforeEach(async () => {
    vi.restoreAllMocks();
    SyncScheduler.stop();
    SyncCrossTabLock.forceReleaseLocalLease();
    window.sessionStorage.clear();
    window.localStorage.clear();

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

    server = new ReconciliationBackendSimulator();
    seedAuthSession();
    await seedRanch();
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
    vi.spyOn(globalThis, 'fetch').mockImplementation(server.handleFetch);
    setOnline(true);
  });

  afterEach(() => {
    SyncScheduler.stop();
    SyncCrossTabLock.forceReleaseLocalLease();
    vi.restoreAllMocks();
    setOnline(true);
  });

  it('Escenario A: Servidor guarda operación y se pierde la respuesta HTTP -> unknown_result -> reconcilia vía GET (UNKNOWN / APPLIED / NOT_FOUND)', async () => {
    // 1. Crear lote offline y luego intentar Push con respuesta HTTP perdida tras commit en servidor
    setOnline(false);
    const created = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero Respuesta Perdida',
      ubicacion: 'Norte',
      estado: 'Activo'
    });
    const op = (await db.outbox.where('idEntidad').equals(created.lot.id).first())!;
    expect(op.estado).toBe('pending');
    const originalOpId = op.idOperacion;

    setOnline(true);
    server.dropResponseAfterCommitCount = 1;
    const push1 = await PushSyncEngine.pushPendingOperations();

    // El servidor SÍ persistió la operación, pero el móvil no recibió respuesta -> pasa a unknown_result
    expect(server.receipts.has(originalOpId)).toBe(true);
    expect(server.postCalls).toHaveLength(1);
    expect(push1.confirmedCount).toBe(0);
    expect(push1.unknownResultCount).toBe(1);

    const opAfterDrop = await db.outbox.get(originalOpId);
    expect(opAfterDrop?.estado).toBe('unknown_result');
    expect(opAfterDrop?.idOperacion).toBe(originalOpId);
    expect((await db.lots.get(created.lot.id))?.syncStatus).toBe('pending');

    // 2. Si el servidor responde 503 al consultar estado (estado indeterminado), se mantiene en unknown_result
    server.failStatusWith503Count = 1;
    const reconcileUnknown = await PushSyncEngine.pushPendingOperations({
      ignoreReconciliationBackoff: true
    });
    expect(reconcileUnknown.unknownResultCount).toBe(1);
    expect(reconcileUnknown.reconciledConfirmedCount).toBe(0);
    expect((await db.outbox.get(originalOpId))?.estado).toBe('unknown_result');
    expect((await db.outbox.get(originalOpId))?.intentosReconciliacion).toBe(1);
    expect(server.postCalls).toHaveLength(1); // No reenvió POST a ciegas

    // 3. Si el servidor devuelve 404 HTML genérico de proxy, NO asume not_found -> sigue unknown_result
    server.returnGenericProxy404OnStatus = true;
    const reconcileProxy404 = await PushSyncEngine.pushPendingOperations({
      ignoreReconciliationBackoff: true
    });
    expect(reconcileProxy404.unknownResultCount).toBe(1);
    expect((await db.outbox.get(originalOpId))?.estado).toBe('unknown_result');
    server.returnGenericProxy404OnStatus = false;

    // 4. Al responder 200 applied el GET /api/sync/operaciones/{idOperacion}, confirma atómicamente sin reenviar POST
    const reconcileApplied = await PushSyncEngine.pushPendingOperations({
      ignoreReconciliationBackoff: true
    });
    expect(reconcileApplied.reconciledConfirmedCount).toBe(1);
    expect(reconcileApplied.confirmedCount).toBe(1);
    expect(server.postCalls).toHaveLength(1); // Cero POST duplicados

    const confirmedOp = await db.outbox.get(originalOpId);
    expect(confirmedOp?.estado).toBe('confirmed');
    const syncedLot = await db.lots.get(created.lot.id);
    expect(syncedLot?.syncStatus).toBe('synced');
    expect(syncedLot?.serverVersion).toBe(1);
    expect(syncedLot?.remoteId).toBe(created.lot.id);
    expect(await db.lots.count()).toBe(1);

    // 5. Contraparte NOT_FOUND: la petición nunca llegó al servidor -> GET 404 estructurado -> retryable -> reenvío seguro con mismo UUID
    setOnline(false);
    const created2 = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero No Llegó',
      ubicacion: 'Sur',
      estado: 'Activo'
    });
    const op2 = (await db.outbox.where('idEntidad').equals(created2.lot.id).first())!;
    setOnline(true);
    server.dropRequestBeforeCommitCount = 1;

    const push2 = await PushSyncEngine.pushPendingOperations();
    expect(push2.unknownResultCount).toBe(1);
    expect(server.receipts.has(op2.idOperacion)).toBe(false);
    expect((await db.outbox.get(op2.idOperacion))?.estado).toBe('unknown_result');

    const reconcileNotFoundAndRetry = await PushSyncEngine.pushPendingOperations({
      ignoreReconciliationBackoff: true
    });
    expect(reconcileNotFoundAndRetry.reconciledNotFoundCount).toBe(1);
    expect(reconcileNotFoundAndRetry.confirmedCount).toBe(1);
    expect((await db.outbox.get(op2.idOperacion))?.estado).toBe('confirmed');
    expect(server.receipts.has(op2.idOperacion)).toBe(true);
    expect((await db.lots.get(created2.lot.id))?.syncStatus).toBe('synced');
  });

  it('Escenario B: Dispositivo cierra la aplicación después del envío -> recupera processing a unknown_result y reconcilia tras reabrir', async () => {
    setOnline(false);
    const created = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero Cierre App',
      ubicacion: 'Centro',
      estado: 'Activo'
    });
    const op = (await db.outbox.where('idEntidad').equals(created.lot.id).first())!;

    // El servidor sí procesó la operación mientras el móvil cerraba la app justo después del envío
    server.commitRemoteOperation({
      idOperacion: op.idOperacion,
      entidad: 'Lote',
      idRegistro: created.lot.id,
      operacion: 'Crear',
      payload: op.payload as Record<string, unknown>
    });

    // Dejar la operación atascada en `processing` CON `ultimoEnvioEn` (fue enviada a la red antes del cierre)
    await db.outbox.update(op.idOperacion, {
      estado: 'processing',
      ultimoEnvioEn: new Date().toISOString()
    });

    // Simular cierre y reapertura de la PWA
    db.close();
    await db.open();

    // Al arrancar offline, debe recuperar `processing` con `ultimoEnvioEn` hacia `unknown_result` (no `pending`)
    setOnline(false);
    await SyncScheduler.handleAppStartup();
    expect((await db.outbox.get(op.idOperacion))?.estado).toBe('unknown_result');

    // Al volver a estar en línea, reconcilia vía GET y confirma sin reenviar POST ni duplicar registros
    setOnline(true);
    const cycle = await SyncScheduler.triggerSync('online_recovered');
    expect(cycle?.push.reconciledConfirmedCount).toBe(1);
    expect(server.postCalls).toHaveLength(0);
    expect(server.statusCalls).toContain(op.idOperacion);
    expect((await db.outbox.get(op.idOperacion))?.estado).toBe('confirmed');
    expect((await db.lots.get(created.lot.id))?.syncStatus).toBe('synced');
    expect(await db.lots.count()).toBe(1);
  });

  it('Escenario C: Dispositivo recupera Internet después de varias horas -> reconcilia unknown_result inmediatamente sin esperar backoff', async () => {
    setOnline(false);
    const created = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero Tras Horas',
      ubicacion: 'Oriente',
      estado: 'Activo'
    });
    const op = (await db.outbox.where('idEntidad').equals(created.lot.id).first())!;

    // El servidor aceptó la operación hace 6 horas
    server.commitRemoteOperation({
      idOperacion: op.idOperacion,
      entidad: 'Lote',
      idRegistro: created.lot.id,
      operacion: 'Crear',
      payload: op.payload as Record<string, unknown>
    });

    const sixHoursAgo = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
    const futureBackoff = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    await db.outbox.update(op.idOperacion, {
      estado: 'unknown_result',
      ultimoEnvioEn: sixHoursAgo,
      ultimaReconciliacionEn: sixHoursAgo,
      intentosReconciliacion: 3,
      proximoIntento: futureBackoff,
      ultimoError: 'Sin respuesta hace 6 horas'
    });

    // Recuperación de conectividad -> `online_recovered` ignora backoff de reconciliación y converge
    setOnline(true);
    const cycle = await SyncScheduler.triggerSync('online_recovered');
    expect(cycle?.allTasksCompleted).toBe(true);
    expect(cycle?.push.reconciledConfirmedCount).toBe(1);
    expect((await db.outbox.get(op.idOperacion))?.estado).toBe('confirmed');
    expect((await db.lots.get(created.lot.id))?.syncStatus).toBe('synced');

    const snapshot = SyncScheduler.getSnapshot();
    expect(snapshot.state).toBe('synced');
    expect(snapshot.counts.unknownResultOperationsCount).toBe(0);
    expect(snapshot.counts.pendingOperationsCount).toBe(0);
  });

  it('Escenario D: Web sincroniza mientras el móvil conserva operaciones locales -> Pull correlaciona idOperacion sin conflictos falsos y nunca sobrescribe ediciones locales pendientes', async () => {
    // 1. Móvil crea Lote 1 offline y pierde la respuesta HTTP tras el commit en servidor
    setOnline(false);
    const lot1 = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero Móvil v1',
      ubicacion: 'Zona A',
      estado: 'Activo'
    });
    const op1 = (await db.outbox.where('idEntidad').equals(lot1.lot.id).first())!;

    setOnline(true);
    server.dropResponseAfterCommitCount = 1;
    await PushSyncEngine.pushPendingOperations();
    expect((await db.outbox.get(op1.idOperacion))?.estado).toBe('unknown_result');

    // 2. Móvil además hace una edición local adicional offline sobre el mismo lote (op2 `pending`)
    //    y crea un Lote 2 completamente local que la Web aún no conoce.
    setOnline(false);
    await LotService.update(lot1.lot.id, {
      idRancho: RANCH_ID,
      nombre: 'Potrero Móvil Editado Offline',
      ubicacion: 'Zona A+',
      estado: 'Activo'
    });
    const lot1OpsBeforePull = await OutboxRepository.getByEntity('lots', lot1.lot.id);
    expect(lot1OpsBeforePull).toHaveLength(2);
    const op2 = lot1OpsBeforePull[1];
    expect(op2.estado).toBe('pending');

    // 3. Mientras tanto, Web crea un Lote 3 directamente en el servidor
    const webLotId = crypto.randomUUID();
    server.commitRemoteOperation({
      idDispositivo: 'web-browser-01',
      entidad: 'Lote',
      idRegistro: webLotId,
      operacion: 'Crear',
      payload: {
        idLote: webLotId,
        idRancho: RANCH_ID,
        nombre: 'Potrero Creado En Web',
        ubicacion: 'Oficina'
      }
    });

    // 4. Móvil ejecuta Pull directo (simulando Pull previo o concurrente a Push)
    setOnline(true);
    const pullResult = await SyncPullEngine.pullEntity('lots', {
      ranchId: RANCH_ID,
      maxRetriesPerPage: 0,
      retryDelayMs: 0
    });

    expect(pullResult.status).toBe('completed');
    // Cero conflictos falsos porque el cambio remoto de lot1 trae idOperacion === op1.idOperacion
    expect(pullResult.conflictCount).toBe(0);
    expect(await db.syncConflicts.count()).toBe(0);

    // op1 quedó confirmada por correlación de idOperacion en Pull
    expect((await db.outbox.get(op1.idOperacion))?.estado).toBe('confirmed');
    // op2 siguió pendiente, con versionBase encadenada a v1 y las ediciones locales INTACTAS
    const op2AfterPull = await db.outbox.get(op2.idOperacion);
    expect(op2AfterPull?.estado).toBe('pending');
    expect(op2AfterPull?.versionBase).toBe(1);

    const localLot1 = await db.lots.get(lot1.lot.id);
    expect(localLot1?.nombre).toBe('Potrero Móvil Editado Offline');
    expect(localLot1?.syncStatus).toBe('pending');
    expect(localLot1?.serverVersion).toBe(1);

    // El lote creado en Web sí se aplicó localmente
    const localWebLot = await db.lots.get(webLotId);
    expect(localWebLot?.nombre).toBe('Potrero Creado En Web');
    expect(localWebLot?.syncStatus).toBe('synced');

    // Al ejecutar Push después, op2 se sube limpiamente sobre v1 -> v2
    const pushAfter = await PushSyncEngine.pushPendingOperations();
    expect(pushAfter.confirmedCount).toBe(1);
    expect((await db.lots.get(lot1.lot.id))?.serverVersion).toBe(2);
    expect((await db.lots.get(lot1.lot.id))?.syncStatus).toBe('synced');
  });

  it('Escenario E: Se reenvía una operación ya procesada -> servidor devuelve ALREADY_PROCESSED (duplicadoIgnorado) y no duplica registros', async () => {
    setOnline(false);
    const created = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero Idempotente',
      ubicacion: 'Oeste',
      estado: 'Activo'
    });
    const op = (await db.outbox.where('idEntidad').equals(created.lot.id).first())!;

    // El servidor ya procesó este idOperacion previamente
    server.commitRemoteOperation({
      idOperacion: op.idOperacion,
      entidad: 'Lote',
      idRegistro: created.lot.id,
      operacion: 'Crear',
      payload: op.payload as Record<string, unknown>
    });

    setOnline(true);
    const push = await PushSyncEngine.pushPendingOperations();
    expect(push.confirmedCount).toBe(1);
    expect(push.alreadyProcessedCount).toBe(1);
    expect((await db.outbox.get(op.idOperacion))?.estado).toBe('confirmed');
    expect((await db.lots.get(created.lot.id))?.syncStatus).toBe('synced');
    expect(await db.lots.count()).toBe(1);
  });

  it('Escenario F: Se reciben respuestas duplicadas (doble confirmación + Pull repetido) -> idempotente sin duplicados ni errores', async () => {
    setOnline(false);
    const created = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero Doble Confirmación',
      ubicacion: 'Noreste',
      estado: 'Activo'
    });
    const op = (await db.outbox.where('idEntidad').equals(created.lot.id).first())!;

    setOnline(true);
    const push = await PushSyncEngine.pushPendingOperations();
    expect(push.confirmedCount).toBe(1);

    // Simular recepción duplicada de la misma confirmación
    await expect(
      OutboxRepository.markConfirmed({
        idOperacion: op.idOperacion,
        remoteId: created.lot.id,
        versionServidor: 1
      })
    ).resolves.toBeUndefined();

    // Además Pull entrega el cambio correspondiente a la misma operación ya confirmada
    const pull = await SyncPullEngine.pullEntity('lots', {
      ranchId: RANCH_ID,
      maxRetriesPerPage: 0,
      retryDelayMs: 0
    });
    expect(pull.status).toBe('completed');
    expect(pull.conflictCount).toBe(0);
    expect(await db.lots.count()).toBe(1);
    expect((await db.outbox.get(op.idOperacion))?.estado).toBe('confirmed');
    expect((await db.lots.get(created.lot.id))?.serverVersion).toBe(1);
  });

  it('Escenario G: Se interrumpe Pull durante una transacción -> rollback atómico completo y el checkpoint NO avanza', async () => {
    const lotAId = crypto.randomUUID();
    const lotBId = crypto.randomUUID();
    const now = new Date().toISOString();

    vi.spyOn(SyncHttpClient, 'fetchChanges').mockResolvedValue({
      entidad: 'lots',
      cambios: [
        {
          remoteId: lotAId,
          clientUuid: lotAId,
          operacion: 'UPSERT',
          versionServidor: 1,
          eliminado: false,
          actualizadoEnServidor: now,
          idOperacion: crypto.randomUUID(),
          datos: { idLote: lotAId, ranchId: RANCH_ID, nombre: 'Lote Tx 1', estado: 'Activo' }
        },
        {
          remoteId: lotBId,
          clientUuid: lotBId,
          operacion: 'UPSERT',
          versionServidor: 1,
          eliminado: false,
          actualizadoEnServidor: now,
          idOperacion: crypto.randomUUID(),
          datos: { idLote: lotBId, ranchId: RANCH_ID, nombre: 'Lote Tx 2', estado: 'Activo' }
        }
      ],
      siguienteCursorOpaco: 'cursor_atomic_tx_1',
      hayMasPaginas: false,
      fechaServidor: now
    });

    // Inyectar fallo al escribir el 2º registro dentro de la transacción Dexie
    const originalPut = db.lots.put.bind(db.lots);
    let putCalls = 0;
    const putSpy = vi.spyOn(db.lots, 'put').mockImplementation((item, key) => {
      putCalls++;
      if (putCalls === 2) {
        throw new Error('QuotaExceededError: interrupción simulada a mitad de transacción');
      }
      return originalPut(item as LocalLot, key as string | undefined);
    });

    const failedPull = await SyncPullEngine.pullEntity('lots', {
      ranchId: RANCH_ID,
      maxRetriesPerPage: 0,
      retryDelayMs: 0
    });

    expect(failedPull.status).toBe('transaction_failed');
    // Rollback atómico: NI lotAId NI lotBId quedaron persistidos parcialmente, y el cursor sigue en null
    expect(await db.lots.get(lotAId)).toBeUndefined();
    expect(await db.lots.get(lotBId)).toBeUndefined();
    expect(await CheckpointRepository.getCursor('lots', RANCH_ID)).toBeNull();

    // Restaurar `put` y reintentar Pull -> ambos registros se aplican y el cursor avanza limpiamente
    putSpy.mockRestore();
    const okPull = await SyncPullEngine.pullEntity('lots', {
      ranchId: RANCH_ID,
      maxRetriesPerPage: 0,
      retryDelayMs: 0
    });
    expect(okPull.status).toBe('completed');
    expect(okPull.appliedCount).toBe(2);
    expect(await db.lots.get(lotAId)).toBeDefined();
    expect(await db.lots.get(lotBId)).toBeDefined();
    expect(await CheckpointRepository.getCursor('lots', RANCH_ID)).toBe('cursor_atomic_tx_1');
  });

  it('Escenario H: Dos dispositivos modifican simultáneamente un registro -> 409 VERSION_MISMATCH detectado, operación en conflict y Pull no sobrescribe cambios locales', async () => {
    // 1. Estado inicial compartido v1 en servidor y en móvil
    const sharedLot = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero Compartido v1',
      ubicacion: 'Sector 1',
      estado: 'Activo'
    });
    expect(sharedLot.synced).toBe(true);
    expect((await db.lots.get(sharedLot.lot.id))?.serverVersion).toBe(1);

    // 2. Dispositivo B (Web) actualiza el registro a v2 en el servidor
    server.commitRemoteOperation({
      idDispositivo: 'web-device-B',
      entidad: 'Lote',
      idRegistro: sharedLot.lot.id,
      operacion: 'Actualizar',
      versionBase: 1,
      payload: { nombre: 'Potrero Editado En Web v2', ubicacion: 'Sector Web' }
    });

    // 3. Dispositivo A (Móvil) edita el mismo registro offline desde v1
    setOnline(false);
    await LotService.update(sharedLot.lot.id, {
      idRancho: RANCH_ID,
      nombre: 'Potrero Editado En Móvil',
      ubicacion: 'Sector Campo',
      estado: 'Activo'
    });
    const mobileUpdateOp = (await OutboxRepository.getByEntity('lots', sharedLot.lot.id)).find(
      (o) => o.tipoOperacion === 'UPDATE'
    )!;
    expect(mobileUpdateOp.versionBase).toBe(1);

    // 4. Al sincronizar Dispositivo A, Push recibe 409 VERSION_MISMATCH -> conflicto explícito sin borrar ni sobrescribir
    setOnline(true);
    const pushRes = await PushSyncEngine.pushPendingOperations();
    expect(pushRes.conflictCount).toBe(1);
    expect(pushRes.confirmedCount).toBe(0);

    const opAfterConflict = await db.outbox.get(mobileUpdateOp.idOperacion);
    expect(opAfterConflict?.estado).toBe('conflict');

    const conflicts = await db.syncConflicts.toArray();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].versionServidor).toBe(2);
    expect(conflicts[0].versionBase).toBe(1);

    // El dato local del móvil sigue intacto en estado 'conflict'
    const localAfterConflict = await db.lots.get(sharedLot.lot.id);
    expect(localAfterConflict?.nombre).toBe('Potrero Editado En Móvil');
    expect(localAfterConflict?.syncStatus).toBe('conflict');

    // 5. Si Pull corre mientras el conflicto está abierto, NO sobrescribe la modificación local
    const pullRes = await SyncPullEngine.pullEntity('lots', {
      ranchId: RANCH_ID,
      maxRetriesPerPage: 0,
      retryDelayMs: 0
    });
    expect(pullRes.status).toBe('completed');
    expect((await db.lots.get(sharedLot.lot.id))?.nombre).toBe('Potrero Editado En Móvil');
  });

  it('Escenario I: Error/desconexión durante la confirmación local tras aceptación del servidor -> pasa a unknown_result y reconcilia limpiamente en el siguiente ciclo', async () => {
    setOnline(false);
    const created = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero Fallo Confirmación Local',
      ubicacion: 'Poniente',
      estado: 'Activo'
    });
    const op = (await db.outbox.where('idEntidad').equals(created.lot.id).first())!;

    // Inyectar fallo únicamente en el primer `OutboxRepository.markConfirmed` (después de que el servidor ya aceptó 201)
    const originalMarkConfirmed = OutboxRepository.markConfirmed.bind(OutboxRepository);
    let failOnce = true;
    const confirmSpy = vi
      .spyOn(OutboxRepository, 'markConfirmed')
      .mockImplementation(async (params) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('AbortError: interrupción durante confirmación local en IndexedDB');
        }
        return await originalMarkConfirmed(params);
      });

    setOnline(true);
    const push1 = await PushSyncEngine.pushPendingOperations();

    // El servidor sí procesó la operación, pero el fallo en confirmación local la dejó en unknown_result (no confirmada falsamente, no eliminada)
    expect(server.receipts.has(op.idOperacion)).toBe(true);
    expect(push1.confirmedCount).toBe(0);
    expect(push1.unknownResultCount).toBe(1);

    const opAfterLocalCrash = await db.outbox.get(op.idOperacion);
    expect(opAfterLocalCrash?.estado).toBe('unknown_result');
    expect(opAfterLocalCrash?.ultimoError).toMatch(/interrupción durante confirmación local/i);
    expect((await db.lots.get(created.lot.id))?.syncStatus).toBe('pending');

    // En el siguiente ciclo, reconcilia vía GET /api/sync/operaciones/{idOperacion} y confirma atómicamente
    confirmSpy.mockRestore();
    const push2 = await PushSyncEngine.pushPendingOperations({
      ignoreReconciliationBackoff: true
    });
    expect(push2.reconciledConfirmedCount).toBe(1);
    expect(push2.confirmedCount).toBe(1);
    expect((await db.outbox.get(op.idOperacion))?.estado).toBe('confirmed');
    expect((await db.lots.get(created.lot.id))?.syncStatus).toBe('synced');
    expect(await db.lots.count()).toBe(1);
  });

  it('Migración segura de estados heredados (Dexie v6 -> v7): normaliza sin perder operaciones ni provocar falsas confirmaciones', () => {
    expect(migrateLegacyOutboxStateV7('pendiente')).toBe('pending');
    expect(migrateLegacyOutboxStateV7('en_proceso')).toBe('unknown_result');
    expect(migrateLegacyOutboxStateV7('confirmado')).toBe('confirmed');
    expect(migrateLegacyOutboxStateV7('conflicto')).toBe('conflict');

    // Fallido por validación del servidor -> failed (no se elimina ni reenvía automáticamente)
    expect(
      migrateLegacyOutboxStateV7('fallido', {
        ultimoError: 'Validación rechazada: Arete duplicado',
        intentos: 1
      })
    ).toBe('failed');

    // Fallido transitorio con backoff activo -> retryable
    expect(
      migrateLegacyOutboxStateV7('fallido', {
        ultimoError: 'Error 429 temporal',
        proximoIntento: new Date(Date.now() + 60_000).toISOString(),
        intentos: 2
      })
    ).toBe('retryable');

    // Fallido de red agotado/sin backoff -> unknown_result para reconciliar contra el servidor antes de reintentar
    expect(
      migrateLegacyOutboxStateV7('fallido', {
        ultimoError: 'Failed to fetch',
        proximoIntento: null,
        intentos: 8
      })
    ).toBe('unknown_result');

    // Estados canónicos pasan intactos
    const canonicalStates: LocalOutboxQueue['estado'][] = [
      'pending',
      'processing',
      'confirmed',
      'retryable',
      'failed',
      'conflict',
      'unknown_result'
    ];
    for (const st of canonicalStates) {
      expect(migrateLegacyOutboxStateV7(st)).toBe(st);
    }

    // Referencia de cobertura para asegurar consistencia con PULL_ENTITY_ORDER
    expect(PULL_ENTITY_ORDER).toContain('lots');
  });
});
