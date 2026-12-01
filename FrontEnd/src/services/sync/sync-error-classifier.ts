import { ApiError } from '../../lib/api';
import type { SyncErrorCategory } from '../../lib/database/schema';

/**
 * Clasificación tipada y exhaustiva de errores de sincronización Push/Pull.
 * Evita agrupar todos los fallos bajo `TRANSIENT_ERROR` y determina de forma
 * determinista política de reintento, reconciliación e intervención del usuario.
 */
export type SyncErrorClassification = SyncErrorCategory;

export interface SyncErrorPolicy {
  category: SyncErrorClassification;
  httpStatus: number | null;
  /** Indica si el error es elegible para reintento automático con backoff. */
  retryable: boolean;
  /**
   * Indica si este fallo debe consumir presupuesto del contador de reintentos.
   * Los cortes de red offline y los errores 401/403/404/409/422 NO queman intentos.
   */
  consumesRetryBudget: boolean;
  /**
   * Indica si el servidor pudo haber aplicado la operación antes de perder la respuesta
   * (ej. corte de red tras envío, timeout o 5xx), exigiendo reconciliar vía GET antes de reenviar.
   */
  requiresReconciliation: boolean;
  /** Indica si requiere acción explícita del usuario/administrador (403, 404, 409, 422). */
  requiresIntervention: boolean;
  retryAfterMs: number | null;
  message: string;
  erroresCampos?: Record<string, string[]>;
  conflictType?: 'VERSION_MISMATCH' | 'DELETED_ON_SERVER';
}

export interface BackoffOptions {
  /** Número de intentos ya consumidos (0 para el primer reintento). */
  attempt: number;
  baseMs?: number;
  maxMs?: number;
  /** Tiempo en ms indicado por la cabecera HTTP `Retry-After` del servidor. */
  retryAfterMs?: number | null;
  /** Tope máximo para `Retry-After` (por defecto 10 minutos). */
  maxRetryAfterMs?: number;
  /** Factor de jitter simétrico [1 - jitterRatio, 1 + jitterRatio] (por defecto 0.25 = ±25%). */
  jitterRatio?: number;
  /** Generador aleatorio inyectable para pruebas deterministas (valor en [0, 1)). */
  random?: () => number;
}

const DEFAULT_BASE_BACKOFF_MS = 2_000;
const DEFAULT_MAX_BACKOFF_MS = 10 * 60 * 1_000;
const DEFAULT_JITTER_RATIO = 0.25;

/**
 * Calcula la espera con backoff exponencial + jitter proporcional acotado,
 * respetando `Retry-After` cuando el servidor lo envía (429 / 503).
 */
export function computeBackoffWithJitterMs(options: BackoffOptions): number {
  const baseMs = Math.max(0, options.baseMs ?? DEFAULT_BASE_BACKOFF_MS);
  const maxMs = Math.max(baseMs, options.maxMs ?? DEFAULT_MAX_BACKOFF_MS);
  const maxRetryAfterMs = Math.max(maxMs, options.maxRetryAfterMs ?? DEFAULT_MAX_BACKOFF_MS);
  const jitterRatio = Math.min(0.5, Math.max(0, options.jitterRatio ?? DEFAULT_JITTER_RATIO));
  const randomFn = options.random ?? Math.random;

  if (
    typeof options.retryAfterMs === 'number' &&
    Number.isFinite(options.retryAfterMs) &&
    options.retryAfterMs > 0
  ) {
    // Respetar Retry-After como piso mínimo y añadir un pequeño jitter positivo para evitar estampidas
    const boundedFloor = Math.min(options.retryAfterMs, maxRetryAfterMs);
    const positiveJitterCap = Math.min(1_000, Math.round(boundedFloor * 0.15));
    const jitter = Math.floor(randomFn() * (positiveJitterCap + 1));
    return Math.min(maxRetryAfterMs, boundedFloor + jitter);
  }

  if (baseMs === 0) {
    return 0;
  }

  const safeAttempt = Math.max(0, Math.floor(options.attempt));
  const exponential = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
  const spread = exponential * jitterRatio;
  const offset = (randomFn() * 2 - 1) * spread;
  const withJitter = Math.round(exponential + offset);
  return Math.max(Math.min(250, baseMs), Math.min(maxMs, withJitter));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractFieldErrors(body: Record<string, unknown> | null): Record<string, string[]> | undefined {
  if (!body) return undefined;
  const raw = body.errors ?? body.erroresCampos;
  if (!isPlainRecord(raw)) return undefined;

  const normalized: Record<string, string[]> = {};
  for (const [field, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      const msgs = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (msgs.length > 0) normalized[field] = msgs;
    } else if (typeof value === 'string' && value.trim().length > 0) {
      normalized[field] = [value.trim()];
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/**
 * Clasifica un error HTTP/transporte en una política explícita compartida por
 * `SyncHttpClient`, `PushSyncEngine` y `SyncPullEngine`.
 */
export function classifySyncError(
  err: unknown,
  context?: { phase?: 'push' | 'pull' | 'reconcile'; isOnline?: boolean }
): SyncErrorPolicy {
  const isOnline =
    context?.isOnline !== undefined
      ? context.isOnline
      : typeof navigator === 'undefined'
        ? true
        : navigator.onLine;
  const isPushPhase = context?.phase === 'push';

  if (err instanceof ApiError) {
    const body = isPlainRecord(err.data) ? err.data : null;

    // Timeout explícito (AbortSignal.timeout -> NET_TIMEOUT o HTTP 408)
    if (err.errorCode === 'NET_TIMEOUT' || err.status === 408) {
      return {
        category: 'TIMEOUT',
        httpStatus: err.status === 408 ? 408 : 0,
        retryable: true,
        consumesRetryBudget: true,
        requiresReconciliation: isPushPhase,
        requiresIntervention: false,
        retryAfterMs: err.retryAfterMs,
        message: err.message || 'Tiempo de espera agotado al comunicarse con el servidor.'
      };
    }

    // Error de conectividad / red caída (status 0)
    if (err.status === 0) {
      return {
        category: 'NETWORK_ERROR',
        httpStatus: 0,
        retryable: true,
        consumesRetryBudget: isOnline,
        requiresReconciliation: isPushPhase,
        requiresIntervention: false,
        retryAfterMs: null,
        message: err.message || 'Error de conexión con el servidor.'
      };
    }

    // 401 Unauthorized: sesión expirada o revocada
    if (err.status === 401) {
      return {
        category: 'AUTH_EXPIRED',
        httpStatus: 401,
        retryable: false,
        consumesRetryBudget: false,
        requiresReconciliation: false,
        requiresIntervention: true,
        retryAfterMs: null,
        message:
          err.message ||
          'Sesión expirada o no autenticada (401). Inicia sesión nuevamente para continuar sincronizando.'
      };
    }

    // 403 Forbidden: permisos insuficientes / membresía revocada -> conservar operación y pedir intervención
    if (err.status === 403) {
      return {
        category: 'FORBIDDEN',
        httpStatus: 403,
        retryable: false,
        consumesRetryBudget: false,
        requiresReconciliation: false,
        requiresIntervention: true,
        retryAfterMs: null,
        message:
          err.message ||
          'Permisos insuficientes sobre el rancho (403). Verifica tu membresía o solicita autorización; tus cambios locales permanecen seguros.'
      };
    }

    // 404 Not Found: recurso objetivo/padre inexistente en servidor
    if (err.status === 404) {
      return {
        category: 'NOT_FOUND',
        httpStatus: 404,
        retryable: false,
        consumesRetryBudget: false,
        requiresReconciliation: false,
        requiresIntervention: true,
        retryAfterMs: null,
        message:
          err.message ||
          'El registro o referencia solicitada no existe en el servidor (404). Requiere revisión antes de reintentar.'
      };
    }

    // 409 Conflict: concurrencia optimista vs restricción de integridad
    if (err.status === 409) {
      const conflictType = typeof body?.tipoConflicto === 'string' ? body.tipoConflicto : '';
      if (
        conflictType === 'DUPLICATE_OR_INVALID_REFERENCE' ||
        conflictType === 'EAR_TAG_UNAVAILABLE' ||
        conflictType === 'CONSTRAINT_VIOLATION' ||
        conflictType === 'IDEMPOTENCY_HASH_MISMATCH'
      ) {
        return {
          category: 'VALIDATION_ERROR',
          httpStatus: 409,
          retryable: false,
          consumesRetryBudget: false,
          requiresReconciliation: false,
          requiresIntervention: true,
          retryAfterMs: null,
          message: err.message || 'Restricción de integridad rechazada por el servidor (409).',
          erroresCampos: extractFieldErrors(body)
        };
      }

      return {
        category: 'CONFLICT',
        httpStatus: 409,
        retryable: false,
        consumesRetryBudget: false,
        requiresReconciliation: false,
        requiresIntervention: true,
        retryAfterMs: null,
        message: err.message || 'Conflicto de versión detectado en el servidor (409).',
        conflictType:
          conflictType === 'DELETED_ON_SERVER' ? 'DELETED_ON_SERVER' : 'VERSION_MISMATCH'
      };
    }

    // 422 Unprocessable Entity / 400 Bad Request: detalle de validación preservado
    if (err.status === 422 || err.status === 400) {
      if (err.status === 400 && /no está soportada para sincronización/i.test(err.message)) {
        return {
          category: 'SERVER_ERROR',
          httpStatus: 400,
          retryable: true,
          consumesRetryBudget: true,
          requiresReconciliation: false,
          requiresIntervention: false,
          retryAfterMs: null,
          message:
            'El servidor aún no habilita la sincronización para esta entidad. El registro permanece seguro en IndexedDB y en la cola pendiente.'
        };
      }

      return {
        category: 'VALIDATION_ERROR',
        httpStatus: err.status,
        retryable: false,
        consumesRetryBudget: false,
        requiresReconciliation: false,
        requiresIntervention: true,
        retryAfterMs: null,
        message: err.message || `Error de validación en el servidor (${err.status}).`,
        erroresCampos: extractFieldErrors(body)
      };
    }

    // 429 Too Many Requests: cuota/rate-limit -> reintento seguro respetando Retry-After
    if (err.status === 429) {
      return {
        category: 'RATE_LIMITED',
        httpStatus: 429,
        retryable: true,
        consumesRetryBudget: true,
        requiresReconciliation: false,
        requiresIntervention: false,
        retryAfterMs: err.retryAfterMs,
        message:
          err.message ||
          'Demasiadas solicitudes (429). La operación se reintentará automáticamente respetando Retry-After.'
      };
    }

    // 5xx Server Error: transitorio, pero en Push el servidor pudo haber persistido antes de fallar
    if (err.status >= 500) {
      return {
        category: 'SERVER_ERROR',
        httpStatus: err.status,
        retryable: true,
        consumesRetryBudget: true,
        requiresReconciliation: isPushPhase,
        requiresIntervention: false,
        retryAfterMs: err.retryAfterMs,
        message: err.message || `Error interno del servidor (HTTP ${err.status}).`
      };
    }

    return {
      category: 'UNKNOWN',
      httpStatus: err.status,
      retryable: false,
      consumesRetryBudget: false,
      requiresReconciliation: isPushPhase,
      requiresIntervention: true,
      retryAfterMs: err.retryAfterMs,
      message: err.message || `Error HTTP ${err.status} no clasificado.`
    };
  }

  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || /timeout|timed out|tiempo de espera/i.test(err.message)) {
      return {
        category: 'TIMEOUT',
        httpStatus: 0,
        retryable: true,
        consumesRetryBudget: true,
        requiresReconciliation: isPushPhase,
        requiresIntervention: false,
        retryAfterMs: null,
        message: err.message || 'Tiempo de espera agotado.'
      };
    }

    if (
      err.name === 'TypeError' ||
      /failed to fetch|network|conexión|offline|abort/i.test(err.message)
    ) {
      return {
        category: 'NETWORK_ERROR',
        httpStatus: 0,
        retryable: true,
        consumesRetryBudget: isOnline,
        requiresReconciliation: isPushPhase,
        requiresIntervention: false,
        retryAfterMs: null,
        message: err.message || 'Error de red durante la sincronización.'
      };
    }

    return {
      category: 'UNKNOWN',
      httpStatus: null,
      retryable: false,
      consumesRetryBudget: false,
      requiresReconciliation: isPushPhase,
      requiresIntervention: false,
      retryAfterMs: null,
      message: err.message
    };
  }

  return {
    category: 'UNKNOWN',
    httpStatus: null,
    retryable: false,
    consumesRetryBudget: false,
    requiresReconciliation: isPushPhase,
    requiresIntervention: false,
    retryAfterMs: null,
    message: 'Error inesperado durante la sincronización.'
  };
}
