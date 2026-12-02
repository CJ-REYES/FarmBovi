import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAuthSessionContext } from '../../lib/auth-session-context';
import type { AuthSession } from '../../types/auth';
import { AuthTokenStore } from '../../lib/auth-storage';
import { PERSISTED_SESSION_META_KEY } from '../../lib/api';
import { DatabaseManager, db } from '../../lib/database/db';
import { LotRepository } from '../../lib/database/repositories/lot.repository';
import { OutboxRepository } from '../../lib/database/repositories/outbox.repository';
import { ConnectivityService } from '../connectivity.service';
import { LotService } from '../lot.service';
import { BoviScaleAnalysisService } from '../boviscale-analysis.service';
import { MediaSyncEngine } from './media-sync.engine';
import { SyncHttpClient } from './sync-http.client';
import { PULL_ENTITY_ORDER, SyncPullEngine } from './sync-pull.engine';
import { SyncEngine } from './sync-engine';
import {
  CROSS_TAB_EVENT_KEY,
  CROSS_TAB_LOCK_KEY,
  SyncCrossTabLock
} from './sync-lock';
import { SyncScheduler } from './sync-scheduler';

const RANCH_A = '11111111-1111-4111-8111-111111111111';
const RANCH_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'aaaa1111-1111-4111-8111-111111111111';
const USER_B = 'bbbb2222-2222-4222-8222-222222222222';

function setNavigatorOnline(value: boolean): void {
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    value
  });
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state
  });
}

function createFakeJwt(userId: string): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(
    JSON.stringify({
      sub: userId,
      exp: Math.floor(Date.now() / 1000) + 3600
    })
  );
  return `${header}.${payload}.signature`;
}

function setActiveSessionStorage(userId: string, ranchId: string): void {
  const token = createFakeJwt(userId);
  const expiraEn = new Date(Date.now() + 3600_000).toISOString();
  const sessionObj: AuthSession = {
    token,
    authMode: 'bearer',
    expiraEn,
    idUsuario: userId,
    nombre: `Usuario ${userId.slice(0, 4)}`,
    correo: `${userId.slice(0, 4)}@farmbovi.test`,
    ranchos: [{ idRancho: ranchId, nombre: 'Rancho Test', rol: 'Propietario' }],
    fotoPerfilUrl: null,
    configuracion: {
      unidadPeso: 'kg',
      diasAvisoAlertas: 7,
      sincronizacionAutomatica: true,
      formatoFecha: 'dd/MM/yyyy',
      ranchoPredeterminadoId: ranchId
    }
  };
  setAuthSessionContext(sessionObj);
  AuthTokenStore.setAccessToken(token);
  window.sessionStorage.setItem('farmbovi_session_user', JSON.stringify(sessionObj));
  window.localStorage.setItem(PERSISTED_SESSION_META_KEY, JSON.stringify(sessionObj));
}

function clearSessionStorage(): void {
  AuthTokenStore.clearAllTokens();
  window.sessionStorage.removeItem('farmbovi_session_user');
  window.localStorage.removeItem(PERSISTED_SESSION_META_KEY);
}

async function seedRanch(ranchId: string, nombre: string): Promise<void> {
  const now = new Date().toISOString();
  await db.ranches.put({
    id: ranchId,
    remoteId: ranchId,
    nombre,
    ubicacionGeneral: 'Norte',
    estado: 'Activo',
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    syncStatus: 'synced',
    serverVersion: 1
  });
}

function mockCompletedPull(ranchId: string) {
  return vi.spyOn(SyncPullEngine, 'pullAllEntities').mockResolvedValue(
    PULL_ENTITY_ORDER.map((entidad) => ({
      entidad,
      ranchId,
      status: 'completed' as const,
      pagesProcessed: 1,
      appliedCount: 0,
      deletedCount: 0,
      conflictCount: 0,
      skippedPendingCount: 0,
      previousCursor: null,
      currentCursor: new Date().toISOString()
    }))
  );
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe('SyncScheduler — Ciclo de vida, recuperación automática, locks, rate-limit y aislamiento multi-usuario', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    SyncScheduler.stop();
    SyncScheduler.resetRateLimitsForTests();
    SyncCrossTabLock.forceReleaseLocalLease();
    clearSessionStorage();
    DatabaseManager.resetToDefaultDatabase();
    await db.open();
    await Promise.all([
      db.ranches.clear(),
      db.lots.clear(),
      db.cattle.clear(),
      db.outbox.clear(),
      db.syncConflicts.clear(),
      db.syncCheckpoints.clear(),
      db.syncMetadata.clear(),
      db.media.clear(),
      db.weighingAnalysisJobs.clear()
    ]);

    setNavigatorOnline(true);
    setDocumentVisibility('visible');

    vi.spyOn(SyncHttpClient, 'getEndpointAvailability').mockReturnValue({
      animalesCrudEndpoint: '/api/animales',
      animalesCrudDisponible: true,
      pushEndpoint: '/api/sync/operaciones',
      pushDisponible: true,
      pullEndpoint: '/api/sync/cambios',
      pullDisponible: true
    });
    vi.spyOn(MediaSyncEngine, 'syncPendingMedia').mockResolvedValue({
      uploadedCount: 0,
      deletedCount: 0,
      pulledCount: 0,
      errorCount: 0
    });
    vi.spyOn(MediaSyncEngine, 'recoverInterruptedUploads').mockResolvedValue(0);
    vi.spyOn(BoviScaleAnalysisService, 'processPendingQueue').mockResolvedValue({
      processedCount: 0,
      errorCount: 0,
      quotaExceeded: false
    });
    vi.spyOn(ConnectivityService, 'checkBackendAvailability').mockImplementation(async () => ({
      state: navigator.onLine ? 'online' : 'offline',
      isOnline: navigator.onLine,
      backendReachable: navigator.onLine,
      checkedEndpoint: '/api/animales',
      httpStatus: navigator.onLine ? 200 : null,
      checkedAt: new Date().toISOString()
    }));
  });

  afterEach(async () => {
    setAuthSessionContext(null);
    SyncScheduler.stop();
    SyncScheduler.resetRateLimitsForTests();
    SyncCrossTabLock.forceReleaseLocalLease();
    clearSessionStorage();
    DatabaseManager.resetToDefaultDatabase();
    vi.restoreAllMocks();
  });

  it('1. Recuperación automática al volver Internet (`online` event) sin navegar de pantalla', async () => {
    setActiveSessionStorage(USER_A, RANCH_A);
    await seedRanch(RANCH_A, 'Rancho Online Recovery');

    // Simular trabajo sin conexión
    setNavigatorOnline(false);
    await LotService.create({
      idRancho: RANCH_A,
      nombre: 'Lote Offline Auto',
      ubicacion: null,
      estado: 'Activo'
    });

    const sendSpy = vi.spyOn(SyncHttpClient, 'sendOperation').mockImplementation(async (req) => ({
      idOperacion: req.idOperacion,
      entidad: 'lots',
      idEntidad: req.idEntidad,
      remoteId: req.idEntidad,
      versionServidor: 1,
      resultado: 'ACCEPTED'
    }));
    mockCompletedPull(RANCH_A);

    SyncScheduler.start();
    await flushMicrotasks();
    expect(SyncScheduler.getSnapshot().state).toBe('offline');
    expect(SyncScheduler.getSnapshot().counts.pendingOperationsCount).toBe(1);
    expect(sendSpy).not.toHaveBeenCalled();

    // El dispositivo recupera Internet -> debe sincronizar automáticamente sin interacción manual
    setNavigatorOnline(true);
    window.dispatchEvent(new Event('online'));
    await flushMicrotasks(20);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const snap = SyncScheduler.getSnapshot();
    expect(snap.isOnline).toBe(true);
    expect(snap.connectivityState).toBe('online');
    expect(snap.state).toBe('synced');
    expect(snap.counts.pendingOperationsCount).toBe(0);
    expect(snap.counts.confirmedOperationsCount).toBe(1);
    expect(snap.lastTrigger).toBe('online_recovered');
  });

  it('2. Regreso desde segundo plano (`visibilitychange` a `visible`) verifica estado real, reconcilia `unknown_result` y actualiza indicadores', async () => {
    setActiveSessionStorage(USER_A, RANCH_A);
    await seedRanch(RANCH_A, 'Rancho Resume');
    const created = await LotService.create({
      idRancho: RANCH_A,
      nombre: 'Lote Unknown Resume',
      ubicacion: null,
      estado: 'Activo'
    });
    const op = (await db.outbox.toArray())[0];
    await OutboxRepository.markUnknownResult({
      idOperacion: op.idOperacion,
      mensaje: 'Sin respuesta previa',
      nextRetryIso: new Date(Date.now() + 300_000).toISOString()
    });

    const probeSpy = vi.spyOn(SyncHttpClient, 'getOperationStatus').mockResolvedValue({
      status: 'APPLIED',
      idOperacion: op.idOperacion,
      idRegistro: created.lot.id,
      versionServidor: 2,
      eliminado: false,
      aplicadoEn: new Date().toISOString()
    });
    const pullSpy = mockCompletedPull(RANCH_A);

    // Arrancar oculto para probar específicamente la reanudación al volver a `visible`
    setDocumentVisibility('hidden');
    await SyncScheduler.refreshState(true);
    expect(SyncScheduler.getSnapshot().syncState).toBe('reconciling');

    SyncScheduler.start();
    await flushMicrotasks();
    probeSpy.mockClear();
    pullSpy.mockClear();

    // Limpiar cooldown de resume y volver a primer plano
    SyncScheduler.resetRateLimitsForTests();
    setDocumentVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks(20);

    expect(pullSpy).toHaveBeenCalled();
    const snap = SyncScheduler.getSnapshot();
    expect(snap.state).toBe('synced');
    expect(snap.counts.unknownResultOperationsCount).toBe(0);
    expect(snap.lastCompletedSyncAt).not.toBeNull();
  });

  it('3. Recuperación tras cierre inesperado en arranque (`handleAppStartup`): recupera `processing`, repara drift y reclama lease vencido', async () => {
    setActiveSessionStorage(USER_A, RANCH_A);
    await seedRanch(RANCH_A, 'Rancho Crash');
    const lot = await LotService.create({
      idRancho: RANCH_A,
      nombre: 'Lote Crash',
      ubicacion: null,
      estado: 'Activo'
    });
    const op = (await db.outbox.toArray())[0];

    // Simular cierre abrupto a mitad de envío + drift en entidad + lease caducado de pestaña muerta
    await db.outbox.update(op.idOperacion, {
      estado: 'processing',
      ultimoEnvioEn: new Date(Date.now() - 10_000).toISOString()
    });
    await db.lots.update(lot.lot.id, { syncStatus: 'synced' });
    window.localStorage.setItem(
      CROSS_TAB_LOCK_KEY,
      JSON.stringify({
        ownerId: 'pestana-muerta-por-crash',
        userId: USER_A,
        acquiredAt: Date.now() - 120_000,
        renewedAt: Date.now() - 120_000,
        expiresAt: Date.now() - 30_000
      })
    );

    const statusSpy = vi.spyOn(SyncHttpClient, 'getOperationStatus').mockResolvedValue({
      status: 'APPLIED',
      idOperacion: op.idOperacion,
      idRegistro: lot.lot.id,
      versionServidor: 3,
      eliminado: false,
      aplicadoEn: new Date().toISOString()
    });
    mockCompletedPull(RANCH_A);

    await SyncScheduler.handleAppStartup();

    expect(statusSpy).toHaveBeenCalledWith(op.idOperacion, lot.lot.id);
    const updatedOp = await db.outbox.get(op.idOperacion);
    expect(updatedOp?.estado).toBe('confirmed');
    const updatedLot = await db.lots.get(lot.lot.id);
    expect(updatedLot?.syncStatus).toBe('synced');
    expect(updatedLot?.serverVersion).toBe(3);
    expect(SyncScheduler.getSnapshot().state).toBe('synced');
  });

  it('4. Aislamiento entre cuentas: una sesión nueva (Usuario B) nunca ejecuta operaciones del Usuario A ni hereda su estado', async () => {
    // Configurar base aislada del Usuario A con una operación pendiente
    DatabaseManager.activateForUser(USER_A);
    await db.open();
    await db.ranches.clear();
    await db.lots.clear();
    await db.outbox.clear();
    setActiveSessionStorage(USER_A, RANCH_A);
    SyncScheduler.handleAuthSessionChanged({
      userId: USER_A,
      hasOnlineSession: true,
      authMode: 'bearer',
      triggerSyncIfOnline: false
    });

    await seedRanch(RANCH_A, 'Rancho Usuario A');
    await LotRepository.create({
      ranchId: RANCH_A,
      nombre: 'Lote Privado A',
      capacidad: 50,
      estado: 'Activo'
    });
    const opUserA = (await db.outbox.toArray())[0];

    // Ciclo lento del Usuario A retenido a mitad del vuelo
    let resolveUserASync!: (val: null) => void;
    const userASyncBlocker = new Promise<null>((resolve) => {
      resolveUserASync = resolve;
    });

    const syncSpy = vi.spyOn(SyncEngine, 'sync').mockImplementationOnce(async () => {
      return await userASyncBlocker;
    });

    const userASyncPromise = SyncScheduler.triggerSync('manual');
    await flushMicrotasks(4);

    // Usuario A cierra sesión y entra Usuario B con su propia base aislada
    DatabaseManager.activateForUser(USER_B);
    await db.open();
    await db.ranches.clear();
    await db.lots.clear();
    await db.outbox.clear();
    setActiveSessionStorage(USER_B, RANCH_B);
    await seedRanch(RANCH_B, 'Rancho Usuario B');

    SyncScheduler.handleAuthSessionChanged({
      userId: USER_B,
      hasOnlineSession: true,
      authMode: 'bearer',
      triggerSyncIfOnline: false
    });
    await flushMicrotasks(4);

    // Restaurar SyncEngine real para Usuario B y verificar qué operaciones se envían
    syncSpy.mockRestore();
    const sentOpIds: string[] = [];
    vi.spyOn(SyncHttpClient, 'sendOperation').mockImplementation(async (req) => {
      sentOpIds.push(req.idOperacion);
      return {
        idOperacion: req.idOperacion,
        entidad: 'lots',
        idEntidad: req.idEntidad,
        remoteId: req.idEntidad,
        versionServidor: 1,
        resultado: 'ACCEPTED'
      };
    });
    mockCompletedPull(RANCH_B);

    const userBResult = await SyncScheduler.triggerSync('manual');
    expect(userBResult?.allTasksCompleted).toBe(true);
    expect(sentOpIds).not.toContain(opUserA.idOperacion);
    expect(SyncScheduler.getSnapshot().state).toBe('synced');

    // Ahora finaliza tardíamente la promesa vieja del Usuario A -> NO debe sobrescribir el estado de Usuario B
    resolveUserASync(null);
    await userASyncPromise;
    await flushMicrotasks(4);

    expect(SyncScheduler.getSnapshot().state).toBe('synced');
    expect(SyncScheduler.getSnapshot().lastErrorMessage).toBeNull();

    // Confirmar que la operación pendiente del Usuario A sigue intacta en su propia BD aislada
    DatabaseManager.activateForUser(USER_A);
    await db.open();
    const preservedOpA = await db.outbox.get(opUserA.idOperacion);
    expect(preservedOpA?.estado).toBe('pending');
  });

  it('5. Protección contra sincronización/lectura antigua sobrescribiendo estado de una nueva', async () => {
    setActiveSessionStorage(USER_A, RANCH_A);
    await seedRanch(RANCH_A, 'Rancho Stale Guard');
    mockCompletedPull(RANCH_A);

    // Interceptar la primera lectura de `db.outbox.toArray()` para hacerla lenta (estado antiguo)
    const originalToArray = db.outbox.toArray.bind(db.outbox);
    let releaseStaleRead!: () => void;
    let interceptFirst = true;
    vi.spyOn(db.outbox, 'toArray').mockImplementation((async () => {
      if (interceptFirst) {
        interceptFirst = false;
        await new Promise<void>((resolve) => {
          releaseStaleRead = resolve;
        });
        return [
          {
            idOperacion: 'op-stale-old',
            entidad: 'lots',
            idEntidad: 'ent-stale',
            tipoOperacion: 'CREATE',
            payload: {},
            versionBase: 0,
            fechaCreacion: new Date().toISOString(),
            estado: 'failed',
            intentos: 3,
            ultimoError: 'Error antiguo'
          }
        ];
      }
      return await originalToArray();
    }) as unknown as typeof db.outbox.toArray);

    // 1. Disparar refreshState lento (captura seq antiguo)
    const staleRefreshPromise = SyncScheduler.refreshState(true);
    await flushMicrotasks(2);

    // 2. Mientras el refresh antiguo espera, se completa un ciclo nuevo exitoso
    const freshCycle = await SyncScheduler.triggerManualSync();
    expect(freshCycle?.allTasksCompleted).toBe(true);
    expect(SyncScheduler.getSnapshot().state).toBe('synced');
    expect(SyncScheduler.getSnapshot().counts.failedOperationsCount).toBe(0);

    // 3. Liberar la lectura antigua -> NO debe retroceder el snapshot a 'error' ni sobrescribir contadores
    releaseStaleRead();
    await staleRefreshPromise;

    const finalSnap = SyncScheduler.getSnapshot();
    expect(finalSnap.state).toBe('synced');
    expect(finalSnap.counts.failedOperationsCount).toBe(0);
    expect(finalSnap.lastCompletedSyncAt).toBe(freshCycle?.finishedAt);
  });

  it('6. Lock entre pestañas con heartbeat de renovación, no-error ante contención y sincronización de indicadores entre pestañas', async () => {
    setActiveSessionStorage(USER_A, RANCH_A);
    await seedRanch(RANCH_A, 'Rancho MultiTab');
    mockCompletedPull(RANCH_A);

    // (a) Heartbeat: el lease con TTL corto (180ms) se renueva mientras la tarea dura 260ms
    const observedExpiries: number[] = [];
    const lockRun = await SyncCrossTabLock.runExclusive(
      async () => {
        const firstLease = SyncCrossTabLock.getActiveLease();
        if (firstLease) observedExpiries.push(firstLease.expiresAt);
        await new Promise((resolve) => setTimeout(resolve, 140));
        const renewedLease = SyncCrossTabLock.getActiveLease();
        if (renewedLease) observedExpiries.push(renewedLease.expiresAt);
        return 'ok';
      },
      { userId: USER_A, leaseTtlMs: 180 }
    );
    expect(lockRun.acquired).toBe(true);
    expect(observedExpiries.length).toBe(2);
    expect(observedExpiries[1]).toBeGreaterThan(observedExpiries[0]);
    expect(SyncCrossTabLock.getActiveLease()).toBeNull();

    // (b) Contención: si otra pestaña sostiene un candado vigente, SyncScheduler NO marca error fatal
    window.localStorage.setItem(
      CROSS_TAB_LOCK_KEY,
      JSON.stringify({
        ownerId: 'pestana-hermana-activa',
        userId: USER_A,
        acquiredAt: Date.now(),
        renewedAt: Date.now(),
        expiresAt: Date.now() + 30_000
      })
    );
    SyncCrossTabLock.releaseOwnedLocalLease();
    expect(SyncCrossTabLock.getActiveLease()?.ownerId).toBe('pestana-hermana-activa');
    const contended = await SyncScheduler.triggerManualSync();
    expect(contended).toBeNull();
    expect(SyncScheduler.getSnapshot().state).not.toBe('error');
    expect(SyncScheduler.getSnapshot().lastErrorMessage).toBeNull();
    expect(SyncScheduler.getSnapshot().statusDetail).toContain('Otra pestaña');
    SyncCrossTabLock.forceReleaseLocalLease();

    // (c) Notificación entre pestañas (StorageEvent / BroadcastChannel) refresca indicadores y vistas
    SyncScheduler.start();
    await flushMicrotasks();

    const onLotsUpdated = vi.fn();
    const unsubView = SyncScheduler.subscribeToDataUpdates(['lots'], onLotsUpdated);

    const remoteFinishedAt = new Date(Date.now() + 5_000).toISOString();
    const crossTabPayload = JSON.stringify({
      type: 'SYNC_CYCLE_COMPLETED',
      senderTabId: 'pestana-hermana-remota',
      userId: USER_A,
      finishedAt: remoteFinishedAt,
      hasDataChanges: true,
      allTasksCompleted: true,
      emittedAt: Date.now()
    });
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: CROSS_TAB_EVENT_KEY,
        newValue: crossTabPayload
      })
    );
    await flushMicrotasks(6);

    expect(SyncScheduler.getSnapshot().lastCompletedSyncAt).toBe(remoteFinishedAt);
    expect(onLotsUpdated).toHaveBeenCalled();

    // (d) Evento de otra cuenta (USER_B) debe ignorarse estrictamente
    onLotsUpdated.mockClear();
    const foreignFinishedAt = new Date(Date.now() + 9_000).toISOString();
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: CROSS_TAB_EVENT_KEY,
        newValue: JSON.stringify({
          type: 'SYNC_CYCLE_COMPLETED',
          senderTabId: 'pestana-otro-usuario',
          userId: USER_B,
          finishedAt: foreignFinishedAt,
          hasDataChanges: true,
          allTasksCompleted: true,
          emittedAt: Date.now() + 1
        })
      })
    );
    await flushMicrotasks(4);
    expect(SyncScheduler.getSnapshot().lastCompletedSyncAt).toBe(remoteFinishedAt);
    expect(onLotsUpdated).not.toHaveBeenCalled();

    unsubView();
  });

  it('7. Rate limiting evita solicitudes excesivas en ráfagas pero nunca bloquea `manual` ni recuperación offline->online', async () => {
    setActiveSessionStorage(USER_A, RANCH_A);
    await seedRanch(RANCH_A, 'Rancho RateLimit');
    const pullSpy = mockCompletedPull(RANCH_A);

    // Dos `app_resumed` seguidos en <5s -> el segundo se frena por rate limit
    const firstResume = await SyncScheduler.triggerSync('app_resumed');
    expect(firstResume?.allTasksCompleted).toBe(true);
    const callsAfterFirst = pullSpy.mock.calls.length;

    const secondResume = await SyncScheduler.triggerSync('app_resumed');
    expect(secondResume).toBeNull();
    expect(pullSpy.mock.calls.length).toBe(callsAfterFirst);

    // `manual` nunca se bloquea
    const manualRun = await SyncScheduler.triggerManualSync();
    expect(manualRun?.allTasksCompleted).toBe(true);
    expect(pullSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);

    // Transición real offline -> online tampoco se bloquea aunque haya ocurrido un `online_recovered` reciente
    await SyncScheduler.triggerSync('online_recovered');
    const callsBeforeOffline = pullSpy.mock.calls.length;
    await SyncScheduler.refreshState(false);
    const recoveredRun = await SyncScheduler.triggerSync('online_recovered');
    expect(recoveredRun?.allTasksCompleted).toBe(true);
    expect(pullSpy.mock.calls.length).toBeGreaterThan(callsBeforeOffline);
  });

  it('8. Mensaje `BACKGROUND_SYNC_REQUESTED` del Service Worker sincroniza si hay sesión y se ignora sin sesión', async () => {
    await seedRanch(RANCH_A, 'Rancho SW');
    const pullSpy = mockCompletedPull(RANCH_A);

    const swListeners = new Set<EventListener>();
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        addEventListener: (_type: string, fn: EventListener) => swListeners.add(fn),
        removeEventListener: (_type: string, fn: EventListener) => swListeners.delete(fn),
        ready: Promise.resolve({})
      }
    });

    SyncScheduler.start();
    await flushMicrotasks();

    // Sin sesión activa -> ignorar mensaje SW sin llamar al backend
    clearSessionStorage();
    for (const listener of swListeners) {
      listener(new MessageEvent('message', { data: { type: 'BACKGROUND_SYNC_REQUESTED' } }));
    }
    await flushMicrotasks(8);
    expect(pullSpy).not.toHaveBeenCalled();

    // Con sesión activa -> ejecuta `background_sync`
    setActiveSessionStorage(USER_A, RANCH_A);
    for (const listener of swListeners) {
      listener(new MessageEvent('message', { data: { type: 'BACKGROUND_SYNC_REQUESTED' } }));
    }
    await flushMicrotasks(15);
    expect(pullSpy).toHaveBeenCalled();
    expect(SyncScheduler.getSnapshot().lastTrigger).toBe('background_sync');
  });

  it('9. Las operaciones locales permanecen disponibles para lectura y escritura mientras hay una sincronización en curso', async () => {
    setActiveSessionStorage(USER_A, RANCH_A);
    await seedRanch(RANCH_A, 'Rancho NonBlocking');
    await LotRepository.create({
      ranchId: RANCH_A,
      nombre: 'Lote Inicial',
      capacidad: 40,
      estado: 'Activo'
    });

    let releaseFirstSend!: () => void;
    let firstSendBlocked = true;
    const sentNames: string[] = [];

    vi.spyOn(SyncHttpClient, 'sendOperation').mockImplementation(async (req) => {
      const nombre = String((req.payload as { nombre?: string })?.nombre ?? '');
      sentNames.push(nombre);
      if (firstSendBlocked) {
        firstSendBlocked = false;
        await new Promise<void>((resolve) => {
          releaseFirstSend = resolve;
        });
      }
      return {
        idOperacion: req.idOperacion,
        entidad: 'lots',
        idEntidad: req.idEntidad,
        remoteId: req.idEntidad,
        versionServidor: 1,
        resultado: 'ACCEPTED'
      };
    });
    mockCompletedPull(RANCH_A);

    // Iniciar ciclo de sincronización (se detiene en el primer envío Push)
    const syncInFlight = SyncScheduler.triggerManualSync();
    await flushMicrotasks(6);
    expect(SyncScheduler.getSnapshot().isSyncing).toBe(true);

    // Mientras `isSyncing === true`, leer y escribir una nueva operación local debe funcionar sin bloqueo
    const readableLots = await db.lots.toArray();
    expect(readableLots.length).toBe(1);

    const createdDuringSync = await LotRepository.create({
      ranchId: RANCH_A,
      nombre: 'Lote Creado Durante Sync',
      ubicacion: 'Potrero Sur',
      capacidad: 60,
      estado: 'Activo'
    });
    expect(createdDuringSync.nombre).toBe('Lote Creado Durante Sync');

    // Simular detección de mutación local durante el ciclo -> encola un único seguimiento
    await SyncScheduler.handleLocalMutationDetected();

    // Liberar el primer envío -> termina el ciclo 1 y automáticamente ejecuta el seguimiento del Lote 2
    releaseFirstSend();
    await syncInFlight;
    await flushMicrotasks(10);

    expect(sentNames).toContain('Lote Inicial');
    expect(sentNames).toContain('Lote Creado Durante Sync');
    expect(SyncScheduler.getSnapshot().state).toBe('synced');
    expect(SyncScheduler.getSnapshot().counts.pendingOperationsCount).toBe(0);
  });
});
