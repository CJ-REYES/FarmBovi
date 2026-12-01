import { hasActiveAuthSession } from '../../lib/api';
import { readSyncSession } from './sync-session';
import { DatabaseManager, db } from '../../lib/database/db';
import {
  MAX_PUSH_RETRY_ATTEMPTS,
  OutboxRepository
} from '../../lib/database/repositories/outbox.repository';
import { SyncMetadataRepository } from '../../lib/database/repositories/sync-metadata.repository';
import type { SyncEntityName } from '../../lib/database/schema';
import { StorageMonitor } from '../../lib/database/storage-monitor';
import { ConnectivityService } from '../connectivity.service';
import { MAX_MEDIA_UPLOAD_RETRIES, MediaSyncEngine } from './media-sync.engine';
import { SyncHttpClient } from './sync-http.client';
import { SyncEngine, type FullSyncCycleResult } from './sync-engine';
import { SyncCrossTabChannel, SyncCrossTabLock, type CrossTabSyncEvent } from './sync-lock';

export type GlobalSyncState =
  | 'offline'
  | 'syncing'
  | 'conflict'
  | 'error'
  | 'pending'
  | 'synced';

/** Estado de conectividad de red/servidor, estrictamente separado del estado de sincronización. */
export type ConnectivityState = 'online' | 'offline' | 'backend_unreachable';

/** Estado propio del motor de sincronización independiente de la conectividad. */
export type DetailedSyncState =
  | 'idle'
  | 'syncing'
  | 'pending'
  | 'retrying'
  | 'reconciling'
  | 'auth_required'
  | 'intervention_required'
  | 'conflict'
  | 'error'
  | 'synced';

export type SyncTriggerReason =
  | 'startup'
  | 'online_recovered'
  | 'app_resumed'
  | 'auth_changed'
  | 'background_sync'
  | 'manual'
  | 'local_mutation'
  | 'periodic_poll';

export interface AuthSessionChangeEvent {
  userId: string | null;
  hasOnlineSession: boolean;
  authMode?: 'bearer' | 'cookie' | 'offline-local' | null;
  triggerSyncIfOnline?: boolean;
}

export interface SyncQueueCounts {
  /** Total de operaciones locales no confirmadas en curso o recuperables (`queuedPending + processing + retryable + unknownResult`). */
  pendingOperationsCount: number;
  /** Operaciones en cola esperando envío (`estado === 'pending'`). */
  queuedPendingOperationsCount: number;
  /** Operaciones actualmente enviándose (`estado === 'processing'`). */
  processingOperationsCount: number;
  /** Operaciones confirmadas definitivamente en servidor (`estado === 'confirmed'`). */
  confirmedOperationsCount: number;
  /** Operaciones fallidas que requieren intervención o reintento manual (`estado === 'failed'`). */
  failedOperationsCount: number;
  /** Operaciones con error transitorio y reintento programado (`estado === 'retryable'`). */
  retryableOperationsCount: number;
  /** Operaciones enviadas sin respuesta definitiva, en reconciliación (`estado === 'unknown_result'`). */
  unknownResultOperationsCount: number;
  /** Operaciones que agotaron los reintentos automáticos sin descartarse. */
  exhaustedOperationsCount: number;
  /** Operaciones que requieren intervención explícita del usuario. */
  interventionRequiredCount: number;
  /** Operaciones en estado de conflicto de versión en Outbox (`estado === 'conflict'`). */
  conflictOperationsCount: number;
  pendingFilesCount: number;
  failedFilesCount: number;
  pendingConflictsCount: number;
}

export interface SyncSchedulerSnapshot {
  state: GlobalSyncState;
  stateLabel: string;
  /** Estado puro de conectividad de red/servidor (desacoplado del estado de la cola). */
  connectivityState: ConnectivityState;
  connectivityLabel: string;
  /** Estado puro de sincronización (independiente de si hay red en este instante). */
  syncState: DetailedSyncState;
  syncStateLabel: string;
  statusDetail: string;
  isOnline: boolean;
  isSyncing: boolean;
  authRequired: boolean;
  counts: SyncQueueCounts;
  /** Total real de elementos pendientes o recuperables (`pendingOperationsCount + pendingFilesCount`). */
  totalPendingWork: number;
  /** Total de elementos que requieren atención explícita (`failedOperationsCount + failedFilesCount + pendingConflictsCount`). */
  totalAttentionCount: number;
  /** Contador unificado de insignia global (`totalPendingWork + totalAttentionCount`) compartido por Topbar, MobileBottomNav, Badge y Dashboard. */
  totalBadgeCount: number;
  /** Indica si existe un problema accionable vigente (`authRequired` o `totalAttentionCount > 0`). */
  hasActionableIssue: boolean;
  /** Revisión monotónica del snapshot para refrescar vistas detalladas al instante tras cada transición. */
  statusRevision: number;
  pushEndpointReady: boolean;
  pullEndpointReady: boolean;
  lastTrigger: SyncTriggerReason | null;
  lastAttemptAt: string | null;
  lastCompletedSyncAt: string | null;
  lastDataChangeAt: string | null;
  lastCycleResult: FullSyncCycleResult | null;
  lastErrorMessage: string | null;
}

type SchedulerListener = () => void;

const FOREGROUND_POLL_INTERVAL_MS = 45_000;
const MUTATION_DEBOUNCE_MS = 1_500;
const RESUME_MIN_COOLDOWN_MS = 5_000;

/**
 * Límites mínimos de frecuencia por tipo de disparador para evitar tormentas
 * de solicitudes ante ráfagas de eventos (visibilitychange + focus + online + SW).
 * `manual`, `startup` y `auth_changed` nunca se bloquean artificialmente;
 * `online_recovered` siempre se permite inmediatamente al pasar de offline -> online.
 */
const TRIGGER_MIN_INTERVAL_MS: Record<SyncTriggerReason, number> = {
  manual: 0,
  startup: 0,
  auth_changed: 0,
  online_recovered: 1_500,
  local_mutation: 1_500,
  app_resumed: 5_000,
  background_sync: 5_000,
  periodic_poll: 30_000
};

const TRIGGER_PRIORITY: Record<SyncTriggerReason, number> = {
  manual: 7,
  auth_changed: 6,
  online_recovered: 5,
  startup: 4,
  app_resumed: 3,
  background_sync: 2,
  local_mutation: 1,
  periodic_poll: 0
};

const STATE_LABELS: Record<GlobalSyncState, string> = {
  offline: 'Sin conexión',
  syncing: 'Sincronizando',
  conflict: 'Conflicto',
  error: 'Error',
  pending: 'Pendiente',
  synced: 'Sincronizado'
};

const CONNECTIVITY_LABELS: Record<ConnectivityState, string> = {
  online: 'En línea',
  offline: 'Sin conexión',
  backend_unreachable: 'Sin conexión al servidor'
};

const SYNC_STATE_LABELS: Record<DetailedSyncState, string> = {
  idle: 'En espera',
  syncing: 'Sincronizando',
  pending: 'Cambios pendientes',
  retrying: 'Reintento programado',
  reconciling: 'Verificando con servidor',
  auth_required: 'Sesión expirada',
  intervention_required: 'Requiere intervención',
  conflict: 'Conflicto pendiente',
  error: 'Con errores',
  synced: 'Sincronizado'
};

function resolveConnectivityState(isOnline: boolean): ConnectivityState {
  if (isOnline) return 'online';
  if (typeof navigator !== 'undefined' && navigator.onLine) {
    return 'backend_unreachable';
  }
  return 'offline';
}

function createEmptyCounts(): SyncQueueCounts {
  return {
    pendingOperationsCount: 0,
    queuedPendingOperationsCount: 0,
    processingOperationsCount: 0,
    confirmedOperationsCount: 0,
    failedOperationsCount: 0,
    retryableOperationsCount: 0,
    unknownResultOperationsCount: 0,
    exhaustedOperationsCount: 0,
    interventionRequiredCount: 0,
    conflictOperationsCount: 0,
    pendingFilesCount: 0,
    failedFilesCount: 0,
    pendingConflictsCount: 0
  };
}

function computeDerivedMetrics(counts: SyncQueueCounts, authRequired: boolean) {
  const totalPendingWork = counts.pendingOperationsCount + counts.pendingFilesCount;
  const totalAttentionCount =
    counts.failedOperationsCount + counts.failedFilesCount + counts.pendingConflictsCount;
  const totalBadgeCount = totalPendingWork + totalAttentionCount;
  const hasActionableIssue = authRequired || totalAttentionCount > 0;
  return {
    totalPendingWork,
    totalAttentionCount,
    totalBadgeCount,
    hasActionableIssue
  };
}

function createInitialSnapshot(): SyncSchedulerSnapshot {
  const initialOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
  const endpoints = SyncHttpClient.getEndpointAvailability();
  const connectivityState: ConnectivityState = initialOnline ? 'online' : 'offline';
  const counts = createEmptyCounts();

  return {
    state: initialOnline ? 'pending' : 'offline',
    stateLabel: initialOnline ? 'Pendiente' : 'Sin conexión',
    connectivityState,
    connectivityLabel: CONNECTIVITY_LABELS[connectivityState],
    syncState: 'idle',
    syncStateLabel: SYNC_STATE_LABELS.idle,
    statusDetail: initialOnline
      ? 'Verificando estado local y conexión con el servidor…'
      : 'Trabajando sin conexión. Los cambios se guardan localmente.',
    isOnline: initialOnline,
    isSyncing: false,
    authRequired: false,
    counts,
    totalPendingWork: 0,
    totalAttentionCount: 0,
    totalBadgeCount: 0,
    hasActionableIssue: false,
    statusRevision: 0,
    pushEndpointReady: endpoints.pushDisponible,
    pullEndpointReady: endpoints.pullDisponible,
    lastTrigger: null,
    lastAttemptAt: null,
    lastCompletedSyncAt: null,
    lastDataChangeAt: null,
    lastCycleResult: null,
    lastErrorMessage: null
  };
}

let snapshot: SyncSchedulerSnapshot = createInitialSnapshot();
const listeners = new Set<SchedulerListener>();

let started = false;
let activeRunPromise: Promise<FullSyncCycleResult | null> | null = null;
let activeRunId = 0;
let queuedFollowUpTrigger: SyncTriggerReason | null = null;
let lastResumeTimestamp = 0;

/**
 * Control de generaciones monotónicas para:
 * - Impedir que una sincronización o lectura antigua sobrescriba el estado de una más nueva.
 * - Impedir que un ciclo iniciado bajo el usuario A escriba estado o siga ejecutándose tras
 *   cerrar sesión o cambiar al usuario B.
 */
let sessionEpoch = 0;
let stateReadSeq = 0;
let latestCommittedStateSeq = 0;
let syncRunSeq = 0;
let activeSessionUserId: string | null = (readSyncSession()?.userId ?? null);

let lastTriggerAttemptMs: Partial<Record<SyncTriggerReason, number>> = {};

let pollTimerId: number | null = null;
let retryTimerId: number | null = null;
let mutationDebounceTimerId: number | null = null;
let refreshDebounceTimerId: number | null = null;
let cleanupLifecycleListeners: (() => void) | null = null;
let detachDbHooks: (() => void) | null = null;
let attachedDbName: string | null = null;

function resolveActiveUserId(): string | null {
  return DatabaseManager.getActiveUserId() ?? readSyncSession()?.userId ?? activeSessionUserId;
}

function clearRetryTimer(): void {
  if (retryTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(retryTimerId);
    retryTimerId = null;
  }
}

function clearPendingDebounceTimers(): void {
  if (mutationDebounceTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(mutationDebounceTimerId);
    mutationDebounceTimerId = null;
  }
  if (refreshDebounceTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(refreshDebounceTimerId);
    refreshDebounceTimerId = null;
  }
}

function hasActionableSyncWork(counts: SyncQueueCounts): boolean {
  return (
    counts.pendingOperationsCount > 0 ||
    (counts.retryableOperationsCount ?? 0) > 0 ||
    (counts.unknownResultOperationsCount ?? 0) > 0 ||
    counts.pendingFilesCount > 0 ||
    counts.failedOperationsCount > 0 ||
    counts.failedFilesCount > 0
  );
}

function shouldThrottleTrigger(reason: SyncTriggerReason): boolean {
  const minInterval = TRIGGER_MIN_INTERVAL_MS[reason] ?? 0;
  if (minInterval <= 0) return false;

  // Recuperación real desde offline nunca se frena por ventana de rate-limit
  if (reason === 'online_recovered' && !snapshot.isOnline) {
    return false;
  }

  const lastAt = lastTriggerAttemptMs[reason];
  if (lastAt === undefined) return false;

  return Date.now() - lastAt < minInterval;
}

function queueFollowUpTrigger(reason: SyncTriggerReason): void {
  const queueableReasons: ReadonlySet<SyncTriggerReason> = new Set([
    'manual',
    'auth_changed',
    'online_recovered',
    'app_resumed',
    'local_mutation',
    'background_sync'
  ]);
  if (!queueableReasons.has(reason)) return;

  if (
    queuedFollowUpTrigger === null ||
    TRIGGER_PRIORITY[reason] >= TRIGGER_PRIORITY[queuedFollowUpTrigger]
  ) {
    queuedFollowUpTrigger = reason;
  }
}

function attachDbHooksIfNeeded(): void {
  if (!started || typeof window === 'undefined') return;
  if (DatabaseManager.isLocked()) {
    detachDbHooks?.();
    detachDbHooks = null;
    attachedDbName = null;
    return;
  }

  const currentDbName = DatabaseManager.getActiveDatabaseName();
  if (attachedDbName === currentDbName && detachDbHooks !== null) {
    return;
  }

  detachDbHooks?.();
  detachDbHooks = null;
  attachedDbName = null;

  const isCurrent = DatabaseManager.captureContext();
  const scheduleMutationCheck = () => {
    if (!isCurrent()) return;
    if (mutationDebounceTimerId !== null) {
      window.clearTimeout(mutationDebounceTimerId);
    }
    mutationDebounceTimerId = window.setTimeout(() => {
      mutationDebounceTimerId = null;
      if (isCurrent()) void SyncScheduler.handleLocalMutationDetected();
    }, MUTATION_DEBOUNCE_MS);
  };

  const scheduleCountRefreshOnly = () => {
    if (!isCurrent()) return;
    if (refreshDebounceTimerId !== null) {
      window.clearTimeout(refreshDebounceTimerId);
    }
    refreshDebounceTimerId = window.setTimeout(() => {
      refreshDebounceTimerId = null;
      if (isCurrent()) void SyncScheduler.refreshState();
    }, 250);
  };

  // Hooks de Dexie:
  // - SOLO nuevas operaciones creadas (`creating`) disparan sincronización automática.
  // - Actualizaciones/borrados internos de outbox/media/conflictos solo refrescan contadores UI
  //   para evitar bucles infinitos cuando PushSyncEngine actualiza estados/backoffs.
  const onNewOutboxItem = () => {
    window.setTimeout(scheduleMutationCheck, 100);
  };
  const onNewMediaItem = () => {
    window.setTimeout(scheduleMutationCheck, 100);
  };

  try {
    const outboxTable = db.outbox;
    const mediaTable = db.media;
    const conflictsTable = db.syncConflicts;

    outboxTable.hook('creating', onNewOutboxItem);
    outboxTable.hook('updating', scheduleCountRefreshOnly);
    outboxTable.hook('deleting', scheduleCountRefreshOnly);
    mediaTable.hook('creating', onNewMediaItem);
    mediaTable.hook('updating', scheduleCountRefreshOnly);
    conflictsTable.hook('creating', scheduleCountRefreshOnly);
    conflictsTable.hook('updating', scheduleCountRefreshOnly);

    attachedDbName = currentDbName;
    detachDbHooks = () => {
      try {
        outboxTable.hook('creating').unsubscribe(onNewOutboxItem);
        outboxTable.hook('updating').unsubscribe(scheduleCountRefreshOnly);
        outboxTable.hook('deleting').unsubscribe(scheduleCountRefreshOnly);
        mediaTable.hook('creating').unsubscribe(onNewMediaItem);
        mediaTable.hook('updating').unsubscribe(scheduleCountRefreshOnly);
        conflictsTable.hook('creating').unsubscribe(scheduleCountRefreshOnly);
        conflictsTable.hook('updating').unsubscribe(scheduleCountRefreshOnly);
      } catch {
        // Ignorar si la instancia previa ya fue cerrada
      }
    };
  } catch {
    // Base de datos bloqueada temporalmente; se volverá a enlazar al desbloquear o autenticar
  }
}

async function scheduleNextBackoffRetry(expectedEpoch: number): Promise<void> {
  clearRetryTimer();
  if (
    !started ||
    typeof window === 'undefined' ||
    !snapshot.isOnline ||
    !hasActiveAuthSession() ||
    DatabaseManager.isLocked() ||
    expectedEpoch !== sessionEpoch
  ) {
    return;
  }

  try {
    const scheduledOps = await db.outbox
      .filter((op) => op.estado === 'retryable' || op.estado === 'unknown_result')
      .toArray();
    if (expectedEpoch !== sessionEpoch) {
      return;
    }

    let earliestRetryMs: number | null = null;
    for (const op of scheduledOps) {
      const canSchedule =
        op.estado === 'unknown_result' || op.intentos < MAX_PUSH_RETRY_ATTEMPTS;
      if (op.proximoIntento && canSchedule) {
        const parsedMs = Date.parse(op.proximoIntento);
        if (!Number.isNaN(parsedMs) && (earliestRetryMs === null || parsedMs < earliestRetryMs)) {
          earliestRetryMs = parsedMs;
        }
      }
    }

    if (earliestRetryMs === null) {
      return;
    }

    const delayMs = Math.max(500, Math.min(earliestRetryMs - Date.now() + 250, 10 * 60 * 1000));
    retryTimerId = window.setTimeout(() => {
      retryTimerId = null;
      if (
        started &&
        expectedEpoch === sessionEpoch &&
        hasActiveAuthSession() &&
        (typeof navigator === 'undefined' || navigator.onLine)
      ) {
        void SyncScheduler.triggerSync('periodic_poll');
      }
    }, delayMs);
  } catch {
    // Ignorar errores de lectura durante cierre o reinicio de IndexedDB
  }
}

function emitSnapshot(next: SyncSchedulerSnapshot): void {
  const derived = computeDerivedMetrics(next.counts, next.authRequired);
  snapshot = {
    ...next,
    ...derived,
    statusRevision: snapshot.statusRevision + 1
  };
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      console.error('Error notificando estado de sincronización:', err);
    }
  }
}

function resolveDetailedSyncState(params: {
  isSyncing: boolean;
  authRequired?: boolean;
  counts: SyncQueueCounts;
  pushEndpointReady: boolean;
  pullEndpointReady: boolean;
  lastCompletedSyncAt: string | null;
}): DetailedSyncState {
  const {
    isSyncing,
    authRequired,
    counts,
    pushEndpointReady,
    pullEndpointReady,
    lastCompletedSyncAt
  } = params;

  if (isSyncing) return 'syncing';
  if (authRequired) return 'auth_required';
  if (counts.pendingConflictsCount > 0) return 'conflict';
  if ((counts.interventionRequiredCount ?? 0) > 0 || (counts.exhaustedOperationsCount ?? 0) > 0) {
    return 'intervention_required';
  }
  if (counts.failedOperationsCount > 0 || counts.failedFilesCount > 0) return 'error';
  if ((counts.unknownResultOperationsCount ?? 0) > 0) return 'reconciling';
  if ((counts.retryableOperationsCount ?? 0) > 0) return 'retrying';
  if (counts.pendingOperationsCount + counts.pendingFilesCount > 0) return 'pending';
  if (pushEndpointReady && pullEndpointReady && lastCompletedSyncAt !== null) return 'synced';
  return 'idle';
}

function resolveStateAndDetail(params: {
  isOnline: boolean;
  isSyncing: boolean;
  authRequired?: boolean;
  counts: SyncQueueCounts;
  pushEndpointReady: boolean;
  pullEndpointReady: boolean;
  lastCompletedSyncAt: string | null;
  lastErrorMessage: string | null;
}): {
  state: GlobalSyncState;
  connectivityState: ConnectivityState;
  syncState: DetailedSyncState;
  statusDetail: string;
} {
  const {
    isOnline,
    isSyncing,
    authRequired,
    counts,
    pushEndpointReady,
    pullEndpointReady,
    lastCompletedSyncAt,
    lastErrorMessage
  } = params;

  const connectivityState = resolveConnectivityState(isOnline);
  const syncState = resolveDetailedSyncState({
    isSyncing,
    authRequired,
    counts,
    pushEndpointReady,
    pullEndpointReady,
    lastCompletedSyncAt
  });
  const totalPending = counts.pendingOperationsCount + counts.pendingFilesCount;

  if (isSyncing) {
    return {
      state: 'syncing',
      connectivityState,
      syncState,
      statusDetail:
        totalPending > 0
          ? `Sincronizando ${counts.pendingOperationsCount} operación(es) y ${counts.pendingFilesCount} archivo(s)…`
          : 'Sincronizando cambios con el servidor…'
    };
  }

  if (!isOnline) {
    const prefix =
      connectivityState === 'backend_unreachable'
        ? 'Servidor no disponible temporalmente.'
        : 'Sin conexión a Internet.';
    return {
      state: 'offline',
      connectivityState,
      syncState,
      statusDetail:
        totalPending > 0
          ? `${prefix} ${counts.pendingOperationsCount} operación(es) y ${counts.pendingFilesCount} archivo(s) resguardados localmente.`
          : `${prefix} Puedes seguir trabajando offline.`
    };
  }

  if (authRequired) {
    return {
      state: 'error',
      connectivityState,
      syncState,
      statusDetail:
        lastErrorMessage ||
        'Sesión expirada (401). Inicia sesión nuevamente para continuar sincronizando.'
    };
  }

  if (counts.pendingConflictsCount > 0) {
    return {
      state: 'conflict',
      connectivityState,
      syncState,
      statusDetail: `Hay ${counts.pendingConflictsCount} conflicto(s) de versión pendientes de resolver.`
    };
  }

  if (counts.failedOperationsCount > 0 || counts.failedFilesCount > 0) {
    return {
      state: 'error',
      connectivityState,
      syncState,
      statusDetail:
        lastErrorMessage ||
        ((counts.exhaustedOperationsCount ?? 0) > 0
          ? `${counts.exhaustedOperationsCount} operación(es) agotaron los reintentos automáticos; puedes reconciliarlas sin perder datos.`
          : `${counts.failedOperationsCount} operación(es) y ${counts.failedFilesCount} archivo(s) requieren atención.`)
    };
  }

  if (totalPending > 0) {
    if (!pushEndpointReady) {
      return {
        state: 'pending',
        connectivityState,
        syncState,
        statusDetail: `${counts.pendingOperationsCount} operación(es) y ${counts.pendingFilesCount} archivo(s) esperando endpoint Push en backend.`
      };
    }
    if ((counts.unknownResultOperationsCount ?? 0) > 0) {
      return {
        state: 'pending',
        connectivityState,
        syncState,
        statusDetail: `Verificando confirmación del servidor para ${counts.unknownResultOperationsCount} operación(es).`
      };
    }
    if ((counts.retryableOperationsCount ?? 0) > 0) {
      return {
        state: 'pending',
        connectivityState,
        syncState,
        statusDetail: `${counts.retryableOperationsCount} operación(es) con reintento automático programado.`
      };
    }
    return {
      state: 'pending',
      connectivityState,
      syncState,
      statusDetail: `${counts.pendingOperationsCount} operación(es) y ${counts.pendingFilesCount} archivo(s) pendientes de envío.`
    };
  }

  // Solo mostrar 'synced' cuando Push y Pull completaron sus tareas correctamente
  if (pushEndpointReady && pullEndpointReady && lastCompletedSyncAt !== null) {
    return {
      state: 'synced',
      connectivityState,
      syncState,
      statusDetail: 'Todos los cambios locales y remotos están al día.'
    };
  }

  return {
    state: 'pending',
    connectivityState,
    syncState,
    statusDetail:
      !pushEndpointReady || !pullEndpointReady
        ? 'Sin cambios pendientes en cola; endpoints de sincronización pendientes en backend.'
        : 'Listo para comprobar cambios con el servidor.'
  };
}

async function readCountsFromIndexedDb(): Promise<{
  counts: SyncQueueCounts;
  latestServerTimestamp: string | null;
  entitiesWithActivePushIssues: Set<string>;
}> {
  const emptyResult = {
    counts: createEmptyCounts(),
    latestServerTimestamp: null,
    entitiesWithActivePushIssues: new Set<string>()
  };

  if (DatabaseManager.isLocked()) {
    return emptyResult;
  }

  let allOutbox;
  let activeMedia;
  let pendingConflictsCount;
  let checkpoints;
  try {
    [allOutbox, activeMedia, pendingConflictsCount, checkpoints] = await Promise.all([
      db.outbox.toArray(),
      db.media.filter((m) => !m.deletedAt).toArray(),
      db.syncConflicts.where('estadoResolucion').equals('pendiente').count(),
      db.syncCheckpoints.toArray()
    ]);
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'LocalDatabaseLockedError' || name === 'DatabaseClosedError') {
      return emptyResult;
    }
    throw err;
  }

  let queuedPendingOperationsCount = 0;
  let processingOperationsCount = 0;
  let confirmedOperationsCount = 0;
  let failedOperationsCount = 0;
  let retryableOperationsCount = 0;
  let unknownResultOperationsCount = 0;
  let exhaustedOperationsCount = 0;
  let interventionRequiredCount = 0;
  let conflictOperationsCount = 0;
  const entitiesWithActivePushIssues = new Set<string>();
  const pendingMediaIds = new Set(activeMedia.filter((file) => file.estadoArchivo !== 'subido').map((file) => file.id));

  for (const op of allOutbox) {
    if (op.reintentosAgotados && op.estado !== 'confirmed') {
      exhaustedOperationsCount++;
    }
    if (op.requiereIntervencion && op.estado !== 'confirmed') {
      interventionRequiredCount++;
    }
    // Una subida aparece en el Outbox para conservar el recibo y en multimedia
    // para conservar el binario. El usuario debe contarla una sola vez.
    if (op.entidad === 'media' && op.tipoOperacion === 'CREATE' && pendingMediaIds.has(op.idEntidad) &&
        op.estado !== 'confirmed' && op.estado !== 'conflict') {
      continue;
    }
    if (op.estado === 'pending') {
      queuedPendingOperationsCount++;
    } else if (op.estado === 'processing') {
      processingOperationsCount++;
    } else if (op.estado === 'retryable') {
      retryableOperationsCount++;
      entitiesWithActivePushIssues.add(op.entidad);
    } else if (op.estado === 'unknown_result') {
      unknownResultOperationsCount++;
      entitiesWithActivePushIssues.add(op.entidad);
    } else if (op.estado === 'confirmed') {
      confirmedOperationsCount++;
    } else if (op.estado === 'failed') {
      failedOperationsCount++;
      entitiesWithActivePushIssues.add(op.entidad);
    } else if (op.estado === 'conflict') {
      conflictOperationsCount++;
      entitiesWithActivePushIssues.add(op.entidad);
    }
  }

  // Total real de operaciones pendientes/recuperables: incluye pending, processing, retryable y unknown_result
  const pendingOperationsCount =
    queuedPendingOperationsCount +
    processingOperationsCount +
    retryableOperationsCount +
    unknownResultOperationsCount;

  let pendingFilesCount = 0;
  let failedFilesCount = 0;
  for (const media of activeMedia) {
    if (media.estadoArchivo === 'error_subida' &&
        (media.errorSubidaPermanente || media.intentosSubida >= MAX_MEDIA_UPLOAD_RETRIES)) {
      failedFilesCount++;
    } else if (media.estadoArchivo !== 'subido') {
      pendingFilesCount++;
    }
  }

  let latestServerTimestamp: string | null = null;
  for (const cp of checkpoints) {
    if (
      cp.ultimaFechaServidor &&
      (!latestServerTimestamp || cp.ultimaFechaServidor > latestServerTimestamp)
    ) {
      latestServerTimestamp = cp.ultimaFechaServidor;
    }
  }

  return {
    counts: {
      pendingOperationsCount,
      queuedPendingOperationsCount,
      processingOperationsCount,
      confirmedOperationsCount,
      failedOperationsCount,
      retryableOperationsCount,
      unknownResultOperationsCount,
      exhaustedOperationsCount,
      interventionRequiredCount,
      conflictOperationsCount,
      pendingFilesCount,
      failedFilesCount,
      pendingConflictsCount
    },
    latestServerTimestamp,
    entitiesWithActivePushIssues
  };
}

async function tryRegisterProgressiveBackgroundSync(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.ready;
    const syncManager = (
      registration as ServiceWorkerRegistration & {
        sync?: { register: (tag: string) => Promise<void> };
      }
    ).sync;

    if (syncManager && typeof syncManager.register === 'function') {
      await syncManager.register('farmbovi-sync');
    }
  } catch {
    // Background Sync no disponible o bloqueado por políticas del navegador (ej. iOS Safari/Firefox);
    // la recuperación en primer plano (arranque, online, visibilitychange/focus/pageshow) garantiza la ejecución.
  }
}

export const SyncScheduler = {
  subscribe(listener: SchedulerListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  /**
   * Suscribe una vista/contexto a cambios reales de datos producidos por sincronización
   * (tanto ciclos completos como descargas Pull parciales y sincronizaciones completadas en otra pestaña).
   */
  subscribeToDataUpdates(
    entities: readonly SyncEntityName[],
    onDataUpdated: () => void
  ): () => void {
    const entitySet = new Set<SyncEntityName>(entities);
    let previousSyncAt = snapshot.lastCompletedSyncAt;
    let previousDataChangeAt = snapshot.lastDataChangeAt;
    let previousCycleFinishedAt = snapshot.lastCycleResult?.finishedAt ?? null;

    return this.subscribe(() => {
      const nextSyncAt = snapshot.lastCompletedSyncAt;
      const nextDataChangeAt = snapshot.lastDataChangeAt;
      const cycle = snapshot.lastCycleResult;
      const nextCycleFinishedAt = cycle?.finishedAt ?? null;

      if (nextSyncAt && nextSyncAt !== previousSyncAt) {
        previousSyncAt = nextSyncAt;
        previousDataChangeAt = nextDataChangeAt;
        previousCycleFinishedAt = nextCycleFinishedAt;
        onDataUpdated();
        return;
      }

      if (cycle && nextCycleFinishedAt && nextCycleFinishedAt !== previousCycleFinishedAt) {
        previousCycleFinishedAt = nextCycleFinishedAt;
        previousDataChangeAt = nextDataChangeAt;
        const pullTouchedEntities = cycle.pull.some(
          (item) =>
            entitySet.has(item.entidad) &&
            (item.appliedCount > 0 || item.deletedCount > 0 || item.conflictCount > 0)
        );
        const pushTouchedState =
          cycle.push.confirmedCount > 0 ||
          (entitySet.has('cattle') && (cycle.push.repairedCattleCount ?? 0) > 0) ||
          cycle.push.conflictCount > 0 ||
          cycle.push.validationErrorCount > 0 ||
          (cycle.push.forbiddenCount ?? 0) > 0 ||
          (cycle.push.notFoundErrorCount ?? 0) > 0 ||
          (cycle.push.unknownResultCount ?? 0) > 0;
        const mediaTouchedState = entitySet.has('media') && cycle.media &&
          (cycle.media.uploadedCount > 0 || cycle.media.deletedCount > 0 ||
            cycle.media.pulledCount > 0 || cycle.media.errorCount > 0);

        if (pullTouchedEntities || pushTouchedState || mediaTouchedState) {
          onDataUpdated();
        }
        return;
      }

      if (nextDataChangeAt && nextDataChangeAt !== previousDataChangeAt) {
        previousDataChangeAt = nextDataChangeAt;
        onDataUpdated();
      }
    });
  },

  getSnapshot(): SyncSchedulerSnapshot {
    return snapshot;
  },

  isStarted(): boolean {
    return started;
  },

  getSessionEpoch(): number {
    return sessionEpoch;
  },

  /** Utilidad para pruebas deterministas de rate limiting y enfriamiento. */
  resetRateLimitsForTests(): void {
    lastTriggerAttemptMs = {};
    lastResumeTimestamp = 0;
  },

  /**
   * Notifica cambios en el ciclo de vida de autenticación (login, logout, bloqueo,
   * cambio de cuenta, desbloqueo offline o renovación de sesión).
   * Garantiza aislamiento total entre cuentas y evita que un ciclo de la sesión previa
   * sobrescriba indicadores o ejecute operaciones del nuevo usuario.
   */
  handleAuthSessionChanged(event: AuthSessionChangeEvent): void {
    const previousUserId = activeSessionUserId;
    const userChanged = event.userId !== previousUserId;
    const sessionLost = !event.userId || (!event.hasOnlineSession && event.authMode !== 'offline-local');
    const gainedOnlineSession =
      Boolean(event.userId) &&
      event.hasOnlineSession &&
      (userChanged || !snapshot.isOnline || snapshot.authRequired || event.triggerSyncIfOnline === true);

    activeSessionUserId = event.userId;

    if (userChanged || sessionLost) {
      sessionEpoch += 1;
      stateReadSeq += 1;
      latestCommittedStateSeq = stateReadSeq;
      activeRunPromise = null;
      activeRunId = 0;
      queuedFollowUpTrigger = null;
      lastTriggerAttemptMs = {};
      clearRetryTimer();
      clearPendingDebounceTimers();
      SyncCrossTabLock.releaseOwnedLocalLease();

      // Restablecer estado derivado del usuario anterior antes de leer la BD del nuevo usuario
      const baseOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
      const endpoints = SyncHttpClient.getEndpointAvailability();
      const emptyCounts = createEmptyCounts();
      const resolved = resolveStateAndDetail({
        isOnline: baseOnline,
        isSyncing: false,
        authRequired: false,
        counts: emptyCounts,
        pushEndpointReady: endpoints.pushDisponible,
        pullEndpointReady: endpoints.pullDisponible,
        lastCompletedSyncAt: null,
        lastErrorMessage: null
      });

      emitSnapshot({
        ...snapshot,
        state: resolved.state,
        stateLabel: STATE_LABELS[resolved.state],
        connectivityState: resolved.connectivityState,
        connectivityLabel: CONNECTIVITY_LABELS[resolved.connectivityState],
        syncState: resolved.syncState,
        syncStateLabel: SYNC_STATE_LABELS[resolved.syncState],
        statusDetail: resolved.statusDetail,
        isOnline: baseOnline,
        isSyncing: false,
        authRequired: false,
        counts: emptyCounts,
        totalPendingWork: 0,
        pushEndpointReady: endpoints.pushDisponible,
        pullEndpointReady: endpoints.pullDisponible,
        lastTrigger: event.userId ? 'auth_changed' : null,
        lastAttemptAt: null,
        lastCompletedSyncAt: null,
        lastDataChangeAt: null,
        lastCycleResult: null,
        lastErrorMessage: null
      });
    }

    // Re-enlazar hooks de Dexie si DatabaseManager cambió de base de datos por cuenta
    attachDbHooksIfNeeded();

    if (event.hasOnlineSession && event.userId) {
      void this.refreshState(typeof navigator !== 'undefined' ? navigator.onLine : true);
      if (
        started &&
        gainedOnlineSession &&
        (event.triggerSyncIfOnline ?? true) &&
        (typeof navigator === 'undefined' || navigator.onLine)
      ) {
        void this.triggerSync('auth_changed');
      }
    } else {
      void this.refreshState();
    }
  },

  /**
   * Procesa la notificación enviada por otra pestaña al terminar su ciclo de sincronización.
   */
  handleCrossTabSyncEvent(event: CrossTabSyncEvent): void {
    const currentUserId = resolveActiveUserId();
    if (event.userId && currentUserId && event.userId !== currentUserId) {
      // Evento de otra cuenta: ignorar estrictamente
      return;
    }

    const mySessionEpoch = sessionEpoch;
    const isNewerCompleted =
      event.allTasksCompleted &&
      (!snapshot.lastCompletedSyncAt || event.finishedAt > snapshot.lastCompletedSyncAt);
    const isNewerDataChange =
      (event.hasDataChanges || event.allTasksCompleted) &&
      (!snapshot.lastDataChangeAt || event.finishedAt > snapshot.lastDataChangeAt);

    if (isNewerCompleted || isNewerDataChange) {
      const commitSeq = ++stateReadSeq;
      latestCommittedStateSeq = commitSeq;
      if (mySessionEpoch === sessionEpoch) {
        emitSnapshot({
          ...snapshot,
          lastCompletedSyncAt: isNewerCompleted
            ? event.finishedAt
            : snapshot.lastCompletedSyncAt,
          lastDataChangeAt: isNewerDataChange ? event.finishedAt : snapshot.lastDataChangeAt
        });
      }
    }

    void this.refreshState(true);
  },

  /**
   * Recalcula los contadores reales desde IndexedDB sin bloquear la UI.
   * Protegido contra sobreescritura por lecturas o sesiones antiguas.
   */
  async refreshState(overrideOnline?: boolean): Promise<SyncSchedulerSnapshot> {
    const mySessionEpoch = sessionEpoch;
    const myReadSeq = ++stateReadSeq;

    const { counts, latestServerTimestamp, entitiesWithActivePushIssues } =
      await readCountsFromIndexedDb();

    // Limpiar errores persistidos de fase push en syncMetadata para entidades ya resueltas/confirmadas
    if (!DatabaseManager.isLocked()) {
      await SyncMetadataRepository.reconcileStalePushErrors(entitiesWithActivePushIssues).catch(
        () => 0
      );
    }

    // Si cambió la sesión o un estado más reciente ya fue confirmado mientras leíamos IndexedDB, no sobrescribir
    if (mySessionEpoch !== sessionEpoch || myReadSeq < latestCommittedStateSeq) {
      return snapshot;
    }

    const endpoints = SyncHttpClient.getEndpointAvailability();
    const isOnline = overrideOnline !== undefined ? overrideOnline : snapshot.isOnline;

    const lastCompletedSyncAt =
      snapshot.lastCompletedSyncAt ??
      (endpoints.pushDisponible && endpoints.pullDisponible ? latestServerTimestamp : null);

    // Si el usuario volvió a autenticarse o pasó a offline, limpiar bandera transitoria de 401
    const effectiveAuthRequired =
      overrideOnline === true && hasActiveAuthSession() ? false : snapshot.authRequired;

    // Nunca conservar mensajes de error obsoletos cuando ya no existen fallos, conflictos ni 401 activos
    const hasActiveIssues =
      effectiveAuthRequired ||
      counts.failedOperationsCount > 0 ||
      counts.failedFilesCount > 0 ||
      counts.pendingConflictsCount > 0;
    const effectiveLastError = hasActiveIssues ? snapshot.lastErrorMessage : null;

    const { state, connectivityState, syncState, statusDetail } = resolveStateAndDetail({
      isOnline,
      isSyncing: activeRunPromise !== null,
      authRequired: effectiveAuthRequired,
      counts,
      pushEndpointReady: endpoints.pushDisponible,
      pullEndpointReady: endpoints.pullDisponible,
      lastCompletedSyncAt,
      lastErrorMessage: effectiveLastError
    });

    latestCommittedStateSeq = myReadSeq;

    const next: SyncSchedulerSnapshot = {
      ...snapshot,
      state,
      stateLabel: STATE_LABELS[state],
      connectivityState,
      connectivityLabel: CONNECTIVITY_LABELS[connectivityState],
      syncState,
      syncStateLabel: SYNC_STATE_LABELS[syncState],
      statusDetail,
      isOnline,
      isSyncing: activeRunPromise !== null,
      authRequired: effectiveAuthRequired,
      counts,
      totalPendingWork: counts.pendingOperationsCount + counts.pendingFilesCount,
      pushEndpointReady: endpoints.pushDisponible,
      pullEndpointReady: endpoints.pullDisponible,
      lastCompletedSyncAt,
      lastErrorMessage: effectiveLastError
    };

    emitSnapshot(next);
    return snapshot;
  },

  /**
   * Inicia el planificador y lo conecta a todos los puntos del ciclo de vida de la app:
   * arranque, recuperación de red, reanudación de visibilidad/foco/pageshow,
   * mensajes de Background Sync del Service Worker, coordinación entre pestañas,
   * cambios en IndexedDB y sondeo periódico en primer plano.
   */
  start(): void {
    if (started || typeof window === 'undefined') {
      return;
    }
    started = true;
    activeSessionUserId = resolveActiveUserId();

    attachDbHooksIfNeeded();

    // 1. Recuperación y pérdida de conexión de red
    const handleOnline = () => {
      void this.triggerSync('online_recovered');
    };

    const handleOffline = () => {
      clearRetryTimer();
      void this.refreshState(false);
    };

    // 2. Reanudación de la aplicación después de estar suspendida o en segundo plano
    const handleResumeCheck = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastResumeTimestamp < RESUME_MIN_COOLDOWN_MS) return;
      lastResumeTimestamp = now;
      void this.handleAppResumed();
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        const now = Date.now();
        if (now - lastResumeTimestamp < RESUME_MIN_COOLDOWN_MS) return;
        lastResumeTimestamp = now;
        void this.handleAppResumed();
      }
    };

    // 3. Suscripción a sondas de ConnectivityService
    const unsubscribeConnectivity = ConnectivityService.subscribe((probe) => {
      const wasOffline = !snapshot.isOnline;
      if (probe.isOnline && wasOffline) {
        void this.triggerSync('online_recovered');
      } else if (!probe.isOnline && snapshot.isOnline) {
        clearRetryTimer();
        void this.refreshState(false);
      }
    });

    // 4. Mensajes del Service Worker (`BACKGROUND_SYNC_REQUESTED`)
    const handleServiceWorkerMessage = (event: MessageEvent<{ type?: string }>) => {
      if (event.data?.type === 'BACKGROUND_SYNC_REQUESTED') {
        void this.handleBackgroundSyncRequested();
      }
    };
    const swContainer =
      typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? navigator.serviceWorker
        : null;
    if (swContainer && typeof swContainer.addEventListener === 'function') {
      swContainer.addEventListener('message', handleServiceWorkerMessage as EventListener);
    }

    // 5. Coordinación entre pestañas (BroadcastChannel + respaldo localStorage)
    const unsubscribeCrossTab = SyncCrossTabChannel.subscribe((event) => {
      this.handleCrossTabSyncEvent(event);
    });

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleResumeCheck);
    window.addEventListener('focus', handleResumeCheck);
    window.addEventListener('pageshow', handlePageShow);

    // 6. Sondeo periódico en primer plano (independiente de Background Sync)
    pollTimerId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void this.handlePeriodicPoll();
      }
    }, FOREGROUND_POLL_INTERVAL_MS);

    cleanupLifecycleListeners = () => {
      detachDbHooks?.();
      detachDbHooks = null;
      attachedDbName = null;

      unsubscribeConnectivity();
      unsubscribeCrossTab();
      if (swContainer && typeof swContainer.removeEventListener === 'function') {
        swContainer.removeEventListener('message', handleServiceWorkerMessage as EventListener);
      }

      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleResumeCheck);
      window.removeEventListener('focus', handleResumeCheck);
      window.removeEventListener('pageshow', handlePageShow);

      if (pollTimerId !== null) {
        window.clearInterval(pollTimerId);
        pollTimerId = null;
      }
      clearRetryTimer();
      clearPendingDebounceTimers();
    };

    // 7. Revisión inmediata al iniciar GanaBivi
    void this.handleAppStartup();
  },

  stop(): void {
    queuedFollowUpTrigger = null;
    lastTriggerAttemptMs = {};
    lastResumeTimestamp = 0;
    activeSessionUserId = null;
    clearRetryTimer();
    clearPendingDebounceTimers();
    if (!started) return;
    started = false;
    cleanupLifecycleListeners?.();
    cleanupLifecycleListeners = null;
  },

  async handleAppStartup(): Promise<void> {
    if (DatabaseManager.isLocked()) return;
    const mySessionEpoch = sessionEpoch;
    attachDbHooksIfNeeded();

    // 1. Recuperar integridad local tras cualquier cierre inesperado (operaciones `processing`,
    //    archivos `subiendo`, trabajos IA interrumpidos y desalineaciones entidad<->Outbox<->conflicto)
    await SyncCrossTabLock.runExclusive(async () => {
      if (mySessionEpoch !== sessionEpoch) return;
      await Promise.all([
        StorageMonitor.verifyAndRecoverIntegrity(new Set()),
        MediaSyncEngine.recoverInterruptedUploads()
      ]);
    }, { userId: resolveActiveUserId() });

    if (mySessionEpoch !== sessionEpoch) return;

    // 2. Solicitar almacenamiento persistente del navegador y revisar cuota
    void StorageMonitor.initPersistenceAndCheck();

    // Sin sesión JWT/cookie activa no iniciar sondeos automáticos contra endpoints protegidos
    if (!hasActiveAuthSession()) {
      await this.refreshState();
      return;
    }

    const probe = await ConnectivityService.checkBackendAvailability();
    if (mySessionEpoch !== sessionEpoch) return;

    const current = await this.refreshState(probe.isOnline);
    if (mySessionEpoch !== sessionEpoch) return;

    if (probe.isOnline) {
      if (
        hasActionableSyncWork(current.counts) ||
        (current.pushEndpointReady && current.pullEndpointReady)
      ) {
        await this.triggerSync('startup');
      } else {
        void scheduleNextBackoffRetry(mySessionEpoch);
      }
    } else if (current.totalPendingWork > 0) {
      await tryRegisterProgressiveBackgroundSync();
    }
  },

  async handleAppResumed(): Promise<void> {
    const mySessionEpoch = sessionEpoch;
    attachDbHooksIfNeeded();

    if (!hasActiveAuthSession()) {
      await this.refreshState();
      return;
    }

    const probe = await ConnectivityService.checkBackendAvailability();
    if (mySessionEpoch !== sessionEpoch) return;

    const current = await this.refreshState(probe.isOnline);
    if (mySessionEpoch !== sessionEpoch) return;

    // Al volver de segundo plano comprobamos SIEMPRE el estado real (pendientes, unknown_result,
    // fallidas/reintentables y cambios remotos Pull) si hay conectividad y sesión activa.
    if (
      probe.isOnline &&
      (hasActionableSyncWork(current.counts) ||
        (current.pushEndpointReady && current.pullEndpointReady))
    ) {
      await this.triggerSync('app_resumed');
    } else if (!probe.isOnline && current.totalPendingWork > 0) {
      await tryRegisterProgressiveBackgroundSync();
    }
  },

  async handleBackgroundSyncRequested(): Promise<void> {
    if (!hasActiveAuthSession() || DatabaseManager.isLocked()) {
      await this.refreshState();
      return;
    }
    await this.triggerSync('background_sync');
  },

  async handleLocalMutationDetected(): Promise<void> {
    if (activeRunPromise) {
      queueFollowUpTrigger('local_mutation');
      return;
    }
    const current = await this.refreshState();
    if (current.totalPendingWork === 0) return;

    if (!current.isOnline) {
      await tryRegisterProgressiveBackgroundSync();
      return;
    }

    if (!hasActiveAuthSession()) return;

    const readyOps = await OutboxRepository.getDispatchableOperations();
    if (readyOps.length === 0 && current.counts.pendingFilesCount === 0) {
      return;
    }

    await this.triggerSync('local_mutation');
  },

  async handlePeriodicPoll(): Promise<void> {
    if (!hasActiveAuthSession() || activeRunPromise || DatabaseManager.isLocked()) {
      return;
    }

    const probe = await ConnectivityService.checkBackendAvailability();
    const current = await this.refreshState(probe.isOnline);

    if (
      probe.isOnline &&
      (hasActionableSyncWork(current.counts) ||
        (current.pushEndpointReady && current.pullEndpointReady))
    ) {
      await this.triggerSync('periodic_poll');
    }
  },

  /**
   * Inicia una sincronización manual explícita desde la interfaz de usuario.
   */
  async triggerManualSync(): Promise<FullSyncCycleResult | null> {
    return await this.triggerSync('manual');
  },

  /**
   * Restablece todas las operaciones fallidas conservando su `idOperacion` original
   * y dispara un ciclo inmediato de sincronización Push + Pull.
   */
  async retryFailedOperations(): Promise<FullSyncCycleResult | null> {
    await OutboxRepository.resetAllFailedForRetry();
    await this.refreshState();
    return await this.triggerSync('manual');
  },

  /**
   * Reconcilia explícitamente operaciones que agotaron sus reintentos automáticos
   * verificando primero contra `GET /api/sync/operaciones/{idOperacion}` sin perder datos.
   */
  async reconcileExhaustedOperations(): Promise<FullSyncCycleResult | null> {
    await OutboxRepository.reconcileExhaustedOperations();
    await this.refreshState();
    return await this.triggerSync('manual');
  },

  /**
   * Ejecuta un ciclo único de sincronización evitando concurrencia simultánea,
   * respetando límites de frecuencia, aislamiento por usuario y protección contra
   * sobreescritura por sincronizaciones antiguas.
   */
  async triggerSync(reason: SyncTriggerReason): Promise<FullSyncCycleResult | null> {
    if (DatabaseManager.isLocked()) {
      await this.refreshState();
      return null;
    }

    if (activeRunPromise) {
      // Si ya hay una sincronización en curso, registrar seguimiento único priorizado sin duplicar procesos
      queueFollowUpTrigger(reason);
      return await activeRunPromise;
    }

    if (shouldThrottleTrigger(reason)) {
      return null;
    }

    const mySessionEpoch = sessionEpoch;
    const expectedUserId = resolveActiveUserId();
    lastTriggerAttemptMs[reason] = Date.now();

    const probe = await ConnectivityService.checkBackendAvailability();
    if (mySessionEpoch !== sessionEpoch) {
      return null;
    }
    if (!probe.isOnline) {
      await this.refreshState(false);
      await tryRegisterProgressiveBackgroundSync();
      return null;
    }

    // Otra llamada pudo iniciar mientras esperábamos el probe de conectividad
    if (activeRunPromise) {
      queueFollowUpTrigger(reason);
      return await activeRunPromise;
    }

    const myRunId = ++syncRunSeq;
    activeRunId = myRunId;

    const runPromise = (async () => {
      const attemptAt = new Date().toISOString();
      const preCounts = await readCountsFromIndexedDb();
      if (mySessionEpoch !== sessionEpoch) {
        return null;
      }
      const endpoints = SyncHttpClient.getEndpointAvailability();

      const syncingDetail = resolveStateAndDetail({
        isOnline: true,
        isSyncing: true,
        counts: preCounts.counts,
        pushEndpointReady: endpoints.pushDisponible,
        pullEndpointReady: endpoints.pullDisponible,
        lastCompletedSyncAt: snapshot.lastCompletedSyncAt,
        lastErrorMessage: null
      });

      const preCommitSeq = ++stateReadSeq;
      latestCommittedStateSeq = preCommitSeq;

      emitSnapshot({
        ...snapshot,
        state: 'syncing',
        stateLabel: STATE_LABELS.syncing,
        connectivityState: syncingDetail.connectivityState,
        connectivityLabel: CONNECTIVITY_LABELS[syncingDetail.connectivityState],
        syncState: syncingDetail.syncState,
        syncStateLabel: SYNC_STATE_LABELS[syncingDetail.syncState],
        statusDetail: syncingDetail.statusDetail,
        isOnline: true,
        isSyncing: true,
        authRequired: false,
        counts: preCounts.counts,
        totalPendingWork:
          preCounts.counts.pendingOperationsCount + preCounts.counts.pendingFilesCount,
        pushEndpointReady: endpoints.pushDisponible,
        pullEndpointReady: endpoints.pullDisponible,
        lastTrigger: reason,
        lastAttemptAt: attemptAt,
        lastErrorMessage: null
      });

      let cycleResult: FullSyncCycleResult | null = null;
      let cycleError: string | null = null;
      let skippedByOtherTab = false;

      try {
        cycleResult = await SyncEngine.sync({
          ignoreReconciliationBackoff:
            reason === 'online_recovered' ||
            reason === 'manual' ||
            reason === 'startup' ||
            reason === 'app_resumed' ||
            reason === 'auth_changed' ||
            reason === 'background_sync',
          expectedUserId,
          isSessionStillValid: () => mySessionEpoch === sessionEpoch
        });

        if (mySessionEpoch !== sessionEpoch) {
          return null;
        }

        if (!cycleResult) {
          const skipReason = SyncEngine.getLastSkipReason();
          if (skipReason === 'session_changed') {
            return null;
          }
          if (skipReason === 'locked_by_other_tab') {
            skippedByOtherTab = true;
            cycleError = null;
          } else {
            const isNowOffline =
              skipReason === 'offline' ||
              (typeof navigator !== 'undefined' && !navigator.onLine);
            cycleError = isNowOffline
              ? null
              : 'No fue posible completar el ciclo de sincronización.';
          }
        } else if (cycleResult.authRequired || cycleResult.push.status === 'auth_required') {
          cycleError =
            'Sesión expirada (401). Inicia sesión nuevamente para continuar sincronizando.';
        } else if (cycleResult.offlineInterrupted || cycleResult.push.status === 'offline') {
          cycleError = null;
        } else if (!cycleResult.allTasksCompleted) {
          if (!endpoints.pushDisponible || !endpoints.pullDisponible) {
            cycleError = null; // Pendiente de endpoints en backend, no es error fatal
          } else if (!cycleResult.pushCompleted) {
            const hasPermanentPushError =
              cycleResult.push.validationErrorCount > 0 ||
              (cycleResult.push.forbiddenCount ?? 0) > 0 ||
              (cycleResult.push.notFoundErrorCount ?? 0) > 0 ||
              cycleResult.push.conflictCount > 0;
            // Si solo quedan operaciones recuperables (`unknown_result` o `retryable`), no fijar error falso
            cycleError = hasPermanentPushError
              ? 'Algunas operaciones requieren revisión antes de sincronizarse.'
              : null;
          } else if (!cycleResult.pullCompleted) {
            cycleError = 'La descarga incremental (Pull) no completó todas las entidades.';
          }
        }
      } catch (err) {
        if (mySessionEpoch !== sessionEpoch) {
          return null;
        }
        cycleError =
          err instanceof Error ? err.message : 'Error inesperado durante la sincronización.';
      } finally {
        if (activeRunId === myRunId) {
          activeRunPromise = null;
          activeRunId = 0;
        }
      }

      if (mySessionEpoch !== sessionEpoch) {
        return null;
      }

      const postData = await readCountsFromIndexedDb();
      if (!DatabaseManager.isLocked()) {
        await SyncMetadataRepository.reconcileStalePushErrors(
          postData.entitiesWithActivePushIssues
        ).catch(() => 0);
      }
      if (mySessionEpoch !== sessionEpoch) {
        return null;
      }
      const postEndpoints = SyncHttpClient.getEndpointAvailability();

      const cycleWentOffline =
        (typeof navigator !== 'undefined' && !navigator.onLine) ||
        Boolean(cycleResult?.offlineInterrupted) ||
        cycleResult?.push.status === 'offline' ||
        Boolean(cycleResult?.pull.some((item) => item.status === 'offline'));

      const cycleAuthRequired =
        Boolean(cycleResult?.authRequired) ||
        cycleResult?.push.status === 'auth_required' ||
        Boolean(
          cycleResult?.pull.some(
            (item) => item.status === 'auth_required' || item.httpStatus === 401
          )
        );

      const postOnline = !cycleWentOffline;

      // Si el ciclo completó todas las tareas o no quedan errores/conflictos/401 activos, limpiar cualquier error obsoleto
      const hasPostIssues =
        cycleAuthRequired ||
        postData.counts.failedOperationsCount > 0 ||
        postData.counts.failedFilesCount > 0 ||
        postData.counts.pendingConflictsCount > 0 ||
        Boolean(cycleResult && !cycleResult.pullCompleted && postEndpoints.pullDisponible);
      const effectiveCycleError = hasPostIssues ? cycleError : null;

      // Solo actualizar lastCompletedSyncAt si Push y Pull completaron sus tareas correctamente
      const verifiedCompletedAt =
        cycleResult && cycleResult.allTasksCompleted
          ? cycleResult.finishedAt
          : snapshot.lastCompletedSyncAt;

      const nextDataChangeAt =
        cycleResult && (cycleResult.hasDataChanges || cycleResult.allTasksCompleted)
          ? cycleResult.finishedAt
          : snapshot.lastDataChangeAt;

      const resolved = resolveStateAndDetail({
        isOnline: postOnline,
        isSyncing: false,
        authRequired: cycleAuthRequired,
        counts: postData.counts,
        pushEndpointReady: postEndpoints.pushDisponible,
        pullEndpointReady: postEndpoints.pullDisponible,
        lastCompletedSyncAt: verifiedCompletedAt,
        lastErrorMessage: effectiveCycleError
      });

      const postCommitSeq = ++stateReadSeq;
      latestCommittedStateSeq = postCommitSeq;

      emitSnapshot({
        ...snapshot,
        state: resolved.state,
        stateLabel: STATE_LABELS[resolved.state],
        connectivityState: resolved.connectivityState,
        connectivityLabel: CONNECTIVITY_LABELS[resolved.connectivityState],
        syncState: resolved.syncState,
        syncStateLabel: SYNC_STATE_LABELS[resolved.syncState],
        statusDetail: skippedByOtherTab
          ? 'Otra pestaña está sincronizando los datos en este momento.'
          : resolved.statusDetail,
        isOnline: postOnline,
        isSyncing: false,
        authRequired: cycleAuthRequired,
        counts: postData.counts,
        totalPendingWork:
          postData.counts.pendingOperationsCount + postData.counts.pendingFilesCount,
        pushEndpointReady: postEndpoints.pushDisponible,
        pullEndpointReady: postEndpoints.pullDisponible,
        lastCycleResult: cycleResult ?? snapshot.lastCycleResult,
        lastCompletedSyncAt: verifiedCompletedAt,
        lastDataChangeAt: nextDataChangeAt,
        lastErrorMessage: effectiveCycleError
      });

      if (cycleResult) {
        SyncCrossTabChannel.publish({
          type: 'SYNC_CYCLE_COMPLETED',
          userId: expectedUserId,
          finishedAt: cycleResult.finishedAt,
          hasDataChanges: cycleResult.hasDataChanges,
          allTasksCompleted: cycleResult.allTasksCompleted
        });
      }

      if (cycleAuthRequired) {
        clearRetryTimer();
        queuedFollowUpTrigger = null;
      } else if (cycleWentOffline) {
        clearRetryTimer();
        await tryRegisterProgressiveBackgroundSync();
      } else {
        void scheduleNextBackoffRetry(mySessionEpoch);
      }

      return cycleResult;
    })();

    activeRunPromise = runPromise;
    const result = await runPromise;

    if (mySessionEpoch === sessionEpoch && queuedFollowUpTrigger) {
      const nextReason = queuedFollowUpTrigger;
      queuedFollowUpTrigger = null;
      // Permitir el seguimiento inmediato encolado por mutación/manual/online sin esperar cooldown duplicado
      delete lastTriggerAttemptMs[nextReason];
      return await this.triggerSync(nextReason);
    }

    return result;
  }
};
