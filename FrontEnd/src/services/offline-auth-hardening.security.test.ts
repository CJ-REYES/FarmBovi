import { mockLocalStorageKeyApi } from '../test/mock-local-storage-key';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, authApi, hasActiveAuthSession, PERSISTED_SESSION_META_KEY, ranchesApi } from '../lib/api';
import { AuthTokenStore } from '../lib/auth-storage';
import { DatabaseManager, FarmBoviLocalDB, db } from '../lib/database/db';
import { CheckpointRepository } from '../lib/database/repositories/checkpoint.repository';
import { LotRepository } from '../lib/database/repositories/lot.repository';
import { OutboxRepository } from '../lib/database/repositories/outbox.repository';
import { exportAccountDataKey } from '../lib/security/local-crypto';
import { redactSensitiveText, sanitizeErrorForLog } from '../lib/security/log-sanitizer';
import { securityVaultDb } from '../lib/security/pwa-vault.db';
import { AuthService } from './auth.service';
import { ConnectivityService } from './connectivity.service';
import { InactivityLockService } from './inactivity-lock.service';
import { OfflineUnlockService } from './offline-unlock.service';
import { PushSyncEngine } from './sync/push-sync.engine';
import { SyncHttpClient } from './sync/sync-http.client';
import { SyncCrossTabLock } from './sync/sync-lock';
import { SyncScheduler } from './sync/sync-scheduler';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const RANCH_SHARED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RANCH_REVOKED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function setOnline(value: boolean): void {
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    value
  });
}

function buildJwt(userId: string, expiresInSeconds: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(
    JSON.stringify({
      sub: userId,
      exp: Math.floor(Date.now() / 1000) + expiresInSeconds
    })
  );
  return `${header}.${payload}.signature`;
}

async function clearVault(): Promise<void> {
  await OfflineUnlockService.__resetForTests();
}

describe('Hardening de autenticación offline, aislamiento multiusuario, revocación y protección de tokens', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    mockLocalStorageKeyApi();
    SyncScheduler.stop();
    SyncCrossTabLock.forceReleaseLocalLease();
    OfflineUnlockService.__setPbkdf2IterationsForTests(1000);
    AuthService.logout({ skipServerCall: true });
    AuthTokenStore.clearAllTokens();
    window.sessionStorage.clear();
    window.localStorage.clear();
    setOnline(true);

    await clearVault();
    for (const userId of [USER_A, USER_B]) {
      DatabaseManager.activateForUser(userId);
      await db.open();
      await Promise.all([
        db.ranches.clear(),
        db.lots.clear(),
        db.outbox.clear(),
        db.syncCheckpoints.clear(),
        db.syncMetadata.clear()
      ]);
    }
    DatabaseManager.resetToDefaultDatabase();
    await db.open();
    await Promise.all([
      db.ranches.clear(),
      db.lots.clear(),
      db.outbox.clear(),
      db.syncCheckpoints.clear(),
      db.syncMetadata.clear()
    ]);

    vi.spyOn(SyncHttpClient, 'getEndpointAvailability').mockReturnValue({
      animalesCrudEndpoint: '/api/animales',
      animalesCrudDisponible: true,
      pushEndpoint: '/api/sync/operaciones',
      pushDisponible: true,
      pullEndpoint: '/api/sync/cambios',
      pullDisponible: true
    });
  });

  afterEach(async () => {
    InactivityLockService.stop();
    SyncScheduler.stop();
    SyncCrossTabLock.forceReleaseLocalLease();
    AuthService.logout({ skipServerCall: true });
    AuthTokenStore.clearAllTokens();
    OfflineUnlockService.__setPbkdf2IterationsForTests(null);
    DatabaseManager.resetToDefaultDatabase();
    vi.restoreAllMocks();
  });

  it.each([
    { configuration: 'dos cuentas sin PIN', pinA: false, pinB: false },
    { configuration: 'una cuenta con PIN y otra sin PIN', pinA: true, pinB: false },
    { configuration: 'dos cuentas con PIN', pinA: true, pinB: true }
  ])('1. $configuration en el mismo rancho: aísla datos, checkpoints y Push', async ({ pinA, pinB }) => {
    const jwtA = buildJwt(USER_A, 3600);
    const jwtB = buildJwt(USER_B, 3600);
    const now = new Date().toISOString();

    vi.spyOn(authApi, 'login').mockResolvedValueOnce({
      token: jwtA,
      refreshToken: 'refresh-token-user-a-1234567890',
      expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A,
      nombre: 'Usuario A',
      correo: 'a@farmbovi.test',
      ranchos: [{ idRancho: RANCH_SHARED, nombre: 'Rancho Compartido', rol: 'Propietario' }]
    });
    vi.spyOn(ranchesApi, 'list').mockResolvedValue([
      {
        idRancho: RANCH_SHARED,
        nombre: 'Rancho Compartido',
        ubicacionGeneral: 'Centro',
        estado: 'Activo',
        creadoEn: now,
        eliminadoEn: null,
        versionRegistro: 1
      }
    ]);

    const loginA = await AuthService.login('a@farmbovi.test', 'ClaveA123!');
    if (pinA) await OfflineUnlockService.enrollPinForOnlineSession(loginA.session, '482913');

    // Verificar higiene de almacenamiento de tokens: JWT solo en AuthTokenStore, nunca en localStorage ni en farmbovi_session_user
    expect(AuthTokenStore.getAccessToken()).toBe(jwtA);
    expect(window.localStorage.getItem(PERSISTED_SESSION_META_KEY) ?? '').not.toContain(jwtA);
    expect(window.sessionStorage.getItem('farmbovi_session_user') ?? '').not.toContain(jwtA);

    // Usuario A crea operación local + checkpoint asociado a USER_A
    const accountDataKey = DatabaseManager.getDataKey(USER_A);
    expect(accountDataKey).not.toBeNull();
    const databaseA = DatabaseManager.getActiveDatabaseName();
    const lotA = await LotRepository.create({
      ranchId: RANCH_SHARED,
      nombre: 'Lote Creado Por A',
      capacidad: 45,
      estado: 'Activo'
    });
    const opA = (await db.outbox.toArray()).find((o) => o.idEntidad === lotA.id);
    expect(opA?.idUsuario).toBe(USER_A);
    expect(opA?.idRancho).toBe(RANCH_SHARED);

    const cpA = CheckpointRepository.buildNextCheckpoint({
      entidad: 'lots',
      ranchId: RANCH_SHARED,
      siguienteCursorOpaco: 'cursor-user-a'
    });
    await db.syncCheckpoints.put(cpA);
    expect(cpA.idUsuario).toBe(USER_A);

    // Usuario A cierra sesión y entra Usuario B con permisos sobre el MISMO rancho `RANCH_SHARED`
    AuthService.logout({ skipServerCall: true });
    vi.spyOn(authApi, 'login').mockResolvedValueOnce({
      token: jwtB,
      refreshToken: 'refresh-token-user-b-1234567890',
      expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_B,
      nombre: 'Usuario B',
      correo: 'b@farmbovi.test',
      ranchos: [{ idRancho: RANCH_SHARED, nombre: 'Rancho Compartido', rol: 'Operador' }]
    });

    const loginB = await AuthService.login('b@farmbovi.test', 'ClaveB123!');
    if (pinB) await OfflineUnlockService.enrollPinForOnlineSession(loginB.session, '710385');

    // Usuario B NO hereda el cursor de Usuario A
    expect(CheckpointRepository.extractCursorForRanch(cpA, RANCH_SHARED)).toBeNull();

    // Al ejecutar Push como Usuario B, la operación creada por USER_A jamás se envía bajo el JWT de USER_B
    const sendSpy = vi.spyOn(SyncHttpClient, 'sendOperation');
    const pushRes = await PushSyncEngine.pushPendingOperations();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(pushRes.skippedForeignUserCount).toBe(0);
    expect(await db.lots.get(lotA.id)).toBeUndefined();
    expect(await db.outbox.get(opA!.idOperacion)).toBeUndefined();

    // La operación de Usuario A sigue intacta sin perderse ni incrementar intentos
    const restoredA = new FarmBoviLocalDB(databaseA, { userId: USER_A, key: accountDataKey! });
    await restoredA.protectExistingRows();
    const stillPendingA = await restoredA.outbox.get(opA!.idOperacion);
    restoredA.close();
    expect(stillPendingA?.estado).toBe('pending');
    expect(stillPendingA?.intentos).toBe(0);
    expect(stillPendingA?.idUsuario).toBe(USER_A);

    setOnline(false);
    AuthService.logout({ skipServerCall: true });
    if (pinB) {
      expect((await AuthService.unlockOfflineWithPin('710385', USER_B)).unlocked).toBe(true);
      expect(await db.lots.get(lotA.id)).toBeUndefined();
      expect(await db.outbox.count()).toBe(0);
      AuthService.logout({ skipServerCall: true });
    }
    if (pinA) {
      expect((await AuthService.unlockOfflineWithPin('482913', USER_A)).unlocked).toBe(true);
      expect(await db.lots.get(lotA.id)).toEqual(lotA);
      expect(await db.outbox.get(opA!.idOperacion)).toEqual(opA);
    }
  });

  it('2. Cierre de sesión sin conexión conserva operaciones pendientes y bloquea base aislada frente a terceros', async () => {
    const jwtA = buildJwt(USER_A, 3600);
    const now = new Date().toISOString();

    vi.spyOn(authApi, 'login').mockResolvedValueOnce({
      token: jwtA,
      refreshToken: 'refresh-offline-logout-1234567890',
      expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A,
      nombre: 'Usuario A',
      correo: 'a@farmbovi.test',
      ranchos: [{ idRancho: RANCH_SHARED, nombre: 'Rancho A', rol: 'Propietario' }]
    });
    vi.spyOn(ranchesApi, 'list').mockResolvedValue([
      {
        idRancho: RANCH_SHARED,
        nombre: 'Rancho A',
        ubicacionGeneral: 'Norte',
        estado: 'Activo',
        creadoEn: now,
        eliminadoEn: null,
        versionRegistro: 1
      }
    ]);

    const { session } = await AuthService.login('a@farmbovi.test', 'ClaveA123!');
    await OfflineUnlockService.initialize(true);
    await OfflineUnlockService.enrollPinForOnlineSession(session, '482913', {
      offlineTtlHours: 24
    });

    // Se pierde conexión y Usuario A registra un lote offline
    setOnline(false);
    await LotRepository.create({
      ranchId: RANCH_SHARED,
      nombre: 'Lote Sin Conexion',
      capacidad: 30,
      estado: 'Activo'
    });

    const summaryBeforeLogout = await AuthService.getPendingOutboxSummary();
    expect(summaryBeforeLogout.totalUnconfirmed).toBe(1);

    const logoutApiSpy = vi.spyOn(authApi, 'logout');
    AuthService.logout();

    // No intenta golpear red estando offline, limpia tokens y bloquea la BD aislada
    expect(logoutApiSpy).not.toHaveBeenCalled();
    expect(AuthTokenStore.getAccessToken()).toBeNull();
    expect(AuthTokenStore.getRefreshToken()).toBeNull();
    expect(window.localStorage.getItem(PERSISTED_SESSION_META_KEY)).toBeNull();
    expect(DatabaseManager.isLocked()).toBe(true);

    // Un tercero sin desbloquear no puede leer datos locales
    expect(() => db.lots.toArray()).toThrow(/bloqueada/i);

    // Al desbloquear de nuevo Usuario A offline con su PIN, su operación pendiente sigue intacta (y sin JWT)
    const unlock = await AuthService.unlockOfflineWithPin('482913', USER_A);
    expect(unlock.unlocked).toBe(true);
    expect(AuthService.getSnapshot()?.authMode).toBe('offline-local');
    expect(AuthTokenStore.getAccessToken()).toBeNull();
    const preservedOps = await db.outbox.toArray();
    expect(preservedOps.length).toBe(1);
    expect(preservedOps[0].estado).toBe('pending');
  });

  it('comparte la revalidación y reintenta si la salud se recupera mientras sigue pendiente', async () => {
    const a = {
      token: buildJwt(USER_A, 3600), expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A, nombre: 'Usuario A', correo: 'a@farmbovi.test', ranchos: []
    };
    vi.spyOn(authApi, 'login').mockResolvedValue(a);
    vi.spyOn(ranchesApi, 'list').mockResolvedValue([]);
    const { session } = await AuthService.login(a.correo, 'ClaveA123!');
    await OfflineUnlockService.enrollPinForOnlineSession(session, '482913');
    await AuthService.lockNativeSession();
    setOnline(false);
    expect((await AuthService.unlockOfflineWithPin('482913', USER_A)).unlocked).toBe(true);
    await ConnectivityService.checkBackendAvailability();

    setOnline(true);
    let rejectOffline!: (error: Error) => void;
    const revalidation = vi.spyOn(authApi, 'revalidate')
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOffline = reject; }))
      .mockResolvedValueOnce({
        autorizado: true, permitirSincronizacion: true, estadoSesion: 'Activa', estadoDispositivo: 'Activo',
        idUsuario: USER_A, nombre: a.nombre, correo: a.correo, expiraEn: a.expiraEn, ranchos: [],
        idSesion: 'sesion-a', idDispositivoUsuario: 'usuario-dispositivo-a', idDispositivo: 'dispositivo-a',
        ranchosRevocados: [], fechaServidorUtc: new Date().toISOString()
      });
    vi.spyOn(authApi, 'getSession').mockRejectedValueOnce(new ApiError('Sin servicio', 503));
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Healthy', { headers: { 'Content-Type': 'text/plain' } })
    );
    const sync = vi.spyOn(SyncScheduler, 'handleAuthSessionChanged');
    const stop = AuthService.startLifecycleListeners();
    try {
      const pending = AuthService.revalidateOfflineSessionOnline();
      window.dispatchEvent(new Event('online'));
      const healthy = await ConnectivityService.checkBackendAvailability();
      expect(healthy).toMatchObject({ state: 'online' });
      window.dispatchEvent(new Event('focus'));
      // Metadatos de una pestaña anterior todavía presentes durante el desbloqueo local.
      localStorage.setItem(PERSISTED_SESSION_META_KEY, JSON.stringify({ idUsuario: USER_A, expiraEn: a.expiraEn }));
      expect(hasActiveAuthSession()).toBe(false);
      expect(await SyncScheduler.triggerSync('manual', healthy!)).toBeNull();
      expect(await SyncScheduler.triggerSync('periodic_poll', healthy!)).toBeNull();
      await SyncScheduler.handleBackgroundSyncRequested();
      expect(await SyncScheduler.retryFailedOperations()).toBeNull();
      expect(await PushSyncEngine.pushPendingOperations()).toMatchObject({ status: 'session_changed' });
      expect(AuthService.revalidateOfflineSessionOnline()).toBe(pending);
      expect(revalidation).toHaveBeenCalledOnce();
      expect(sync).not.toHaveBeenCalled();
      rejectOffline(new ApiError('Sin servicio', 503));

      expect(await pending).toBe(true);
      expect(revalidation).toHaveBeenCalledTimes(2);
      expect(AuthService.getSnapshot()).toMatchObject({ idUsuario: USER_A, authMode: 'cookie' });
      expect(sync).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        userId: USER_A, hasOnlineSession: true, triggerSyncIfOnline: true
      }));
    } finally {
      stop();
    }
  });

  it.each(['cambio de cuenta', 'cierre de sesión'])('ignora una respuesta de revalidación anterior tras %s', async (transition) => {
    const loginResponse = (idUsuario: string, correo: string) => ({
      token: buildJwt(idUsuario, 3600),
      expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario, nombre: correo, correo, ranchos: []
    });
    const a = loginResponse(USER_A, 'a@farmbovi.test');
    const b = loginResponse(USER_B, 'b@farmbovi.test');
    vi.spyOn(authApi, 'login').mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    vi.spyOn(ranchesApi, 'list').mockResolvedValue([]);
    const { session } = await AuthService.login(a.correo, 'ClaveA123!');
    await OfflineUnlockService.enrollPinForOnlineSession(session, '482913');
    setOnline(false);
    AuthService.logout({ skipServerCall: true });
    expect((await AuthService.unlockOfflineWithPin('482913', USER_A)).unlocked).toBe(true);

    setOnline(true);
    let settleOld!: () => void;
    const revalidation = vi.spyOn(authApi, 'revalidate').mockImplementation(() => new Promise((resolve, reject) => {
      settleOld = () => {
        if (transition === 'cambio de cuenta') {
          reject(new ApiError('Sesión anterior denegada', 401));
        } else {
          resolve({
            autorizado: true, permitirSincronizacion: true, estadoSesion: 'Activa', estadoDispositivo: 'Activo',
            idUsuario: USER_A, nombre: a.nombre, correo: a.correo, expiraEn: a.expiraEn, ranchos: [],
            idSesion: 'sesion-a', idDispositivoUsuario: 'usuario-dispositivo-a', idDispositivo: 'dispositivo-a',
            ranchosRevocados: [], fechaServidorUtc: new Date().toISOString()
          });
        }
      };
    }));
    const pending = AuthService.revalidateOfflineSessionOnline();
    expect(revalidation).toHaveBeenCalledOnce();
    if (transition === 'cambio de cuenta') {
      await AuthService.login(b.correo, 'ClaveB123!');
    } else {
      AuthService.logout({ skipServerCall: true });
    }
    settleOld();

    expect(await pending).toBe(false);
    expect(AuthService.needsOnlineRevalidation()).toBe(false);
    if (transition === 'cambio de cuenta') {
      expect(AuthService.getSnapshot()?.idUsuario).toBe(USER_B);
      expect(AuthTokenStore.getAccessToken()).toBe(b.token);
      expect(DatabaseManager.getActiveUserId()).toBe(USER_B);
    } else {
      expect(AuthService.getSnapshot()).toBeNull();
      expect(AuthTokenStore.getAccessToken()).toBeNull();
      expect(DatabaseManager.isLocked()).toBe(true);
    }
  });

  it('conserva el bloqueo ante una recarga con metadatos anteriores y lo borra tras un PIN válido', async () => {
    const response = {
      token: buildJwt(USER_A, 3600), expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A, nombre: 'Usuario A', correo: 'a@farmbovi.test', ranchos: []
    };
    vi.spyOn(authApi, 'login').mockResolvedValue(response);
    vi.spyOn(ranchesApi, 'list').mockResolvedValue([]);
    const { session } = await AuthService.login(response.correo, 'ClaveA123!');
    await OfflineUnlockService.enrollPinForOnlineSession(session, '482913');
    const cached = window.localStorage.getItem(PERSISTED_SESSION_META_KEY)!;
    const getSession = vi.spyOn(authApi, 'getSession').mockResolvedValue(response);

    const lockInProgress = AuthService.lockNativeSession();
    expect(DatabaseManager.isLocked()).toBe(true);
    expect(OfflineUnlockService.getActiveDataKey(USER_A)).toBeNull();
    window.localStorage.setItem(PERSISTED_SESSION_META_KEY, cached);
    expect(await AuthService.bootstrapSession()).toBeNull();
    await lockInProgress;
    expect(getSession).not.toHaveBeenCalled();
    expect(await OfflineUnlockService.isLocalSessionLocked(USER_A)).toBe(true);
    expect(AuthService.getSnapshot()).toBeNull();
    expect(() => db.outbox.toArray()).toThrow(/bloqueada/i);

    setOnline(false);
    expect((await AuthService.unlockOfflineWithPin('482913', USER_A)).unlocked).toBe(true);
    expect(await OfflineUnlockService.isLocalSessionLocked(USER_A)).toBe(false);
    expect(DatabaseManager.getActiveUserId()).toBe(USER_A);
  });

  it('una configuración de PIN demorada no reabre la base anterior al cambiar de cuenta', async () => {
    const response = (idUsuario: string) => ({
      token: buildJwt(idUsuario, 3600), expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario, nombre: 'Usuario sintético', correo: `${idUsuario}@farmbovi.test`, ranchos: []
    });
    const a = response(USER_A);
    const b = response(USER_B);
    vi.spyOn(authApi, 'login').mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    vi.spyOn(ranchesApi, 'list').mockResolvedValue([]);
    const { session } = await AuthService.login(a.correo, 'ClaveA123!');
    let finishDevice!: (id: string) => void;
    vi.spyOn(OfflineUnlockService, 'getDeviceId').mockImplementationOnce(() =>
      new Promise((resolve) => { finishDevice = resolve; })
    );

    const configuring = OfflineUnlockService.enrollPinForOnlineSession(session, '482913');
    const rejected = expect(configuring).rejects.toThrow(/bloqueada/i);
    await AuthService.login(b.correo, 'ClaveB123!');
    finishDevice('test-device');
    await rejected;
    expect(DatabaseManager.getActiveUserId()).toBe(USER_B);
    expect(AuthService.getSnapshot()?.idUsuario).toBe(USER_B);
    expect(await securityVaultDb.accounts.get(USER_A)).toBeUndefined();
    expect(OfflineUnlockService.getActiveDataKey(USER_A)).toBeNull();
  });

  it('al recuperar el foco evalúa la inactividad sin renovar el plazo de la sesión', async () => {
    const response = {
      token: buildJwt(USER_A, 3600), expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A, nombre: 'Usuario A', correo: 'a@farmbovi.test', ranchos: []
    };
    vi.spyOn(authApi, 'login').mockResolvedValue(response);
    vi.spyOn(ranchesApi, 'list').mockResolvedValue([]);
    const { session } = await AuthService.login(response.correo, 'ClaveA123!');
    await OfflineUnlockService.enrollPinForOnlineSession(session, '482913', { inactivityTimeoutMinutes: 1 });

    InactivityLockService.start();
    const startedAt = InactivityLockService.getLastActivityAtMs();
    const clock = vi.spyOn(Date, 'now');
    clock.mockReturnValue(startedAt + 59_000);
    window.dispatchEvent(new Event('focus'));
    expect(AuthService.getSnapshot()?.idUsuario).toBe(USER_A);
    expect(InactivityLockService.getLastActivityAtMs()).toBe(startedAt);
    InactivityLockService.stop();
    InactivityLockService.start();
    expect(InactivityLockService.getLastActivityAtMs()).toBe(startedAt);
    clock.mockReturnValue(startedAt + 61_000);
    window.dispatchEvent(new Event('focus'));

    expect(AuthService.getSnapshot()).toBeNull();
    expect(DatabaseManager.isLocked()).toBe(true);
    await vi.waitFor(async () => expect(await securityVaultDb.meta.get(`locked_session:${USER_A}`)).toBeDefined());
    clock.mockRestore();
  });

  it('mantiene el desbloqueo por PIN durante la instancia instalada hasta un bloqueo explícito', async () => {
    const response = {
      token: buildJwt(USER_A, 3600), expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A, nombre: 'Usuario A', correo: 'a@farmbovi.test', ranchos: []
    };
    vi.spyOn(authApi, 'login').mockResolvedValue(response);
    vi.spyOn(ranchesApi, 'list').mockResolvedValue([]);
    const { session } = await AuthService.login(response.correo, 'ClaveA123!');
    await OfflineUnlockService.enrollPinForOnlineSession(session, '482913', { inactivityTimeoutMinutes: 1 });
    await AuthService.lockNativeSession();
    setOnline(false);
    expect((await AuthService.unlockOfflineWithPin('482913', USER_A)).unlocked).toBe(true);

    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(display-mode: standalone)' }));
    try {
      expect(await InactivityLockService.checkInactivity(Date.now() + 3_600_000)).toBe(false);
      expect(AuthService.getSnapshot()?.idUsuario).toBe(USER_A);
      expect(DatabaseManager.isLocked()).toBe(false);
      await AuthService.lockNativeSession();
      expect(DatabaseManager.isLocked()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('recupera desde el PIN la misma clave tras perder el anillo sin modificar el Outbox', async () => {
    const now = new Date().toISOString();
    const response = {
      token: buildJwt(USER_A, 3600), expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A, nombre: 'Usuario A', correo: 'a@farmbovi.test',
      ranchos: [{ idRancho: RANCH_SHARED, nombre: 'Rancho A', rol: 'Propietario' }]
    };
    vi.spyOn(authApi, 'login').mockResolvedValue(response);
    vi.spyOn(ranchesApi, 'list').mockResolvedValue([{
      idRancho: RANCH_SHARED, nombre: 'Rancho A', ubicacionGeneral: 'Norte', estado: 'Activo',
      creadoEn: now, eliminadoEn: null, versionRegistro: 1
    }]);
    const { session } = await AuthService.login(response.correo, 'ClaveA123!');
    await OfflineUnlockService.enrollPinForOnlineSession(session, '482913');
    const originalKey = await exportAccountDataKey(DatabaseManager.getDataKey(USER_A)!);
    const originalEnvelope = await securityVaultDb.domainKeys.get(USER_A);
    await LotRepository.create({ ranchId: RANCH_SHARED, nombre: 'Pendiente preservado', capacidad: 2, estado: 'Activo' });
    const before = await db.outbox.toArray();
    expect(before).toHaveLength(1);
    await AuthService.lockNativeSession();

    const opens = vi.spyOn(authApi, 'openLocalStorageKey').mockImplementation(async (id, input) => {
      expect(id).toBe(USER_A);
      if (input.envelope) {
        expect(input.envelope).toBe(originalEnvelope?.envelope);
        throw new ApiError('El anillo no abre el sobre', 400, { errorCode: 'LOCAL_STORAGE_ENVELOPE_UNAVAILABLE' });
      }
      expect(input.dataKey).toBe(originalKey);
      return { envelope: 'recuperado-por-el-anillo', dataKey: input.dataKey! };
    });
    opens.mockClear();

    await expect(AuthService.login(response.correo, 'ClaveA123!')).rejects.toMatchObject({
      name: 'LocalStorageKeyRecoveryError'
    });
    expect(AuthService.getSnapshot()).toBeNull();
    expect(AuthService.getLocalStorageRecoveryMessage()).toContain('Tus pendientes siguen protegidos.');
    expect(DatabaseManager.isLocked()).toBe(true);
    expect(await securityVaultDb.domainKeys.get(USER_A)).toEqual(originalEnvelope);

    setOnline(false);
    expect((await AuthService.unlockOfflineWithPin('482913', USER_A)).unlocked).toBe(true);
    expect(await db.outbox.toArray()).toEqual(before);
    setOnline(true);
    vi.spyOn(authApi, 'revalidate').mockResolvedValue({
      autorizado: true, permitirSincronizacion: true, idUsuario: USER_A,
      nombre: response.nombre, correo: response.correo, estadoSesion: 'Activa', estadoDispositivo: 'Activo',
      idSesion: '33333333-3333-4333-8333-333333333333', idDispositivoUsuario: '44444444-4444-4444-8444-444444444444',
      idDispositivo: 'fixture-recovery', ranchos: response.ranchos, ranchosRevocados: [], fechaServidorUtc: now
    });
    expect(await AuthService.revalidateOfflineSessionOnline()).toBe(true);
    expect(opens.mock.calls.map((call) => Object.keys(call[1]))).toEqual([['envelope'], ['envelope'], ['dataKey']]);
    expect(await securityVaultDb.domainKeys.get(USER_A)).toEqual({ userId: USER_A, envelope: 'recuperado-por-el-anillo' });
    expect(await db.outbox.toArray()).toEqual(before);
  });

  it('3. Reapertura offline rechaza cuentas no autorizadas y aplica caducidad de credenciales offline', async () => {
    // Cuenta nunca enrolada en este dispositivo -> rechazada
    setOnline(false);
    const unknownUnlock = await OfflineUnlockService.unlockWithPin('482913', USER_B);
    expect(unknownUnlock.unlocked).toBe(false);
    expect(unknownUnlock.errorCode).toBe('NO_ACCOUNT');

    // Enrolar Usuario A y simular expiración del TTL offline
    setOnline(true);
    const sessionA = {
      token: buildJwt(USER_A, 3600),
      authMode: 'bearer' as const,
      expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A,
      nombre: 'Usuario A',
      correo: 'a@farmbovi.test',
      ranchos: [{ idRancho: RANCH_SHARED, nombre: 'Rancho A', rol: 'Propietario' }]
    };
    await OfflineUnlockService.initialize(true);
    DatabaseManager.activateForUser(USER_A);
    await OfflineUnlockService.enrollPinForOnlineSession(sessionA, '739152', {
      offlineTtlHours: 1
    });

    const vaultRecord = await securityVaultDb.accounts.get(USER_A);
    expect(vaultRecord).toBeDefined();
    await securityVaultDb.accounts.put({
      ...vaultRecord!,
      offlineExpiresAtUtc: new Date(Date.now() - 60_000).toISOString()
    });

    setOnline(false);
    const expiredUnlock = await OfflineUnlockService.unlockWithPin('739152', USER_A);
    expect(expiredUnlock.unlocked).toBe(false);
    expect(expiredUnlock.errorCode).toBe('EXPIRED');
    expect(expiredUnlock.requiresOnlineRevalidation).toBe(true);
  });

  it('4. Token JWT expirado: renueva automáticamente con refresh token válido y cierra sesión sin borrar Outbox si no puede renovar', async () => {
    const expiredJwt = buildJwt(USER_A, -120);
    const freshJwt = buildJwt(USER_A, 3600);
    const meta = {
      expiraEn: new Date(Date.now() - 120_000).toISOString(),
      idUsuario: USER_A,
      nombre: 'Usuario A',
      correo: 'a@farmbovi.test',
      ranchos: [{ idRancho: RANCH_SHARED, nombre: 'Rancho A', rol: 'Propietario' }],
      fotoPerfilUrl: null
    };

    // Escenario A: JWT expirado + refresh token válido -> renueva automáticamente
    AuthTokenStore.setAccessToken(expiredJwt);
    AuthTokenStore.setRefreshToken('valid-refresh-token-1234567890123456');
    window.sessionStorage.setItem('farmbovi_session_user', JSON.stringify({ ...meta, token: '' }));
    window.localStorage.setItem(PERSISTED_SESSION_META_KEY, JSON.stringify(meta));

    const refreshSpy = vi.spyOn(authApi, 'refresh').mockResolvedValueOnce({
      token: freshJwt,
      refreshToken: 'rotated-refresh-token-12345678901234',
      expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A,
      nombre: 'Usuario A',
      correo: 'a@farmbovi.test',
      ranchos: [{ idRancho: RANCH_SHARED, nombre: 'Rancho A', rol: 'Propietario' }]
    });
    vi.spyOn(authApi, 'getSession').mockResolvedValueOnce({
      expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A,
      nombre: 'Usuario A',
      correo: 'a@farmbovi.test',
      ranchos: [{ idRancho: RANCH_SHARED, nombre: 'Rancho A', rol: 'Propietario' }]
    });

    const restored = await AuthService.bootstrapSession();
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(restored).toMatchObject({ idUsuario: USER_A, authMode: 'bearer', token: freshJwt });
    expect(AuthTokenStore.getAccessToken()).toBe(freshJwt);

    // Escenario B: JWT expirado sin refresh token -> cierra sesión pero conserva Outbox pendiente
    await LotRepository.create({
      ranchId: RANCH_SHARED,
      nombre: 'Lote Antes Expirar',
      capacidad: 20,
      estado: 'Activo'
    });
    AuthTokenStore.setAccessToken(expiredJwt);
    AuthTokenStore.clearRefreshToken();
    window.localStorage.setItem(PERSISTED_SESSION_META_KEY, JSON.stringify(meta));

    const expiredBootstrap = await AuthService.bootstrapSession();
    expect(expiredBootstrap).toBeNull();
    expect(AuthTokenStore.getAccessToken()).toBeNull();
    expect((await db.outbox.toArray()).length).toBe(1);
  });

  it('5. Pérdida de membresía sobre un rancho al recuperar conectividad: marca operaciones del rancho revocado como FORBIDDEN sin borrar datos', async () => {
    const jwtA = buildJwt(USER_A, 3600);
    const now = new Date().toISOString();

    vi.spyOn(authApi, 'login').mockResolvedValueOnce({
      token: jwtA,
      expiraEn: new Date(Date.now() + 3600_000).toISOString(),
      idUsuario: USER_A,
      nombre: 'Usuario A',
      correo: 'a@farmbovi.test',
      ranchos: [
        { idRancho: RANCH_SHARED, nombre: 'Rancho Vigente', rol: 'Propietario' },
        { idRancho: RANCH_REVOKED, nombre: 'Rancho Revocado', rol: 'Operador' }
      ]
    });
    vi.spyOn(ranchesApi, 'list').mockResolvedValue([
      {
        idRancho: RANCH_SHARED,
        nombre: 'Rancho Vigente',
        ubicacionGeneral: 'Norte',
        estado: 'Activo',
        creadoEn: now,
        eliminadoEn: null,
        versionRegistro: 1
      },
      {
        idRancho: RANCH_REVOKED,
        nombre: 'Rancho Revocado',
        ubicacionGeneral: 'Sur',
        estado: 'Activo',
        creadoEn: now,
        eliminadoEn: null,
        versionRegistro: 1
      }
    ]);

    const { session } = await AuthService.login('a@farmbovi.test', 'ClaveA123!');
    await OfflineUnlockService.initialize(true);
    await OfflineUnlockService.enrollPinForOnlineSession(session, '591824', {
      offlineTtlHours: 24
    });
    await AuthService.lockNativeSession();

    // Desbloqueo offline y creación de 1 operación en rancho vigente y 1 en rancho que luego será revocado
    setOnline(false);
    await AuthService.unlockOfflineWithPin('591824', USER_A);
    const opActiveLot = await LotRepository.create({
      ranchId: RANCH_SHARED,
      nombre: 'Lote En Rancho Vigente',
      capacidad: 50,
      estado: 'Activo'
    });
    const opRevokedLot = await LotRepository.create({
      ranchId: RANCH_REVOKED,
      nombre: 'Lote En Rancho Revocado',
      capacidad: 25,
      estado: 'Activo'
    });

    // Recupera conectividad y el backend revoca la membresía sobre RANCH_REVOKED
    setOnline(true);
    AuthTokenStore.setAccessToken(jwtA);
    vi.spyOn(authApi, 'revalidate').mockResolvedValueOnce({
      autorizado: true,
      permitirSincronizacion: true,
      idUsuario: USER_A,
      nombre: 'Usuario A',
      correo: 'a@farmbovi.test',
      idSesion: '33333333-3333-4333-8333-333333333333',
      idDispositivoUsuario: '44444444-4444-4444-8444-444444444444',
      idDispositivo: 'pwa-web-device-test',
      estadoSesion: 'Activa',
      estadoDispositivo: 'Activo',
      ranchos: [{ idRancho: RANCH_SHARED, nombre: 'Rancho Vigente', rol: 'Propietario' }],
      ranchosRevocados: [RANCH_REVOKED],
      fechaServidorUtc: new Date().toISOString()
    });

    const revalidated = await AuthService.revalidateOfflineSessionOnline();
    expect(revalidated).toBe(true);

    const allOps = await OutboxRepository.getUnconfirmedOrdered();
    const revokedOp = allOps.find((o) => o.idEntidad === opRevokedLot.id);
    const activeOp = allOps.find((o) => o.idEntidad === opActiveLot.id);

    // La operación del rancho revocado se conserva marcada FORBIDDEN (403) y nunca se elimina
    expect(revokedOp).toBeDefined();
    expect(revokedOp?.estado).toBe('failed');
    expect(revokedOp?.categoriaError).toBe('FORBIDDEN');
    expect(revokedOp?.ultimoCodigoHttp).toBe(403);
    expect(revokedOp?.requiereIntervencion).toBe(true);
    expect(await db.lots.get(opRevokedLot.id)).toBeDefined();

    // La operación del rancho vigente sigue lista para sincronizarse
    expect(activeOp?.estado).toBe('pending');
    expect(await db.ranches.get(RANCH_REVOKED)).toBeUndefined();
  });

  it('6. Sanitización de logs redacta tokens JWT, encabezados Bearer y secretos', () => {
    const sampleJwt = buildJwt(USER_A, 3600);
    const raw = `Error enviando Authorization: Bearer ${sampleJwt} payload={"password":"MiClave123!","refreshToken":"abc1234567890"}`;
    const redacted = redactSensitiveText(raw);

    expect(redacted).not.toContain(sampleJwt);
    expect(redacted).not.toContain('MiClave123!');
    expect(redacted).not.toContain('abc1234567890');
    expect(redacted).toContain('Bearer [REDACTED]');

    const sanitizedErr = sanitizeErrorForLog(new Error(`Fallo con token ${sampleJwt}`));
    expect(sanitizedErr).not.toContain(sampleJwt);
    expect(sanitizedErr).toContain('[JWT_REDACTED]');
  });
});
