import { mockLocalStorageKeyApi } from '../test/mock-local-storage-key';
import { getOnlineDomainKey } from '../lib/security/domain-data-key';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  PERSISTED_SESSION_META_KEY,
  apiFetchBlob,
  apiProbeEndpoint,
  apiRequest,
  hasActiveAuthSession,
  notifyAuthenticatedSessionEstablished,
  registerUnauthorizedHandler
} from '../lib/api';
import {
  AuthTokenStore,
  detectClientRuntime,
  getApiCredentialsMode
} from '../lib/auth-storage';
import { generateUuid } from '../lib/uuid';
import { DatabaseManager, db } from '../lib/database/db';
import { AuthService } from './auth.service';
import { ConnectivityService } from './connectivity.service';
import { RanchService } from './ranch.service';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const RANCH_A = '22222222-2222-4222-8222-222222222222';
const RANCH_B = '33333333-3333-4333-8333-333333333333';
const RANCH_FOREIGN = '44444444-4444-4444-8444-444444444444';

function buildUnsignedTestJwt(expOffsetSeconds: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const exp = Math.floor(Date.now() / 1000) + expOffsetSeconds;
  const payload = btoa(JSON.stringify({ sub: USER_ID, exp }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${header}.${payload}.signature`;
}

describe('Autenticación JWT unificada y compatibilidad multiplataforma (Desktop, Móvil y PWA)', () => {
  const originalUserAgent = navigator.userAgent;

  beforeEach(async () => {
    vi.restoreAllMocks();
    mockLocalStorageKeyApi();
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: originalUserAgent
    });
    window.sessionStorage.clear();
    window.localStorage.clear();
    AuthService.logout({ skipServerCall: true });
    const active = DatabaseManager.activateForUser(USER_ID, await getOnlineDomainKey(USER_ID));
    await active.protectExistingRows();
    await Promise.all([
      db.ranches.clear(),
      db.cattle.clear(),
      db.outbox.clear(),
      db.syncConflicts.clear()
    ]);
  });

  afterEach(() => {
    registerUnauthorizedHandler(() => {
      if (AuthService.getSnapshot()) {
        AuthService.logout({ skipServerCall: true });
      }
    });
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: originalUserAgent
    });
  });

  it('reserva credenciales para la API configurada y descarga imágenes públicas sin identidad', async () => {
    const jwt = buildUnsignedTestJwt(3600);
    AuthTokenStore.setAccessToken(jwt);
    const onUnauthorized = vi.fn();
    registerUnauthorizedHandler(onUnauthorized);
    const external = 'https://imagenes.example/ganado.png';
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(new Blob(['foto'], { type: 'image/png' })))
      .mockResolvedValueOnce(new Response('[]', { headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));

    await expect(apiRequest(external)).rejects.toThrow(/origen/);
    await expect(apiProbeEndpoint(external)).rejects.toThrow(/origen/);
    expect(fetchSpy).not.toHaveBeenCalled();

    const blob = await apiFetchBlob(external, {
      headers: { 'authorization': 'Bearer credencial-de-prueba', Accept: 'image/*' }
    });
    expect(blob.size).toBeGreaterThan(0);
    expect(fetchSpy).toHaveBeenNthCalledWith(1, external, expect.objectContaining({
      credentials: 'omit', redirect: 'follow', headers: { Accept: 'image/*' }
    }));

    await apiRequest('/animales');
    expect(fetchSpy).toHaveBeenNthCalledWith(2, '/api/animales', expect.objectContaining({
      credentials: 'include', redirect: 'error', headers: expect.objectContaining({ Authorization: `Bearer ${jwt}` })
    }));
    await expect(apiFetchBlob(external)).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('consulta la salud de la API sin depender del inventario ni de la sesión', async () => {
    AuthTokenStore.setAccessToken(buildUnsignedTestJwt(3600));
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Healthy', { headers: { 'Content-Type': 'text/plain' } }))
      .mockImplementation(async () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }));

    await expect(ConnectivityService.checkBackendAvailability()).resolves.toMatchObject({
      isOnline: true, backendReachable: true, checkedEndpoint: '/api/health', httpStatus: 200
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(1, '/api/health', expect.objectContaining({
      credentials: 'omit', headers: { Accept: 'text/plain' }, cache: 'no-store'
    }));
    await expect(ConnectivityService.checkBackendAvailability()).resolves.toMatchObject({
      isOnline: false, backendReachable: false
    });
  });

  it('renueva una sola vez la descarga protegida rechazada con 401', async () => {
    const original = buildUnsignedTestJwt(1800);
    const renewed = buildUnsignedTestJwt(3600);
    AuthTokenStore.setAccessToken(original);
    AuthTokenStore.setRefreshToken('refresh-simulado-descarga');
    const protectedUrl = '/api/media/archivos/12345/contenido';
    const authHeadersSeen: Array<string | null> = [];
    let refreshRequests = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).endsWith('/auth/refresh')) {
        refreshRequests++;
        return new Response(JSON.stringify({
          token: renewed,
          refreshToken: 'refresh-simulado-descarga-rotado',
          expiraEn: new Date(Date.now() + 3600_000).toISOString(),
          idUsuario: USER_ID,
          nombre: 'Productor Demo',
          ranchos: []
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      expect(input).toBe(protectedUrl);
      const authorization = new Headers(init?.headers).get('Authorization');
      authHeadersSeen.push(authorization);
      return authorization === `Bearer ${renewed}`
        ? new Response('foto', { headers: { 'Content-Type': 'image/png' } })
        : new Response(null, { status: 401 });
    });

    const blob = await apiFetchBlob(protectedUrl);
    expect(blob.type).toBe('image/png');
    expect(refreshRequests).toBe(1);
    expect(authHeadersSeen).toEqual([`Bearer ${original}`, `Bearer ${renewed}`]);
  });

  it('conserva el refresh token tras un 429, coordina solicitudes concurrentes y respeta Retry-After', async () => {
    const expired = buildUnsignedTestJwt(-120);
    const fresh = buildUnsignedTestJwt(3600);
    const refresh = 'refresh-simulado-para-limites';
    AuthTokenStore.setAccessToken(expired);
    AuthTokenStore.setRefreshToken(refresh);
    const onUnauthorized = vi.fn();
    registerUnauthorizedHandler(onUnauthorized);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let refreshRequests = 0;
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input).endsWith('/auth/refresh')) {
          expect(JSON.parse(String(init?.body))).toMatchObject({ refreshToken: refresh });
          if (++refreshRequests === 1) {
            return new Response(JSON.stringify({ errorCode: 'RATE_LIMIT_EXCEEDED' }), {
              status: 429,
              headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '30' }
            });
          }
          return new Response(JSON.stringify({
            token: fresh,
            refreshToken: 'refresh-simulado-rotado',
            expiraEn: new Date(Date.now() + 3600_000).toISOString(),
            idUsuario: USER_ID,
            nombre: 'Productor Demo',
            ranchos: []
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${fresh}`);
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      });

      await Promise.all([
        expect(apiRequest('/animales')).rejects.toMatchObject({ status: 429, retryAfterMs: 30_000 }),
        expect(AuthService.tryRefreshSession()).rejects.toMatchObject({ status: 429 })
      ]);
      expect(refreshRequests).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(AuthTokenStore.getRefreshToken()).toBe(refresh);
      expect(onUnauthorized).not.toHaveBeenCalled();

      vi.setSystemTime(Date.now() + 10_000);
      await expect(apiRequest('/animales')).rejects.toMatchObject({ status: 429, retryAfterMs: 20_000 });
      expect(refreshRequests).toBe(1);

      vi.setSystemTime(Date.now() + 20_001);
      await expect(apiRequest('/animales')).resolves.toMatchObject({ status: 200, data: [] });
      expect(refreshRequests).toBe(2);
      expect(AuthTokenStore.getRefreshToken()).toBe('refresh-simulado-rotado');
      expect(onUnauthorized).not.toHaveBeenCalled();
    } finally {
      AuthService.logout({ skipServerCall: true });
      vi.useRealTimers();
    }
  });

  it('al reabrir con renovación limitada espera el plazo y recupera la sesión', async () => {
    AuthTokenStore.setRefreshToken('refresh-simulado-apertura');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const refreshedToken = buildUnsignedTestJwt(3600);
      const refreshResponses = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ errorCode: 'RATE_LIMIT_EXCEEDED' }), {
          status: 429,
          headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '5' }
        }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          token: refreshedToken,
          refreshToken: 'refresh-simulado-apertura-rotado',
          expiraEn: new Date(Date.now() + 3600_000).toISOString(),
          idUsuario: USER_ID,
          nombre: 'Productor Demo',
          ranchos: []
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

      expect(await AuthService.bootstrapSession()).toBeNull();
      expect(AuthTokenStore.getRefreshToken()).toBe('refresh-simulado-apertura');
      await vi.advanceTimersByTimeAsync(4_999);
      expect(refreshResponses).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshResponses).toHaveBeenCalledTimes(2);
      // El refresh abre IndexedDB antes de publicar la nueva sesión.
      vi.useRealTimers();
      await vi.waitFor(() => expect(AuthService.getSnapshot()?.idUsuario).toBe(USER_ID));
      expect(AuthService.getSnapshot()?.idUsuario).toBe(USER_ID);
      expect(AuthTokenStore.getAccessToken()).toBe(refreshedToken);
    } finally {
      AuthService.logout({ skipServerCall: true });
      vi.useRealTimers();
    }
  });

  it('login correcto hidrata usuario y rancho activo sin guardar JWT ni contraseñas en localStorage/IndexedDB; login incorrecto devuelve ApiError de autenticación', async () => {
    const validJwt = buildUnsignedTestJwt(3600);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/login')) {
        const parsed = JSON.parse(String(init?.body)) as { contrasena: string };
        if (parsed.contrasena !== 'ClaveValida123') {
          return new Response(
            JSON.stringify({ mensaje: 'Correo o contraseña incorrectos.' }),
            { status: 401, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            token: validJwt,
            expiraEn: new Date(Date.now() + 3600_000).toISOString(),
            idUsuario: USER_ID,
            nombre: 'Productor Demo',
            correo: 'demo@farmbovi.mx',
            ranchos: [
              { idRancho: RANCH_A, nombre: 'Rancho Norte', rol: 'Admin' },
              { idRancho: RANCH_B, nombre: 'Rancho Sur', rol: 'Vaquero' }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/ranchos')) {
        const authHeader = (init?.headers as Record<string, string>)?.Authorization;
        expect(authHeader).toBe(`Bearer ${validJwt}`);
        return new Response(
          JSON.stringify([
            {
              idRancho: RANCH_A,
              nombre: 'Rancho Norte',
              ubicacionGeneral: 'Chihuahua',
              estado: 'Activo',
              creadoEn: new Date().toISOString(),
              versionRegistro: 1
            },
            {
              idRancho: RANCH_B,
              nombre: 'Rancho Sur',
              ubicacionGeneral: 'Sonora',
              estado: 'Activo',
              creadoEn: new Date().toISOString(),
              versionRegistro: 1
            }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    // 1. Login incorrecto -> ApiError category 'authentication' (401)
    await expect(AuthService.login('demo@farmbovi.mx', 'ClaveMala999')).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
      category: 'authentication'
    });
    expect(AuthService.getSnapshot()).toBeNull();

    // 2. Login correcto -> restaura sesión, Bearer y rancho activo
    const result = await AuthService.login('demo@farmbovi.mx', 'ClaveValida123');
    expect(result.hasRanch).toBe(true);
    expect(AuthTokenStore.getAccessToken()).toBe(validJwt);
    expect(AuthService.getActiveRanchId()).toBe(RANCH_A);

    // Política de almacenamiento: jamás guardar token ni contraseña en localStorage
    const persistedMetaRaw = window.localStorage.getItem(PERSISTED_SESSION_META_KEY) ?? '';
    expect(persistedMetaRaw).not.toContain(validJwt);
    expect(persistedMetaRaw).not.toContain('ClaveValida123');
  });

  it('detecta token JWT expirado antes de disparar peticiones protegidas y evita ciclos infinitos ante 401 concurrentes', async () => {
    const expiredJwt = buildUnsignedTestJwt(-120);
    AuthTokenStore.setAccessToken(expiredJwt);
    notifyAuthenticatedSessionEstablished();

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const unauthorizedSpy = vi.fn();
    registerUnauthorizedHandler(unauthorizedSpy);

    // 1. Token expirado localmente -> rechaza con 401 AUTH_TOKEN_EXPIRED sin golpear la red
    await expect(apiRequest('/animales')).rejects.toMatchObject({
      status: 401,
      category: 'authentication',
      errorCode: 'AUTH_TOKEN_EXPIRED'
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(unauthorizedSpy).toHaveBeenCalledTimes(1);
    expect(unauthorizedSpy).toHaveBeenCalledWith('expired');

    // 2. Múltiples 401 concurrentes del servidor -> unauthorizedHandler se ejecuta UNA sola vez por época
    const validJwt = buildUnsignedTestJwt(3600);
    AuthTokenStore.setAccessToken(validJwt);
    notifyAuthenticatedSessionEstablished();
    unauthorizedSpy.mockClear();

    fetchSpy.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            status: 401,
            title: 'No autorizado.',
            detail: 'Token inválido.',
            errorCode: 'AUTH_TOKEN_INVALID'
          }),
          { status: 401, headers: { 'Content-Type': 'application/problem+json' } }
        )
    );

    const results = await Promise.allSettled([
      apiRequest('/animales'),
      apiRequest('/lotes'),
      apiRequest('/ranchos')
    ]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(unauthorizedSpy).toHaveBeenCalledTimes(1);
  });

  it('diferencia errores de autorización (403), validación (400) y conectividad (0) sin cerrar la sesión', async () => {
    const validJwt = buildUnsignedTestJwt(3600);
    AuthTokenStore.setAccessToken(validJwt);
    notifyAuthenticatedSessionEstablished();

    const unauthorizedSpy = vi.fn();
    registerUnauthorizedHandler(unauthorizedSpy);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 403 Forbidden -> autorización, NO dispara logout
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 403,
          title: 'Acceso denegado.',
          detail: 'No tienes permisos sobre el rancho.',
          errorCode: 'AUTH_FORBIDDEN'
        }),
        { status: 403, headers: { 'Content-Type': 'application/problem+json' } }
      )
    );
    await expect(apiRequest(`/animales/${RANCH_FOREIGN}`)).rejects.toMatchObject({
      status: 403,
      category: 'authorization',
      errorCode: 'AUTH_FORBIDDEN'
    });

    // 400 BadRequest -> validación, NO dispara logout
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ title: 'Validación fallida', detail: 'Arete requerido.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/problem+json' }
      })
    );
    await expect(apiRequest('/animales', { method: 'POST', body: {} })).rejects.toMatchObject({
      status: 400,
      category: 'validation'
    });

    // Error de red -> conectividad (status 0), NO dispara logout
    fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(apiRequest('/animales')).rejects.toMatchObject({
      status: 0,
      category: 'connectivity'
    });

    expect(unauthorizedSpy).not.toHaveBeenCalled();
  });

  it('cambio de rancho valida estrictamente contra los ranchos autorizados del usuario', async () => {
    const validJwt = buildUnsignedTestJwt(3600);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/auth/login')) {
        return new Response(
          JSON.stringify({
            token: validJwt,
            expiraEn: new Date(Date.now() + 3600_000).toISOString(),
            idUsuario: USER_ID,
            nombre: 'Multi Rancho',
            correo: 'multi@farmbovi.mx',
            ranchos: [
              { idRancho: RANCH_A, nombre: 'Rancho A', rol: 'Admin' },
              { idRancho: RANCH_B, nombre: 'Rancho B', rol: 'Vaquero' }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify([
          {
            idRancho: RANCH_A,
            nombre: 'Rancho A',
            ubicacionGeneral: 'Norte',
            estado: 'Activo',
            creadoEn: new Date().toISOString(),
            versionRegistro: 1
          },
          {
            idRancho: RANCH_B,
            nombre: 'Rancho B',
            ubicacionGeneral: 'Sur',
            estado: 'Activo',
            creadoEn: new Date().toISOString(),
            versionRegistro: 1
          }
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    await AuthService.login('multi@farmbovi.mx', 'Secreto123');
    expect(AuthService.getActiveRanchId()).toBe(RANCH_A);

    // Cambio a rancho autorizado B -> permitido y persistido
    expect(AuthService.setActiveRanchId(RANCH_B)).toBe(true);
    expect(AuthService.getActiveRanchId()).toBe(RANCH_B);

    // Cambio a rancho no autorizado -> rechazado
    expect(AuthService.setActiveRanchId(RANCH_FOREIGN)).toBe(false);
    expect(AuthService.getActiveRanchId()).toBe(RANCH_B);
  });

  it('navegador móvil: restaura la sesión por cookie tras perder sessionStorage, crea ranchos y descarga binarios autenticados; UUID funciona sin crypto.randomUUID', async () => {
    Object.defineProperty(window.navigator, 'userAgentData', {
      configurable: true,
      value: { platform: 'Android', mobile: true }
    });
    expect(detectClientRuntime()).toBe('mobile-browser');
    expect(getApiCredentialsMode()).toBe('include');

    // Simular reapertura en móvil donde sessionStorage fue vaciado por el SO pero siguen los metadatos
    window.localStorage.setItem(
      PERSISTED_SESSION_META_KEY,
      JSON.stringify({
        expiraEn: new Date(Date.now() + 3600_000).toISOString(),
        idUsuario: USER_ID,
        nombre: 'Usuario Móvil',
        correo: 'movil@farmbovi.mx',
        ranchos: [{ idRancho: RANCH_A, nombre: 'Rancho Móvil', rol: 'Admin' }],
        fotoPerfilUrl: null,
        configuracion: {
          unidadPeso: 'kg',
          diasAvisoAlertas: 7,
          sincronizacionAutomatica: true,
          formatoFecha: 'dd/MM/yyyy',
          ranchoPredeterminadoId: RANCH_A
        }
      })
    );
    window.sessionStorage.clear();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/session')) {
        expect(init?.credentials).toBe('include');
        expect(new Headers(init?.headers).has('Authorization')).toBe(false);
        return new Response(
          JSON.stringify({
            expiraEn: new Date(Date.now() + 3600_000).toISOString(),
            idUsuario: USER_ID,
            nombre: 'Usuario Móvil',
            correo: 'movil@farmbovi.mx',
            ranchos: [{ idRancho: RANCH_A, nombre: 'Rancho Móvil', rol: 'Admin' }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/ranchos') && init?.method === 'POST') {
        expect(init.credentials).toBe('include');
        expect(new Headers(init.headers).has('Authorization')).toBe(false);
        const body = JSON.parse(String(init.body)) as {
          idRancho: string;
          nombre: string;
          ubicacionGeneral: string;
          estado: string;
        };
        return new Response(
          JSON.stringify({
            ...body,
            creadoEn: new Date().toISOString(),
            versionRegistro: 1
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/media/archivos/')) {
        expect(init?.credentials).toBe('include');
        expect(new Headers(init?.headers).has('Authorization')).toBe(false);
        return new Response(new Blob(['img-bytes'], { type: 'image/png' }), { status: 200 });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    const restored = await AuthService.bootstrapSession();
    expect(restored).toMatchObject({ authMode: 'cookie', token: '' });
    expect(AuthTokenStore.getAccessToken()).toBeNull();
    expect(hasActiveAuthSession()).toBe(true);

    // Crear rancho en móvil ahora se sincroniza online en vez de responder "Inicia sesión"
    const ranchResult = await RanchService.create({
      nombre: 'Rancho Campo Móvil',
      ubicacionGeneral: 'Veracruz',
      estado: 'Activo'
    });
    expect(ranchResult.synced).toBe(true);

    // La descarga binaria protegida conserva la sesión de la PWA.
    const blob = await apiFetchBlob('/api/media/archivos/12345/contenido');
    expect(blob.size).toBeGreaterThan(0);
    expect(fetchSpy).toHaveBeenCalled();

    // Generación UUID en HTTP LAN (sin crypto.randomUUID)
    const originalRandomUUID = crypto.randomUUID;
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });
    try {
      const uuid = generateUuid();
      expect(uuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
    } finally {
      Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: originalRandomUUID });
    }
  });

  it('navegador de escritorio envía Authorization: Bearer y credentials: include', async () => {
    Object.defineProperty(window.navigator, 'userAgentData', {
      configurable: true,
      value: { platform: 'Linux', mobile: false }
    });
    expect(detectClientRuntime()).toBe('desktop-browser');
    expect(getApiCredentialsMode()).toBe('include');

    const validJwt = buildUnsignedTestJwt(3600);
    AuthTokenStore.setAccessToken(validJwt);
    notifyAuthenticatedSessionEstablished();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    await apiRequest('/animales');
    const [, init] = fetchSpy.mock.calls[0];
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${validJwt}`);
    expect(init?.credentials).toBe('include');
  });

  it('entorno PWA instalada (standalone) usa Bearer + credentials: include y nunca guarda JWT en localStorage', async () => {
    DatabaseManager.resetToDefaultDatabase();
    expect(getApiCredentialsMode()).toBe('include');

    const pwaJwt = buildUnsignedTestJwt(3600);
    AuthTokenStore.setAccessToken(pwaJwt);
    notifyAuthenticatedSessionEstablished();

    expect(window.sessionStorage.getItem('farmbovi_access_token')).toBe(pwaJwt);
    expect(window.localStorage.getItem('farmbovi_access_token')).toBeNull();
    expect(hasActiveAuthSession()).toBe(true);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    await apiRequest('/ranchos');
    const [, init] = fetchSpy.mock.calls[0];
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${pwaJwt}`);
    expect(init?.credentials).toBe('include');
  });

  it('ApiError expone propiedades de clasificación semántica', () => {
    const authErr = new ApiError('No autorizado', 401, { errorCode: 'AUTH_TOKEN_EXPIRED' });
    expect(authErr.isAuthError).toBe(true);
    expect(authErr.errorCode).toBe('AUTH_TOKEN_EXPIRED');

    const forbidErr = new ApiError('Prohibido', 403, { errorCode: 'AUTH_FORBIDDEN' });
    expect(forbidErr.isForbiddenError).toBe(true);

    const netErr = new ApiError('Sin red', 0);
    expect(netErr.isConnectivityError).toBe(true);

    const valErr = new ApiError('Dato inválido', 422);
    expect(valErr.isValidationError).toBe(true);
  });
});
