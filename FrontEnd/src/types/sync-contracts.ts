import type {
  OutboxOperationType,
  SyncEntityName,
  SyncErrorCategory
} from '../lib/database/schema';

export type SyncErrorClassification = SyncErrorCategory;

/**
 * Resultados posibles reconocidos para una operación enviada al servidor.
 * Un HTTP 200 solo se considera confirmado si el cuerpo explícitamente devuelve
 * 'ACCEPTED' o 'ALREADY_PROCESSED' con su metadata válida.
 */
export type SyncOperationOutcome =
  | 'ACCEPTED'          // Operación aplicada por primera vez en el servidor
  | 'ALREADY_PROCESSED' // Idempotencia: idOperacion ya había sido procesado antes
  | 'CONFLICT'          // Versión base desactualizada o baja remota (HTTP 409)
  | 'VALIDATION_ERROR'  // Error de negocio o esquema (HTTP 400 / 422 / 409 restricción)
  | 'AUTH_EXPIRED'      // Sesión expirada o revocada (HTTP 401)
  | 'FORBIDDEN'         // Permisos insuficientes sobre el rancho (HTTP 403)
  | 'NOT_FOUND'         // Recurso o referencia inexistente en servidor (HTTP 404)
  | 'RATE_LIMITED'      // Cuota/rate-limit (HTTP 429 con Retry-After)
  | 'SERVER_ERROR'      // Error interno o indisponibilidad del servidor (HTTP 5xx)
  | 'NETWORK_ERROR'     // Caída de red / sin conectividad (status 0)
  | 'TIMEOUT'           // Tiempo de espera agotado (TimeoutError / HTTP 408)
  | 'TRANSIENT_ERROR'   // Alias compatible para errores transitorios genéricos
  | 'UNKNOWN_RESULT';   // Respuesta perdida o no concluyente tras el envío: requiere reconciliación

export type SyncOperationReconciliationStatus =
  | 'APPLIED'       // Servidor confirma que idOperacion fue aplicada (200 OK con contrato válido)
  | 'NOT_FOUND'     // Servidor confirma explícitamente que idOperacion no existe (404 con contrato not_found)
  | 'UNKNOWN'       // No fue posible determinar el estado (red, timeout, 5xx o respuesta no confiable)
  | 'AUTH_REQUIRED' // Sesión expirada (401)
  | 'FORBIDDEN';    // Permisos insuficientes sobre el rancho (403)

export interface SyncOperationReconciliationResultDto {
  idOperacion: string;
  status: SyncOperationReconciliationStatus;
  entidad?: SyncEntityName;
  idRegistro?: string | null;
  operacion?: string | null;
  versionServidor?: number | string | null;
  idCambio?: string | null;
  idRancho?: string | null;
  eliminado?: boolean;
  estadoServidor?: Record<string, unknown> | null;
  aplicadoEn?: string | null;
  consultadoEn?: string | null;
  codigoHttp?: number;
  categoriaError?: SyncErrorClassification;
  retryAfterMs?: number | null;
  mensaje?: string;
}

/**
 * DTO unitario de envío saliente (Push) hacia el servidor central.
 */
export interface SyncOperationRequestDto<TPayload = unknown> {
  idOperacion: string;
  entidad: SyncEntityName;
  idEntidad: string;
  remoteId?: string | number | null;
  ranchId?: string | null;
  idDispositivo?: string | null;
  tipoOperacion: OutboxOperationType;
  versionBase: number | string | null;
  payload: TPayload;
  fechaCreacionCliente: string;
}

export interface SyncConflictFieldDiffDto {
  campo: string;
  valorServidor: unknown;
  valorCliente: unknown;
}

/**
 * DTO de lote para envío ordenado de operaciones pendientes.
 */
export interface SyncBatchPushRequestDto {
  dispositivoId?: string;
  ranchId?: string;
  operaciones: SyncOperationRequestDto[];
}

/**
 * Respuesta tipada individual por operación procesada.
 */
export interface SyncOperationResultDto {
  idOperacion: string;
  entidad: SyncEntityName;
  idEntidad: string;
  resultado: SyncOperationOutcome;
  remoteId?: string | number | null;
  versionServidor?: number | string | null;
  estadoServidor?: Record<string, unknown> | null;
  tipoConflicto?: 'VERSION_MISMATCH' | 'DELETED_ON_SERVER';
  camposModificados?: SyncConflictFieldDiffDto[];
  mensaje?: string;
  erroresCampos?: Record<string, string[]>;
  categoriaError?: SyncErrorClassification;
  codigoHttp?: number;
  retryAfterMs?: number | null;
  procesadoEnServidor?: string;
}

/**
 * Respuesta tipada del endpoint de envío por lotes.
 */
export interface SyncBatchPushResponseDto {
  resultados: SyncOperationResultDto[];
  fechaServidor: string;
}

/**
 * DTO de solicitud para descarga incremental (Pull) paginada mediante cursor opaco.
 */
export interface SyncPullRequestDto {
  entidad: SyncEntityName;
  cursorOpaco: string | null;
  limite: number;
  ranchId?: string;
}

/**
 * Elemento individual de cambio remoto devuelto en la descarga incremental.
 */
export interface SyncRemoteChangeItemDto<TData = Record<string, unknown>> {
  remoteId: string | number;
  clientUuid?: string | null;
  /** UUID de operación Push que originó este cambio en servidor (para correlación sin falsos conflictos). */
  idOperacion?: string | null;
  operacion: 'UPSERT' | 'DELETE';
  versionServidor: number | string;
  datos: TData | null;
  eliminado: boolean;
  retiradoDelRancho?: boolean;
  actualizadoEnServidor: string;
}

/**
 * Respuesta paginada de descarga incremental con cursor opaco emitido por el servidor.
 */
export interface SyncPullResponseDto<TData = Record<string, unknown>> {
  entidad: SyncEntityName;
  cambios: SyncRemoteChangeItemDto<TData>[];
  siguienteCursorOpaco: string | null;
  hayMasPaginas: boolean;
  fechaServidor?: string;
}

/**
 * Configuración explícita de rutas reales de sincronización.
 * Permanece en null mientras el backend no exponga los endpoints.
 */
export interface SyncEndpointsConfig {
  pushEndpoint: string | null;
  pullEndpoint: string | null;
}

export interface BackendEndpointAvailability {
  animalesCrudEndpoint: string;
  animalesCrudDisponible: boolean;
  pushEndpoint: string | null;
  pushDisponible: boolean;
  pullEndpoint: string | null;
  pullDisponible: boolean;
}
