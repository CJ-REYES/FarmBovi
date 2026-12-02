import type {
  BackendAnimalDto,
  BackendAnimalPayload,
  BackendLoteDto,
  BackendRanchoDto
} from '../types/cattle';
import type { BackendLotePayload } from '../types/lot';
import type {
  BackendMovimientoAnimalDto,
  HechoHistoricoTrasladoDto,
  BackendMovimientoAnimalPayload,
  TrasladoAnimalRanchoPayload,
  TrasladoLoteRanchoPayload,
  TrasladoRanchoResultDto
} from '../types/movement';
import type {
  BackendAlimentacionDto,
  BackendAlimentacionPayload
} from '../types/feeding';
import type {
  BackendEventoSanitarioDto,
  BackendEventoSanitarioPayload,
  BackendTratamientoDto,
  BackendTratamientoPayload
} from '../types/health';
import type {
  BackendRecordatorioDto,
  BackendRecordatorioPayload
} from '../types/alert';
import type {
  ActualizarGenealogiaRequest,
  DescendientesAnimalResponse,
  GenealogiaRegistroDto,
  PadresAnimalResponse,
  RegistrarGenealogiaRequest
} from '../types/genealogy';
import type {
  BackendEventoReproductivoDto,
  BackendEventoReproductivoPayload
} from '../types/reproduction';
import type { BackendArchivoMultimediaDto } from '../types/media';
import type {
  EstimacionPesoBoviScaleDto,
  SolicitarEstimacionPesoPayload
} from '../types/weighing';
import type {
  BackendRanchoPayload,
  ChangePasswordRequestDto,
  CreateUsuarioRanchoPayload,
  DeviceSessionSummaryDto,
  LoginRequestDto,
  LoginResponseDto,
  RegisterRequestDto,
  RevalidateSessionResponseDto,
  SessionInfoResponseDto,
  UpdateProfileRequestDto,
  UserConfig,
  UsuarioRanchoDto,
  UsuarioResponseDto
} from '../types/auth';

import {
  AuthTokenStore,
  getApiCredentialsMode,
  isTokenOrExpiryExpired
} from './auth-storage';
import { readAuthSessionContext } from './auth-session-context';

import { DatabaseManager } from './database/db';

export const API_BASE_URL = (
  (import.meta.env.VITE_API_BASE_URL as string | undefined) ||
  (import.meta.env.VITE_API_URL as string | undefined) ||
  '/api'
).replace(/\/$/, '');

/**
 * Rutas reales confirmadas en el backend ASP.NET Core (.NET 10).
 */
export const BACKEND_ROUTES = {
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
} as const;

export type ApiErrorCategory =
  | 'authentication'
  | 'authorization'
  | 'connectivity'
  | 'timeout'
  | 'not_found'
  | 'rate_limit'
  | 'validation'
  | 'conflict'
  | 'server'
  | 'unknown';

export type UnauthorizedReason = 'expired' | 'unauthorized';

export function classifyHttpError(status: number, errorCode?: string | null): ApiErrorCategory {
  if (errorCode === 'NET_TIMEOUT' || status === 408) return 'timeout';
  if (status === 0) return 'connectivity';
  if (status === 401) return 'authentication';
  if (status === 403) return 'authorization';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limit';
  if (status === 400 || status === 422) return 'validation';
  if (status === 409) return 'conflict';
  if (status >= 500) return 'server';
  return 'unknown';
}

function extractErrorCode(parsedBody: unknown): string | null {
  if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
    const rec = parsedBody as Record<string, unknown>;
    if (typeof rec.errorCode === 'string' && rec.errorCode.trim().length > 0) {
      return rec.errorCode.trim();
    }
    if (typeof rec.codigo === 'string' && rec.codigo.trim().length > 0) {
      return rec.codigo.trim();
    }
  }
  return null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly data: unknown;
  readonly retryAfterMs: number | null;
  readonly category: ApiErrorCategory;
  readonly errorCode: string | null;

  constructor(
    message: string,
    status: number,
    data?: unknown,
    retryAfterMs: number | null = null,
    cause?: unknown,
    errorCode?: string | null
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
    this.retryAfterMs = retryAfterMs;
    this.errorCode = errorCode !== undefined ? errorCode : extractErrorCode(data);
    this.category = classifyHttpError(status, this.errorCode);
  }

  get isAuthError(): boolean {
    return this.category === 'authentication';
  }

  get isForbiddenError(): boolean {
    return this.category === 'authorization';
  }

  get isConnectivityError(): boolean {
    return this.category === 'connectivity';
  }

  get isTimeoutError(): boolean {
    return this.category === 'timeout';
  }

  get isRateLimitError(): boolean {
    return this.category === 'rate_limit';
  }

  get isValidationError(): boolean {
    return this.category === 'validation';
  }
}

function parseRetryAfterHeader(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }
  return null;
}

type UnauthorizedHandler = (reason: UnauthorizedReason) => void;
type TokenRefreshHandler = () => Promise<boolean>;
let unauthorizedHandler: UnauthorizedHandler | null = null;
let tokenRefreshHandler: TokenRefreshHandler | null = null;
let refreshInFlightPromise: Promise<boolean> | null = null;
let authEpoch = 1;
let lastHandledUnauthorizedEpoch = 0;

/**
 * Registra un manejador invocado cuando una petición autenticada recibe HTTP 401
 * desde el Backend (token expirado o revocado). Se garantiza ejecución única por época
 * de autenticación para evitar ciclos infinitos de reintentos o logouts en cascada.
 */
export function registerUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

/**
 * Registra un renovador single-flight de JWT (p. ej. `POST /api/auth/refresh`) que
 * se intenta automáticamente una sola vez antes de declarar expirada la sesión.
 */
export function registerTokenRefreshHandler(handler: TokenRefreshHandler | null): void {
  tokenRefreshHandler = handler;
}

async function attemptSingleFlightTokenRefresh(): Promise<boolean> {
  if (!tokenRefreshHandler) {
    return false;
  }
  if (refreshInFlightPromise) {
    return await refreshInFlightPromise;
  }
  refreshInFlightPromise = (async () => {
    try {
      return await tokenRefreshHandler();
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        throw err;
      }
      return false;
    } finally {
      refreshInFlightPromise = null;
    }
  })();
  return await refreshInFlightPromise;
}

/**
 * Restablece la época de autenticación tras un login/restauración exitosa para permitir
 * manejar futuros 401 reales sin bloquear notificaciones posteriores.
 */
export function notifyAuthenticatedSessionEstablished(): void {
  authEpoch += 1;
}

function triggerUnauthorizedOnce(reason: UnauthorizedReason): void {
  if (lastHandledUnauthorizedEpoch === authEpoch) {
    return;
  }
  lastHandledUnauthorizedEpoch = authEpoch;
  unauthorizedHandler?.(reason);
}

function isPublicAuthPath(path: string): boolean {
  return (
    path === BACKEND_ROUTES.AUTH_LOGIN ||
    path === BACKEND_ROUTES.AUTH_REGISTER ||
    path === BACKEND_ROUTES.AUTH_REFRESH ||
    path === BACKEND_ROUTES.AUTH_LOGOUT
  );
}

/**
 * Clave de metadatos NO sensibles de sesión en localStorage (sin token JWT) para
 * mantener continuidad PWA offline/entre reinicios junto con la cookie HttpOnly del backend.
 */
export const PERSISTED_SESSION_META_KEY = 'farmbovi_session_meta';

/**
 * Obtiene el token JWT centralizado (memoria / sessionStorage en Web/PWA).
 * Nunca se almacena en localStorage ni en IndexedDB.
 */
export function readSessionAuthToken(): string | null {
  return AuthTokenStore.getAccessToken();
}

/**
 * Indica si existe una sesión autenticada vigente en Web/PWA:
 * - Token Bearer vigente en memoria/sessionStorage.
 * - O sesión respaldada por cookie HttpOnly + metadatos vigentes.
 */
export function hasActiveAuthSession(): boolean {
  const session = readAuthSessionContext();
  const account = DatabaseManager.getActiveUserId();
  if (session?.authMode === 'offline-local' || (account && session?.idUsuario !== account)) return false;
  const token = AuthTokenStore.getAccessToken();
  if (token) {
    return !isTokenOrExpiryExpired(token);
  }
  if (typeof window === 'undefined' || !window.localStorage) return false;
  try {
    const rawMeta = window.localStorage.getItem(PERSISTED_SESSION_META_KEY);
    if (!rawMeta) return false;
    const parsed = JSON.parse(rawMeta) as { idUsuario?: unknown; expiraEn?: unknown };
    if (typeof parsed.idUsuario !== 'string' || typeof parsed.expiraEn !== 'string') {
      return false;
    }
    const expiresMs = Date.parse(parsed.expiraEn);
    if (!Number.isNaN(expiresMs) && expiresMs <= Date.now()) {
      window.localStorage.removeItem(PERSISTED_SESSION_META_KEY);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function buildApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  if (normalizedPath.startsWith(`${API_BASE_URL}/`) || normalizedPath === API_BASE_URL) {
    return normalizedPath;
  }
  return `${API_BASE_URL}${normalizedPath}`;
}

function isConfiguredApiOrigin(url: string): boolean {
  const appOrigin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
  try {
    const target = new URL(url, appOrigin);
    const api = new URL(API_BASE_URL, appOrigin);
    return (target.protocol === 'https:' || target.protocol === 'http:') &&
      !target.username && !target.password && target.origin === api.origin;
  } catch {
    return false;
  }
}

function requireConfiguredApiUrl(path: string): string {
  const url = buildApiUrl(path);
  if (!isConfiguredApiOrigin(url)) {
    throw new TypeError('El origen de la solicitud difiere del origen configurado para la API de GanaBivi.');
  }
  return url;
}

/**
 * Resuelve la URL pública de una imagen devuelta por el Backend (ej. `/api/media/uploads/...`)
 * para renderizarla directamente en etiquetas `<img src="..." />` tanto con proxy local como con
 * un `VITE_API_BASE_URL` en otro origen.
 */
export function resolveMediaUrl(urlOrPath?: string | null): string | null {
  if (!urlOrPath || !urlOrPath.trim()) return null;
  const trimmed = urlOrPath.trim();
  if (/^(https?:|blob:|data:)/i.test(trimmed)) {
    return trimmed;
  }

  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (/^https?:\/\//i.test(API_BASE_URL)) {
    const apiOrigin = new URL(API_BASE_URL).origin;
    if (normalized.startsWith('/api/')) {
      return `${apiOrigin}${normalized}`;
    }
    return `${API_BASE_URL}${normalized}`;
  }

  return normalized;
}

export function buildSafeHeaders(extraHeaders?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json, application/problem+json',
    ...extraHeaders
  };

  const token = readSessionAuthToken();
  if (token && !headers.Authorization) {
    headers.Authorization = `Bearer ${token}`;
  }

  return headers;
}

function extractErrorMessage(parsedBody: unknown, rawText: string, status: number): string {
  if (typeof parsedBody === 'string' && parsedBody.trim().length > 0) {
    return parsedBody.trim();
  }

  if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
    const bodyRecord = parsedBody as Record<string, unknown>;
    // Prioridad 1: RFC 7807 ProblemDetails / ValidationProblemDetails (`detail` y `errors`).
    if (typeof bodyRecord.detail === 'string' && bodyRecord.detail.trim().length > 0) {
      return bodyRecord.detail.trim();
    }
    if (bodyRecord.errors && typeof bodyRecord.errors === 'object' && !Array.isArray(bodyRecord.errors)) {
      const messages = Object.values(bodyRecord.errors as Record<string, unknown>)
        .flatMap((val) => (Array.isArray(val) ? val : [val]))
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (messages.length > 0) {
        return messages.join(' ');
      }
    }
    // Prioridad 2: Contratos estructurados de dominio (ej. ConflictoSyncResponse / PullErrorResponse).
    if (typeof bodyRecord.mensaje === 'string' && bodyRecord.mensaje.trim().length > 0) {
      return bodyRecord.mensaje.trim();
    }
    if (typeof bodyRecord.message === 'string' && bodyRecord.message.trim().length > 0) {
      return bodyRecord.message.trim();
    }
    if (typeof bodyRecord.title === 'string' && bodyRecord.title.trim().length > 0) {
      return bodyRecord.title.trim();
    }
  }

  if (rawText.trim().length > 0 && rawText.trim().length < 300) {
    return rawText.trim();
  }

  return `Error HTTP ${status} en el servidor.`;
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  allowEmptyResponse?: boolean;
  signal?: AbortSignal;
  /** Interno: evita reintentar renovación de JWT más de una vez por petición. */
  _skipAuthRefresh?: boolean;
}

export interface ApiBlobRequestOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  triggerUnauthorizedOn401?: boolean;
}

function buildAbortSignal(
  timeoutMs: number, externalSignal?: AbortSignal, accountSignal?: AbortSignal
): AbortSignal {
  if (accountSignal) {
    if (!externalSignal || typeof AbortSignal.any !== 'function') {
      externalSignal = accountSignal;
    } else {
      externalSignal = AbortSignal.any([externalSignal, accountSignal]);
    }
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) {
    return timeoutSignal;
  }
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  return externalSignal;
}

function detectUnauthorizedReason(
  parsedBody: unknown,
  wwwAuthenticate: string | null
): UnauthorizedReason {
  const code = extractErrorCode(parsedBody);
  if (code === 'AUTH_TOKEN_EXPIRED') return 'expired';
  if (wwwAuthenticate && /expired/i.test(wwwAuthenticate)) return 'expired';
  return 'unauthorized';
}

export async function apiRequest<T>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<{ status: number; data: T; headers: Headers }> {
  const url = requireConfiguredApiUrl(path);
  const account = isPublicAuthPath(path) ? null : DatabaseManager.getAccountRequestContext();
  const method = options.method || 'GET';
  const hasJsonBody = options.body !== undefined && !(options.body instanceof FormData);

  // Detectar localmente un JWT ya expirado antes de disparar una petición condenada a 401:
  // si existe renovador registrado (refresh token), renovar en single-flight antes de abortar.
  if (!isPublicAuthPath(path)) {
    const activeToken = options.headers?.Authorization?.replace(/^Bearer /i, '') ?? AuthTokenStore.getAccessToken();
    if (activeToken && isTokenOrExpiryExpired(activeToken)) {
      const refreshed = !options._skipAuthRefresh
        ? await attemptSingleFlightTokenRefresh()
        : false;
      account?.signal.throwIfAborted();
      if (!refreshed) {
        triggerUnauthorizedOnce('expired');
        throw new ApiError(
          'Tu sesión ha expirado. Inicia sesión nuevamente para continuar.',
          401,
          null,
          null,
          undefined,
          'AUTH_TOKEN_EXPIRED'
        );
      }
    }
  }

  const headers = buildSafeHeaders(
    hasJsonBody
      ? { 'Content-Type': 'application/json', ...options.headers }
      : options.headers
  );

  if (account) headers['X-Expected-User-Id'] = account.userId;
  account?.signal.throwIfAborted();
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      credentials: getApiCredentialsMode(),
      cache: 'no-store',
      redirect: 'error',
      body:
        options.body === undefined
          ? undefined
          : options.body instanceof FormData
            ? options.body
            : JSON.stringify(options.body),
      signal: buildAbortSignal(options.timeoutMs ?? 12000, options.signal, account?.signal)
    });
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'TimeoutError';
    throw new ApiError(
      isTimeout
        ? 'Tiempo de espera agotado al comunicarse con el servidor.'
        : 'No fue posible establecer conexión con el servidor.',
      0,
      null,
      null,
      err,
      isTimeout ? 'NET_TIMEOUT' : 'NET_OFFLINE'
    );
  }

  const retryAfterMs = parseRetryAfterHeader(response.headers.get('Retry-After'));
  const contentType = response.headers.get('Content-Type') || '';
  const rawText = await response.text();
  account?.signal.throwIfAborted();

  // Detecta respuestas HTML (ej. fallback index.html de SPA cuando una ruta API no existe)
  if (contentType.includes('text/html') || rawText.trimStart().toLowerCase().startsWith('<!doctype html')) {
    throw new ApiError(
      'El servidor devolvió contenido HTML en lugar de JSON válido.',
      response.status || 502,
      null,
      retryAfterMs
    );
  }

  let parsedBody: unknown = null;
  let parseError: unknown = null;
  if (rawText.trim().length > 0) {
    try {
      parsedBody = JSON.parse(rawText) as unknown;
    } catch (err) {
      parseError = err;
    }
  }

  if (!response.ok) {
    const errorCode = extractErrorCode(parsedBody);
    if (
      response.status === 401 &&
      errorCode !== 'AUTH_ACCOUNT_CHANGED' &&
      !isPublicAuthPath(path) &&
      !options._skipAuthRefresh &&
      tokenRefreshHandler !== null &&
      (Boolean(headers.Authorization) || hasActiveAuthSession() || Boolean(AuthTokenStore.getRefreshToken()))
    ) {
      const refreshed = await attemptSingleFlightTokenRefresh();
      account?.signal.throwIfAborted();
      if (refreshed) {
        const sanitizedHeaders = options.headers ? { ...options.headers } : undefined;
        if (sanitizedHeaders && 'Authorization' in sanitizedHeaders) {
          delete sanitizedHeaders.Authorization;
        }
        return await apiRequest<T>(path, {
          ...options,
          headers: sanitizedHeaders,
          _skipAuthRefresh: true
        });
      }
    }

    if (
      response.status === 401 &&
      (Boolean(headers.Authorization) || hasActiveAuthSession()) &&
      !isPublicAuthPath(path)
    ) {
      const reason = detectUnauthorizedReason(
        parsedBody,
        response.headers.get('WWW-Authenticate')
      );
      triggerUnauthorizedOnce(reason);
    }
    const safeMessage = extractErrorMessage(parsedBody, rawText, response.status);
    throw new ApiError(
      safeMessage,
      response.status,
      parseError ? rawText : parsedBody,
      retryAfterMs,
      parseError ?? undefined,
      errorCode
    );
  }

  if (parseError) {
    throw new ApiError(
      'Respuesta JSON malformada recibida desde el servidor.',
      response.status,
      null,
      retryAfterMs,
      parseError
    );
  }

  if (!options.allowEmptyResponse && parsedBody === null) {
    throw new ApiError(
      'El servidor respondió sin contenido JSON confirmado.',
      response.status,
      null,
      retryAfterMs
    );
  }

  return {
    status: response.status,
    data: parsedBody as T,
    headers: response.headers
  };
}

/**
 * Descarga binarios protegidos del backend configurado o recursos públicos externos.
 * Solo el backend recibe credenciales de la PWA.
 */
export async function apiFetchBlob(
  urlOrPath: string,
  options: ApiBlobRequestOptions = {}
): Promise<Blob> {
  const targetUrl = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : buildApiUrl(urlOrPath);
  const isApiResource = isConfiguredApiOrigin(targetUrl);
  const account = isApiResource ? DatabaseManager.getAccountRequestContext() : null;
  const activeToken = isApiResource ? AuthTokenStore.getAccessToken() : null;
  if (activeToken && isTokenOrExpiryExpired(activeToken)) {
    const refreshed = await attemptSingleFlightTokenRefresh();
    account?.signal.throwIfAborted();
    if (!refreshed) {
      if (options.triggerUnauthorizedOn401 !== false) triggerUnauthorizedOnce('expired');
      throw new ApiError(
        'Tu sesión ha expirado. Inicia sesión nuevamente para continuar.',
        401, null, null, undefined, 'AUTH_TOKEN_EXPIRED'
      );
    }
  }

  const accept = 'image/*, application/octet-stream';
  const headers = isApiResource
    ? buildSafeHeaders({ Accept: accept, ...options.headers })
    : { Accept: new Headers(options.headers).get('Accept') ?? accept };

  if (account) headers['X-Expected-User-Id'] = account.userId;
  const download = async (requestHeaders: HeadersInit): Promise<Response> => {
    account?.signal.throwIfAborted();
    try {
      return await fetch(targetUrl, {
        method: 'GET',
        headers: requestHeaders,
        credentials: isApiResource ? getApiCredentialsMode() : 'omit',
        cache: 'no-store',
        redirect: isApiResource ? 'error' : 'follow',
        signal: buildAbortSignal(options.timeoutMs ?? 15000, options.signal, account?.signal)
      });
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      throw new ApiError(
        isTimeout
          ? 'Tiempo de espera agotado al descargar el recurso.'
          : 'No fue posible establecer conexión con el servidor.',
        0, null, null, err, isTimeout ? 'NET_TIMEOUT' : 'NET_OFFLINE'
      );
    }
  };

  let response = await download(headers);
  account?.signal.throwIfAborted();
  if (isApiResource && response.status === 401 && AuthTokenStore.getRefreshToken() &&
      await attemptSingleFlightTokenRefresh()) {
    const renewedHeaders = new Headers(headers);
    renewedHeaders.delete('Authorization');
    const token = AuthTokenStore.getAccessToken();
    if (token) renewedHeaders.set('Authorization', `Bearer ${token}`);
    response = await download(renewedHeaders);
    account?.signal.throwIfAborted();
  }

  if (!response.ok) {
    if (
      isApiResource && response.status === 401 &&
      options.triggerUnauthorizedOn401 !== false &&
      (Boolean(headers.Authorization) || hasActiveAuthSession())
    ) {
      triggerUnauthorizedOnce(
        detectUnauthorizedReason(null, response.headers.get('WWW-Authenticate'))
      );
    }
    throw new ApiError(
      `Error HTTP ${response.status} al descargar el recurso.`,
      response.status,
      null,
      parseRetryAfterHeader(response.headers.get('Retry-After'))
    );
  }

  const blob = await response.blob();
  account?.signal.throwIfAborted();
  return blob;
}

/**
 * Sonda ligera centralizada para comprobar conectividad real contra el Backend sin
 * disparar cierres de sesión automáticos cuando el usuario aún no está autenticado.
 */
export async function apiProbeEndpoint(
  urlOrPath: string,
  timeoutMs = 5000,
  signal?: AbortSignal
): Promise<Response> {
  const targetUrl = requireConfiguredApiUrl(urlOrPath);
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(targetUrl, {
      method: 'GET',
      headers: { Accept: 'text/plain' },
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}

export const cattleApi = {
  async list(incluirEliminados = false): Promise<BackendAnimalDto[]> {
    const query = incluirEliminados ? '?incluirEliminados=true' : '';
    const res = await apiRequest<BackendAnimalDto[]>(`${BACKEND_ROUTES.ANIMALES}${query}`, {
      method: 'GET'
    });
    return Array.isArray(res.data) ? res.data : [];
  },

  async getById(id: string): Promise<BackendAnimalDto> {
    const res = await apiRequest<BackendAnimalDto>(`${BACKEND_ROUTES.ANIMALES}/${id}`, {
      method: 'GET'
    });
    return res.data;
  },

  async create(input: BackendAnimalPayload): Promise<BackendAnimalDto> {
    const res = await apiRequest<BackendAnimalDto>(BACKEND_ROUTES.ANIMALES, {
      method: 'POST',
      body: input
    });
    return res.data;
  },

  async update(id: string, input: BackendAnimalPayload): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.ANIMALES}/${id}`, {
      method: 'PUT',
      body: input,
      allowEmptyResponse: true
    });
  },

  async remove(id: string): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.ANIMALES}/${id}`, {
      method: 'DELETE',
      allowEmptyResponse: true
    });
  }
};

export const lotsApi = {
  async list(incluirEliminados = false): Promise<BackendLoteDto[]> {
    const query = incluirEliminados ? '?incluirEliminados=true' : '';
    const res = await apiRequest<BackendLoteDto[]>(`${BACKEND_ROUTES.LOTES}${query}`, {
      method: 'GET'
    });
    return Array.isArray(res.data) ? res.data : [];
  },

  async getById(id: string): Promise<BackendLoteDto> {
    const res = await apiRequest<BackendLoteDto>(`${BACKEND_ROUTES.LOTES}/${id}`, {
      method: 'GET'
    });
    return res.data;
  },

  async create(input: BackendLotePayload): Promise<BackendLoteDto> {
    const res = await apiRequest<BackendLoteDto>(BACKEND_ROUTES.LOTES, {
      method: 'POST',
      body: input
    });
    return res.data;
  },

  async update(id: string, input: BackendLotePayload): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.LOTES}/${id}`, {
      method: 'PUT',
      body: input,
      allowEmptyResponse: true
    });
  },

  async remove(id: string): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.LOTES}/${id}`, {
      method: 'DELETE',
      allowEmptyResponse: true
    });
  }
};

export const authApi = {
  async login(input: LoginRequestDto): Promise<LoginResponseDto> {
    const body: Record<string, unknown> = {
      correo: input.correo.trim().toLowerCase(),
      contrasena: input.contrasena
    };
    if (input.idDispositivo) body.idDispositivo = input.idDispositivo;
    if (input.nombreDispositivo) body.nombreDispositivo = input.nombreDispositivo;
    if (input.plataforma) body.plataforma = input.plataforma;
    if (input.versionApp) body.versionApp = input.versionApp;

    const res = await apiRequest<LoginResponseDto>(BACKEND_ROUTES.AUTH_LOGIN, {
      method: 'POST',
      body
    });
    return res.data;
  },

  async register(input: RegisterRequestDto): Promise<LoginResponseDto> {
    const res = await apiRequest<LoginResponseDto>(BACKEND_ROUTES.AUTH_REGISTER, {
      method: 'POST',
      body: {
        nombre: input.nombre.trim(),
        correo: input.correo.trim().toLowerCase(),
        contrasena: input.contrasena
      }
    });
    return res.data;
  },

  async getSession(): Promise<SessionInfoResponseDto> {
    const res = await apiRequest<SessionInfoResponseDto>(BACKEND_ROUTES.AUTH_SESSION, {
      method: 'GET'
    });
    return res.data;
  },

  async openLocalStorageKey(
    userId: string, input: { envelope?: string; dataKey?: string }, token?: string, signal?: AbortSignal
  ): Promise<{ envelope: string; dataKey: string }> {
    const response = await apiRequest<{ envelope: string; dataKey: string }>(BACKEND_ROUTES.AUTH_LOCAL_STORAGE_KEY, {
      method: 'POST',
      body: input,
      headers: { 'X-Expected-User-Id': userId, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal,
      _skipAuthRefresh: true
    });
    return response.data;
  },

  async refresh(refreshToken: string, idDispositivo?: string | null): Promise<LoginResponseDto> {
    const res = await apiRequest<LoginResponseDto>(BACKEND_ROUTES.AUTH_REFRESH, {
      method: 'POST',
      body: {
        refreshToken,
        ...(idDispositivo ? { idDispositivo } : {})
      }
    });
    return res.data;
  },

  async revalidate(input?: {
    ranchosConocidosCliente?: string[];
    idDispositivo?: string | null;
  }): Promise<RevalidateSessionResponseDto> {
    const res = await apiRequest<RevalidateSessionResponseDto>(BACKEND_ROUTES.AUTH_REVALIDATE, {
      method: 'POST',
      body: {
        ranchosConocidosCliente: input?.ranchosConocidosCliente ?? [],
        ...(input?.idDispositivo ? { idDispositivo: input.idDispositivo } : {})
      }
    });
    return res.data;
  },

  async listSessions(): Promise<DeviceSessionSummaryDto[]> {
    const res = await apiRequest<DeviceSessionSummaryDto[]>(BACKEND_ROUTES.AUTH_SESSIONS, {
      method: 'GET'
    });
    return Array.isArray(res.data) ? res.data : [];
  },

  async revokeSession(idSesion: string): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.AUTH_SESSIONS}/${idSesion}/revoke`, {
      method: 'POST',
      allowEmptyResponse: true
    });
  },

  async revokeAllSessions(incluirActual = true): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.AUTH_SESSIONS}/revoke-all`, {
      method: 'POST',
      body: { incluirActual },
      allowEmptyResponse: true
    });
  },

  async registerDevice(input: {
    idDispositivo: string;
    nombreDispositivo?: string;
    plataforma?: string;
    versionApp?: string;
  }): Promise<unknown> {
    const res = await apiRequest<unknown>(BACKEND_ROUTES.AUTH_DEVICES_REGISTER, {
      method: 'POST',
      body: input
    });
    return res.data;
  },

  async logout(refreshToken?: string | null): Promise<void> {
    await apiRequest<unknown>(BACKEND_ROUTES.AUTH_LOGOUT, {
      method: 'POST',
      body: refreshToken ? { refreshToken } : undefined,
      allowEmptyResponse: true
    });
  }
};

export const usuariosApi = {
  async list(signal?: AbortSignal): Promise<UsuarioResponseDto[]> {
    const res = await apiRequest<UsuarioResponseDto[]>(BACKEND_ROUTES.USUARIOS, { signal });
    return res.data;
  },

  async getMe(): Promise<UsuarioResponseDto> {
    const res = await apiRequest<UsuarioResponseDto>(`${BACKEND_ROUTES.USUARIOS}/me`, {
      method: 'GET'
    });
    return res.data;
  },

  async updateMe(input: UpdateProfileRequestDto): Promise<UsuarioResponseDto> {
    const res = await apiRequest<UsuarioResponseDto>(`${BACKEND_ROUTES.USUARIOS}/me`, {
      method: 'PUT',
      body: {
        nombre: input.nombre.trim(),
        correo: input.correo.trim().toLowerCase()
      }
    });
    return res.data;
  },

  async changeMyPassword(input: ChangePasswordRequestDto): Promise<{ mensaje?: string }> {
    const res = await apiRequest<{ mensaje?: string }>(
      `${BACKEND_ROUTES.USUARIOS}/me/contrasena`,
      {
        method: 'PUT',
        body: {
          contrasenaActual: input.contrasenaActual,
          nuevaContrasena: input.nuevaContrasena
        }
      }
    );
    return res.data;
  },

  async updateMyConfig(input: UserConfig): Promise<UsuarioResponseDto> {
    const res = await apiRequest<UsuarioResponseDto>(
      `${BACKEND_ROUTES.USUARIOS}/me/configuracion`,
      {
        method: 'PUT',
        body: input
      }
    );
    return res.data;
  },

  async uploadMyPhoto(file: File): Promise<UsuarioResponseDto> {
    const formData = new FormData();
    formData.append('archivo', file);
    const res = await apiRequest<UsuarioResponseDto>(`${BACKEND_ROUTES.USUARIOS}/me/foto`, {
      method: 'POST',
      body: formData
    });
    return res.data;
  },

  async deleteMyPhoto(): Promise<UsuarioResponseDto> {
    const res = await apiRequest<UsuarioResponseDto>(`${BACKEND_ROUTES.USUARIOS}/me/foto`, {
      method: 'DELETE'
    });
    return res.data;
  },

  async getById(id: string): Promise<UsuarioResponseDto> {
    const res = await apiRequest<UsuarioResponseDto>(`${BACKEND_ROUTES.USUARIOS}/${id}`, {
      method: 'GET'
    });
    return res.data;
  }
};

export const usuarioRanchosApi = {
  async list(signal?: AbortSignal): Promise<UsuarioRanchoDto[]> {
    const res = await apiRequest<UsuarioRanchoDto[]>(BACKEND_ROUTES.USUARIO_RANCHOS, { signal });
    return res.data;
  },

  async create(input: CreateUsuarioRanchoPayload): Promise<UsuarioRanchoDto> {
    const res = await apiRequest<UsuarioRanchoDto>(BACKEND_ROUTES.USUARIO_RANCHOS, {
      method: 'POST',
      body: input
    });
    return res.data;
  },

  async update(id: string, input: Omit<CreateUsuarioRanchoPayload, 'idUsuarioRancho'>, version: number): Promise<void> {
    await apiRequest(`${BACKEND_ROUTES.USUARIO_RANCHOS}/${id}`, {
      method: 'PUT',
      headers: { 'If-Match': `"${version}"` },
      body: input,
      allowEmptyResponse: true
    });
  },

  async revoke(id: string, version: number): Promise<void> {
    await apiRequest(`${BACKEND_ROUTES.USUARIO_RANCHOS}/${id}`, {
      method: 'DELETE',
      headers: { 'If-Match': `"${version}"` },
      allowEmptyResponse: true
    });
  }
};

export interface RanchInvitation {
  idInvitacion: string;
  idDestinatario: string | null;
  correo: string | null;
  rol: string;
  expiraEn: string;
}

export interface RanchInvitationPreview {
  idRancho: string;
  nombreRancho: string;
  rol: string;
  expiraEn: string;
}

const RANCH_PERSONNEL = '/api/personal-rancho';

export const ranchPersonnelApi = {
  async eligible(ranchId: string, signal?: AbortSignal) {
    const res = await apiRequest<Pick<UsuarioResponseDto, 'idUsuario' | 'nombre' | 'correo'>[]>(
      `${RANCH_PERSONNEL}/${ranchId}/elegibles`, { signal });
    return res.data;
  },

  async invitations(ranchId: string, signal?: AbortSignal) {
    const res = await apiRequest<RanchInvitation[]>(`${RANCH_PERSONNEL}/${ranchId}/invitaciones`, { signal });
    return res.data;
  },

  async invite(ranchId: string, idDestinatario: string, rol: string) {
    const res = await apiRequest<{ invitacion: RanchInvitation; codigo: string }>(
      `${RANCH_PERSONNEL}/${ranchId}/invitaciones`, { method: 'POST', body: { idDestinatario, rol } });
    return res.data;
  },

  async cancel(ranchId: string, inviteId: string) {
    await apiRequest(`${RANCH_PERSONNEL}/${ranchId}/invitaciones/${inviteId}`, {
      method: 'DELETE', allowEmptyResponse: true
    });
  },

  async preview(codigo: string) {
    const res = await apiRequest<RanchInvitationPreview>(`${RANCH_PERSONNEL}/invitaciones/consultar`, {
      method: 'POST', body: { codigo }
    });
    return res.data;
  },

  async accept(codigo: string) {
    const res = await apiRequest<{ idRancho: string; yaAceptada: boolean }>(`${RANCH_PERSONNEL}/invitaciones/aceptar`, {
      method: 'POST', body: { codigo }
    });
    return res.data;
  }
};

export const ranchesApi = {
  async list(incluirEliminados = false): Promise<BackendRanchoDto[]> {
    const query = incluirEliminados ? '?incluirEliminados=true' : '';
    const res = await apiRequest<BackendRanchoDto[]>(`${BACKEND_ROUTES.RANCHOS}${query}`, {
      method: 'GET'
    });
    return Array.isArray(res.data) ? res.data : [];
  },

  async create(input: BackendRanchoPayload): Promise<BackendRanchoDto> {
    const res = await apiRequest<BackendRanchoDto>(BACKEND_ROUTES.RANCHOS, {
      method: 'POST',
      body: {
        idRancho: input.idRancho,
        nombre: input.nombre.trim(),
        ubicacionGeneral: input.ubicacionGeneral.trim(),
        estado: input.estado.trim() || 'Activo'
      }
    });
    return res.data;
  },

  async update(id: string, input: BackendRanchoPayload): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.RANCHOS}/${id}`, {
      method: 'PUT',
      body: {
        idRancho: id,
        nombre: input.nombre.trim(),
        ubicacionGeneral: input.ubicacionGeneral.trim(),
        estado: input.estado.trim() || 'Activo'
      },
      allowEmptyResponse: true
    });
  }
};

export const movementsApi = {
  async getTransferHistory(signal?: AbortSignal): Promise<HechoHistoricoTrasladoDto[]> {
    const res = await apiRequest<HechoHistoricoTrasladoDto[]>(
      `${BACKEND_ROUTES.MOVIMIENTOS}/historial-traslados`,
      { method: 'GET', signal }
    );
    return Array.isArray(res.data) ? res.data : [];
  },

  async list(incluirEliminados = false): Promise<BackendMovimientoAnimalDto[]> {
    const query = incluirEliminados ? '?incluirEliminados=true' : '';
    const res = await apiRequest<BackendMovimientoAnimalDto[]>(
      `${BACKEND_ROUTES.MOVIMIENTOS}${query}`,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  },

  async getById(id: string): Promise<BackendMovimientoAnimalDto> {
    const res = await apiRequest<BackendMovimientoAnimalDto>(
      `${BACKEND_ROUTES.MOVIMIENTOS}/${id}`,
      { method: 'GET' }
    );
    return res.data;
  },

  async create(input: BackendMovimientoAnimalPayload): Promise<BackendMovimientoAnimalDto> {
    const res = await apiRequest<BackendMovimientoAnimalDto>(BACKEND_ROUTES.MOVIMIENTOS, {
      method: 'POST',
      body: input
    });
    return res.data;
  },

  async update(id: string, input: BackendMovimientoAnimalPayload): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.MOVIMIENTOS}/${id}`, {
      method: 'PUT',
      body: input,
      allowEmptyResponse: true
    });
  },

  async remove(id: string): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.MOVIMIENTOS}/${id}`, {
      method: 'DELETE',
      allowEmptyResponse: true
    });
  },

  async transferAnimalBetweenRanches(
    input: TrasladoAnimalRanchoPayload
  ): Promise<TrasladoRanchoResultDto> {
    const res = await apiRequest<TrasladoRanchoResultDto>(
      `${BACKEND_ROUTES.MOVIMIENTOS}/traslado-rancho/animal`,
      {
        method: 'POST',
        body: input
      }
    );
    return res.data;
  },

  async transferLotBetweenRanches(
    input: TrasladoLoteRanchoPayload
  ): Promise<TrasladoRanchoResultDto> {
    const res = await apiRequest<TrasladoRanchoResultDto>(
      `${BACKEND_ROUTES.MOVIMIENTOS}/traslado-rancho/lote`,
      {
        method: 'POST',
        body: input
      }
    );
    return res.data;
  }
};

export const feedingApi = {
  async list(incluirEliminados = false): Promise<BackendAlimentacionDto[]> {
    const query = incluirEliminados ? '?incluirEliminados=true' : '';
    const res = await apiRequest<BackendAlimentacionDto[]>(
      `${BACKEND_ROUTES.ALIMENTACION}${query}`,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  },

  async getById(id: string): Promise<BackendAlimentacionDto> {
    const res = await apiRequest<BackendAlimentacionDto>(
      `${BACKEND_ROUTES.ALIMENTACION}/${id}`,
      { method: 'GET' }
    );
    return res.data;
  },

  async create(input: BackendAlimentacionPayload): Promise<BackendAlimentacionDto> {
    const res = await apiRequest<BackendAlimentacionDto>(BACKEND_ROUTES.ALIMENTACION, {
      method: 'POST',
      body: input
    });
    return res.data;
  },

  async update(id: string, input: BackendAlimentacionPayload): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.ALIMENTACION}/${id}`, {
      method: 'PUT',
      body: input,
      allowEmptyResponse: true
    });
  },

  async remove(id: string): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.ALIMENTACION}/${id}`, {
      method: 'DELETE',
      allowEmptyResponse: true
    });
  }
};

export const healthEventsApi = {
  async list(incluirEliminados = false): Promise<BackendEventoSanitarioDto[]> {
    const query = incluirEliminados ? '?incluirEliminados=true' : '';
    const res = await apiRequest<BackendEventoSanitarioDto[]>(
      `${BACKEND_ROUTES.EVENTOS_SANITARIOS}${query}`,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  },

  async getById(id: string): Promise<BackendEventoSanitarioDto> {
    const res = await apiRequest<BackendEventoSanitarioDto>(
      `${BACKEND_ROUTES.EVENTOS_SANITARIOS}/${id}`,
      { method: 'GET' }
    );
    return res.data;
  },

  async create(input: BackendEventoSanitarioPayload): Promise<BackendEventoSanitarioDto> {
    const res = await apiRequest<BackendEventoSanitarioDto>(BACKEND_ROUTES.EVENTOS_SANITARIOS, {
      method: 'POST',
      body: input
    });
    return res.data;
  },

  async update(id: string, input: BackendEventoSanitarioPayload): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.EVENTOS_SANITARIOS}/${id}`, {
      method: 'PUT',
      body: input,
      allowEmptyResponse: true
    });
  },

  async remove(id: string): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.EVENTOS_SANITARIOS}/${id}`, {
      method: 'DELETE',
      allowEmptyResponse: true
    });
  }
};

export const treatmentsApi = {
  async list(incluirEliminados = false): Promise<BackendTratamientoDto[]> {
    const query = incluirEliminados ? '?incluirEliminados=true' : '';
    const res = await apiRequest<BackendTratamientoDto[]>(
      `${BACKEND_ROUTES.TRATAMIENTOS}${query}`,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  },

  async getById(id: string): Promise<BackendTratamientoDto> {
    const res = await apiRequest<BackendTratamientoDto>(
      `${BACKEND_ROUTES.TRATAMIENTOS}/${id}`,
      { method: 'GET' }
    );
    return res.data;
  },

  async create(input: BackendTratamientoPayload): Promise<BackendTratamientoDto> {
    const res = await apiRequest<BackendTratamientoDto>(BACKEND_ROUTES.TRATAMIENTOS, {
      method: 'POST',
      body: input
    });
    return res.data;
  },

  async update(id: string, input: BackendTratamientoPayload): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.TRATAMIENTOS}/${id}`, {
      method: 'PUT',
      body: input,
      allowEmptyResponse: true
    });
  },

  async remove(id: string): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.TRATAMIENTOS}/${id}`, {
      method: 'DELETE',
      allowEmptyResponse: true
    });
  }
};

export const remindersApi = {
  async list(incluirEliminados = false, filter?: { idAnimal: string; idRancho: string }): Promise<BackendRecordatorioDto[]> {
    const parameters = new URLSearchParams();
    if (incluirEliminados) parameters.set('incluirEliminados', 'true');
    if (filter) {
      parameters.set('idAnimal', filter.idAnimal);
      parameters.set('idRancho', filter.idRancho);
    }
    const query = parameters.size ? `?${parameters}` : '';
    const res = await apiRequest<BackendRecordatorioDto[]>(
      `${BACKEND_ROUTES.RECORDATORIOS}${query}`,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  },

  async getById(id: string): Promise<BackendRecordatorioDto> {
    const res = await apiRequest<BackendRecordatorioDto>(
      `${BACKEND_ROUTES.RECORDATORIOS}/${id}`,
      { method: 'GET' }
    );
    return res.data;
  },

  async create(input: BackendRecordatorioPayload): Promise<BackendRecordatorioDto> {
    const res = await apiRequest<BackendRecordatorioDto>(BACKEND_ROUTES.RECORDATORIOS, {
      method: 'POST',
      body: input
    });
    return res.data;
  },

  async update(id: string, input: BackendRecordatorioPayload): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.RECORDATORIOS}/${id}`, {
      method: 'PUT',
      body: input,
      allowEmptyResponse: true
    });
  },

  async remove(id: string): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.RECORDATORIOS}/${id}`, {
      method: 'DELETE',
      allowEmptyResponse: true
    });
  }
};

export const mediaApi = {
  async list(options?: {
    idRancho?: string;
    idAnimal?: string;
    tipo?: string;
    estado?: string;
    incluirEliminados?: boolean;
  }): Promise<BackendArchivoMultimediaDto[]> {
    const params = new URLSearchParams();
    if (options?.idRancho) params.set('idRancho', options.idRancho);
    if (options?.idAnimal) params.set('idAnimal', options.idAnimal);
    if (options?.tipo) params.set('tipo', options.tipo);
    if (options?.estado) params.set('estado', options.estado);
    if (options?.incluirEliminados) params.set('incluirEliminados', 'true');
    const qs = params.toString();
    const res = await apiRequest<BackendArchivoMultimediaDto[]>(
      `${BACKEND_ROUTES.MEDIA}/archivos${qs ? `?${qs}` : ''}`,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  },

  async getById(id: string): Promise<BackendArchivoMultimediaDto> {
    const res = await apiRequest<BackendArchivoMultimediaDto>(
      `${BACKEND_ROUTES.MEDIA}/archivos/${id}`,
      { method: 'GET' }
    );
    return res.data;
  },

  async upload(formData: FormData): Promise<BackendArchivoMultimediaDto> {
    const res = await apiRequest<BackendArchivoMultimediaDto>(`${BACKEND_ROUTES.MEDIA}/archivos`, {
      method: 'POST',
      body: formData,
      timeoutMs: 30000
    });
    return res.data;
  },

  async selectProfilePhoto(id: string, fechaSeleccionPerfil: string): Promise<BackendArchivoMultimediaDto> {
    const res = await apiRequest<BackendArchivoMultimediaDto>(
      `${BACKEND_ROUTES.MEDIA}/archivos/${id}/seleccion-perfil`,
      { method: 'PUT', body: { fechaSeleccionPerfil } }
    );
    return res.data;
  },

  async remove(id: string): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.MEDIA}/archivos/${id}`, {
      method: 'DELETE',
      allowEmptyResponse: true
    });
  }
};

export interface BoviScaleClientCapabilities {
  requestTimeoutMs: number;
  maxPhotoBytes: number | null;
}

const LEGACY_BOVISCALE_CAPABILITIES: BoviScaleClientCapabilities = {
  requestTimeoutMs: 40_000,
  maxPhotoBytes: null
};

function parseBoviScaleCapabilities(raw: unknown): BoviScaleClientCapabilities | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const timeout = value.requestTimeoutMs;
  const maxPhotoBytes = value.maxPhotoBytes;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1_000 || timeout > 180_000) {
    return null;
  }
  if (maxPhotoBytes !== null &&
      (typeof maxPhotoBytes !== 'number' || !Number.isSafeInteger(maxPhotoBytes) || maxPhotoBytes <= 0)) {
    return null;
  }
  return { requestTimeoutMs: timeout, maxPhotoBytes: maxPhotoBytes as number | null };
}

export const boviScaleApi = {
  async getClientCapabilities(): Promise<BoviScaleClientCapabilities> {
    try {
      const res = await apiRequest<unknown>(`${BACKEND_ROUTES.BOVISCALE}/capabilities`, {
        method: 'GET',
        timeoutMs: 10_000
      });
      const capabilities = parseBoviScaleCapabilities(res.data);
      if (!capabilities) {
        throw new ApiError('El servidor devolvió límites de BoviScale inválidos.', 502);
      }
      return capabilities;
    } catch (error) {
      // Un Backend anterior al endpoint mantiene el contrato legado de 40 s y sin límite propio.
      if (error instanceof ApiError && error.status === 404) {
        return LEGACY_BOVISCALE_CAPABILITIES;
      }
      throw error;
    }
  },

  async requestEstimation(
    input: SolicitarEstimacionPesoPayload,
    timeoutMs = LEGACY_BOVISCALE_CAPABILITIES.requestTimeoutMs
  ): Promise<EstimacionPesoBoviScaleDto> {
    const res = await apiRequest<EstimacionPesoBoviScaleDto>(
      `${BACKEND_ROUTES.BOVISCALE}/estimaciones`,
      {
        method: 'POST',
        body: input,
        headers: {
          'X-Idempotency-Key': input.idSolicitud
        },
        timeoutMs
      }
    );
    return res.data;
  },

  async getEstimationByRequestId(idSolicitud: string): Promise<EstimacionPesoBoviScaleDto> {
    const res = await apiRequest<EstimacionPesoBoviScaleDto>(
      `${BACKEND_ROUTES.BOVISCALE}/estimaciones/${encodeURIComponent(idSolicitud)}`,
      { method: 'GET' }
    );
    return res.data;
  }
};

export const genealogyApi = {
  async list(options?: {
    idRancho?: string;
    incluirEliminados?: boolean;
  }): Promise<GenealogiaRegistroDto[]> {
    const params = new URLSearchParams();
    if (options?.idRancho) params.set('idRancho', options.idRancho);
    if (options?.incluirEliminados) params.set('incluirEliminados', 'true');
    const qs = params.toString();
    const res = await apiRequest<GenealogiaRegistroDto[]>(
      `${BACKEND_ROUTES.GENEALOGIA}${qs ? `?${qs}` : ''}`,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  },

  async getById(idGenealogia: string): Promise<GenealogiaRegistroDto> {
    const res = await apiRequest<GenealogiaRegistroDto>(
      `${BACKEND_ROUTES.GENEALOGIA}/${idGenealogia}`,
      { method: 'GET' }
    );
    return res.data;
  },

  async getParents(idAnimal: string, profundidad = 3): Promise<PadresAnimalResponse> {
    const clampedDepth = Math.min(10, Math.max(1, Math.trunc(profundidad)));
    const res = await apiRequest<PadresAnimalResponse>(
      `${BACKEND_ROUTES.GENEALOGIA}/${idAnimal}/padres?profundidad=${clampedDepth}`,
      { method: 'GET' }
    );
    return res.data;
  },

  async getDescendants(idAnimal: string, profundidad = 3): Promise<DescendientesAnimalResponse> {
    const clampedDepth = Math.min(10, Math.max(1, Math.trunc(profundidad)));
    const res = await apiRequest<DescendientesAnimalResponse>(
      `${BACKEND_ROUTES.GENEALOGIA}/${idAnimal}/descendientes?profundidad=${clampedDepth}`,
      { method: 'GET' }
    );
    return res.data;
  },

  async register(input: RegistrarGenealogiaRequest): Promise<GenealogiaRegistroDto> {
    const res = await apiRequest<GenealogiaRegistroDto>(BACKEND_ROUTES.GENEALOGIA, {
      method: 'POST',
      body: input
    });
    return res.data;
  },

  async update(
    idAnimal: string,
    input: ActualizarGenealogiaRequest
  ): Promise<GenealogiaRegistroDto> {
    const res = await apiRequest<GenealogiaRegistroDto>(
      `${BACKEND_ROUTES.GENEALOGIA}/${idAnimal}`,
      {
        method: 'PUT',
        body: input
      }
    );
    return res.data;
  },

  async remove(idAnimal: string, versionRegistro: number): Promise<void> {
    await apiRequest<unknown>(
      `${BACKEND_ROUTES.GENEALOGIA}/${idAnimal}?versionRegistro=${encodeURIComponent(String(versionRegistro))}`,
      {
        method: 'DELETE',
        headers: {
          'If-Match': `"${versionRegistro}"`
        },
        allowEmptyResponse: true
      }
    );
  }
};

export const reproductionApi = {
  async list(options?: {
    idRancho?: string;
    idAnimal?: string;
    tipo?: string;
    desde?: string;
    hasta?: string;
    incluirEliminados?: boolean;
  }): Promise<BackendEventoReproductivoDto[]> {
    const params = new URLSearchParams();
    if (options?.idRancho) params.set('idRancho', options.idRancho);
    if (options?.idAnimal) params.set('idAnimal', options.idAnimal);
    if (options?.tipo) params.set('tipo', options.tipo);
    if (options?.desde) params.set('desde', options.desde);
    if (options?.hasta) params.set('hasta', options.hasta);
    if (options?.incluirEliminados) params.set('incluirEliminados', 'true');
    const qs = params.toString();
    const res = await apiRequest<BackendEventoReproductivoDto[]>(
      `${BACKEND_ROUTES.EVENTOS_REPRODUCTIVOS}${qs ? `?${qs}` : ''}`,
      { method: 'GET' }
    );
    return Array.isArray(res.data) ? res.data : [];
  },

  async getById(id: string): Promise<BackendEventoReproductivoDto> {
    const res = await apiRequest<BackendEventoReproductivoDto>(
      `${BACKEND_ROUTES.EVENTOS_REPRODUCTIVOS}/${id}`,
      { method: 'GET' }
    );
    return res.data;
  },

  async create(input: BackendEventoReproductivoPayload): Promise<BackendEventoReproductivoDto> {
    const res = await apiRequest<BackendEventoReproductivoDto>(
      BACKEND_ROUTES.EVENTOS_REPRODUCTIVOS,
      {
        method: 'POST',
        body: input
      }
    );
    return res.data;
  },

  async update(id: string, input: BackendEventoReproductivoPayload): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.EVENTOS_REPRODUCTIVOS}/${id}`, {
      method: 'PUT',
      body: input,
      allowEmptyResponse: true
    });
  },

  async remove(id: string): Promise<void> {
    await apiRequest<unknown>(`${BACKEND_ROUTES.EVENTOS_REPRODUCTIVOS}/${id}`, {
      method: 'DELETE',
      allowEmptyResponse: true
    });
  }
};
