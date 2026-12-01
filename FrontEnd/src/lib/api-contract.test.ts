import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiRequest, authApi, BACKEND_ROUTES } from './api';
import { SyncHttpClient } from '../services/sync/sync-http.client';
import {
  validateOperationStatusResponse,
  validateSyncOperationResult
} from '../services/sync/sync-response.validator';

describe('API Contract Unification v1 (Frontend <-> Backend)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('expone una tabla de rutas oficiales alineada 1:1 con los controladores del Backend', () => {
    expect(BACKEND_ROUTES).toEqual({
      AUTH_LOGIN: '/auth/login',
      AUTH_REGISTER: '/auth/register',
      AUTH_SESSION: '/auth/session',
      AUTH_LOCAL_STORAGE_KEY: '/auth/local-storage-key',
      AUTH_REFRESH: '/auth/refresh',
      AUTH_REVALIDATE: '/auth/revalidate',
      AUTH_SESSIONS: '/auth/sessions',
      AUTH_DEVICES_REGISTER: '/auth/devices/register',
      AUTH_SECURITY_EVENTS: '/auth/security-events',
      AUTH_LOGOUT: '/auth/logout',
      MEDIA: '/media',
      BOVISCALE: '/boviscale',
      ANIMALES: '/animales',
      GENEALOGIA: '/genealogia',
      LOTES: '/lotes',
      RANCHOS: '/ranchos',
      MOVIMIENTOS: '/movimientos-animales',
      ALIMENTACION: '/alimentacion',
      EVENTOS_SANITARIOS: '/eventos-sanitarios',
      EVENTOS_REPRODUCTIVOS: '/eventos-reproductivos',
      TRATAMIENTOS: '/tratamientos',
      RECORDATORIOS: '/recordatorios',
      USUARIOS: '/usuarios',
      USUARIO_RANCHOS: '/usuario-ranchos',
      SYNC_PUSH: '/sync/operaciones',
      SYNC_PULL: '/sync/cambios',
      SYNC_AUDIT: '/sync/auditoria'
    });
  });

  it('envía únicamente el parámetro canónico idRancho y cursorOpaco en SyncHttpClient.fetchChanges (sin alias ranchId ni cursor)', async () => {
    let capturedUrl = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      capturedUrl = typeof input === 'string' ? input : input.toString();
      return new Response(
        JSON.stringify({
          entidad: 'cattle',
          cambios: [],
          siguienteCursorOpaco: 'eyJvY3VycmlvRW4iOiIyMDI2LTExLTI5VDAwOjAwOjAwWiJ9',
          hayMasPaginas: false,
          fechaServidor: '2026-11-29T00:00:00Z'
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Contract-Version': '1.0'
          }
        }
      );
    });

    const ranchId = '11111111-1111-4111-8111-111111111111';
    const cursor = 'cursor-opaco-base64url';

    await SyncHttpClient.fetchChanges({
      entidad: 'cattle',
      ranchId,
      cursorOpaco: cursor,
      limite: 50
    });

    const parsed = new URL(capturedUrl, 'http://localhost');
    expect(parsed.pathname).toBe('/api/sync/cambios');
    expect(parsed.searchParams.get('entidad')).toBe('cattle');
    expect(parsed.searchParams.get('idRancho')).toBe(ranchId);
    expect(parsed.searchParams.get('cursorOpaco')).toBe(cursor);
    expect(parsed.searchParams.get('limite')).toBe('50');
    expect(parsed.searchParams.has('ranchId')).toBe(false);
    expect(parsed.searchParams.has('cursor')).toBe(false);
  });

  it('usa la ruta oficial única POST /api/auth/sessions/{idSesion}/revoke al revocar sesiones', async () => {
    let capturedUrl = '';
    let capturedMethod = '';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      capturedUrl = typeof input === 'string' ? input : input.toString();
      capturedMethod = init?.method ?? 'GET';
      return new Response(
        JSON.stringify({
          mensaje: 'Sesión revocada correctamente.',
          idSesion: '22222222-2222-4222-8222-222222222222'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    await authApi.revokeSession('22222222-2222-4222-8222-222222222222');

    expect(capturedMethod).toBe('POST');
    expect(capturedUrl).toBe('/api/auth/sessions/22222222-2222-4222-8222-222222222222/revoke');
  });

  it('interpreta respuestas RFC 7807 ProblemDetails y ValidationProblemDetails priorizando detail, errors y errorCode', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          type: 'https://tools.ietf.org/html/rfc9110#section-15.5.2',
          title: 'No autorizado.',
          status: 401,
          detail: 'Correo o contraseña incorrectos.',
          errorCode: 'AUTH_INVALID_CREDENTIALS'
        }),
        {
          status: 401,
          headers: { 'Content-Type': 'application/problem+json' }
        }
      )
    );

    await expect(
      apiRequest('/auth/login', {
        method: 'POST',
        body: { correo: 'a@b.test', contrasena: 'wrongpassword' }
      })
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ApiError);
      const apiErr = error as ApiError;
      expect(apiErr.status).toBe(401);
      expect(apiErr.message).toBe('Correo o contraseña incorrectos.');
      expect(apiErr.errorCode).toBe('AUTH_INVALID_CREDENTIALS');
      expect(apiErr.isAuthError).toBe(true);
      return true;
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          title: 'Error de validación.',
          status: 400,
          errors: {
            idRancho: ['El identificador del rancho (idRancho) es obligatorio.']
          }
        }),
        {
          status: 400,
          headers: { 'Content-Type': 'application/problem+json' }
        }
      )
    );

    await expect(
      apiRequest('/animales', { method: 'POST', body: {} })
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ApiError);
      const apiErr = error as ApiError;
      expect(apiErr.status).toBe(400);
      expect(apiErr.message).toContain('idRancho');
      expect(apiErr.isValidationError).toBe(true);
      return true;
    });
  });

  it('exige los campos canónicos version, ocurrioEn y datos en OperacionSyncResponse y EstadoOperacionSyncResponse (rechaza alias obsoletos)', () => {
    const opId = '33333333-3333-4333-8333-333333333333';
    const recordId = '44444444-4444-4444-8444-444444444444';

    // Respuesta canónica oficial -> válida
    const validPush = validateSyncOperationResult(
      {
        idOperacion: opId,
        entidad: 'Animal',
        idRegistro: recordId,
        operacion: 'Crear',
        version: 1,
        idCambio: '55555555-5555-4555-8555-555555555555',
        ocurrioEn: '2026-11-29T00:00:00Z',
        duplicadoIgnorado: false,
        datos: { idAnimal: recordId, arete: 'MX-01' }
      },
      opId,
      recordId
    );
    expect(validPush.valid).toBe(true);

    // Respuesta solo con alias obsoleto versionResultante (sin version) -> rechazada
    const obsoletePush = validateSyncOperationResult(
      {
        idOperacion: opId,
        entidad: 'Animal',
        idRegistro: recordId,
        operacion: 'Crear',
        versionResultante: 1,
        duplicadoIgnorado: false
      },
      opId,
      recordId
    );
    expect(obsoletePush.valid).toBe(false);

    // Reconciliación canónica oficial -> válida
    const validReconcile = validateOperationStatusResponse(
      {
        idOperacion: opId,
        estado: 'applied',
        aplicada: true,
        entidad: 'Animal',
        idRegistro: recordId,
        operacion: 'Crear',
        version: 2,
        idCambio: '66666666-6666-4666-8666-666666666666',
        idRancho: '11111111-1111-4111-8111-111111111111',
        aplicadoEn: '2026-11-29T00:00:00Z',
        eliminado: false,
        datos: { idAnimal: recordId, arete: 'MX-01' },
        consultadoEn: '2026-11-29T00:01:00Z'
      },
      opId,
      recordId
    );
    expect(validReconcile.valid).toBe(true);

    // Reconciliación solo con alias obsoleto versionResultante -> rechazada
    const obsoleteReconcile = validateOperationStatusResponse(
      {
        idOperacion: opId,
        estado: 'applied',
        aplicada: true,
        entidad: 'Animal',
        idRegistro: recordId,
        versionResultante: 2
      },
      opId,
      recordId
    );
    expect(obsoleteReconcile.valid).toBe(false);
  });
});
