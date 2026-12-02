import type { Table, UpdateSpec } from 'dexie';
import { generateUuid } from '../../lib/uuid';
import { DatabaseManager, db } from '../../lib/database/db';
import type {
  BaseLocalEntity,
  LocalOutboxQueue,
  LocalSyncConflict,
  SyncEntityName
} from '../../lib/database/schema';
import {
  MAX_PUSH_RETRY_ATTEMPTS,
  OutboxRepository
} from '../../lib/database/repositories/outbox.repository';
import { SyncMetadataRepository } from '../../lib/database/repositories/sync-metadata.repository';
import { isValidGuid } from '../cattle.validation';
import { SyncHttpClient, getOrCreateDeviceId, normalizeBackendPushPayload } from './sync-http.client';
import { computeBackoffWithJitterMs } from './sync-error-classifier';
import { hasUnconfirmedPushDependency } from './sync-dependencies';
import { repairRejectedMovementPositions } from './movement-rejection-repair';
import { canSyncActiveAccount, readSyncSession } from './sync-session';
import { SyncCrossTabLock } from './sync-lock';
import type {
  SyncOperationRequestDto,
  SyncOperationResultDto
} from '../../types/sync-contracts';

export interface PushCycleSummary {
  status:
    | 'completed'
    | 'offline'
    | 'auth_required'
    | 'session_changed'
    | 'already_running'
    | 'backend_pending'
    | 'nothing_to_push';
  confirmedCount: number;
  alreadyProcessedCount: number;
  reconciledConfirmedCount?: number;
  reconciledNotFoundCount?: number;
  unknownResultCount?: number;
  conflictCount: number;
  validationErrorCount: number;
  forbiddenCount?: number;
  notFoundErrorCount?: number;
  rateLimitedCount?: number;
  interventionRequiredCount?: number;
  transientErrorCount: number;
  skippedBlockedByOrderCount: number;
  authErrorCount?: number;
  skippedForeignRanchCount?: number;
  skippedForeignUserCount?: number;
  repairedCattleCount?: number;
}

/**
 * Orden de prioridad referencial para asegurar que entidades padre (lotes, bovinos)
 * se sincronicen antes que registros dependientes (pesajes, salud, movimientos).
 */
const ENTITY_SYNC_PRIORITY: Record<SyncEntityName, number> = {
  ranches: 0,
  lots: 1,
  pastures: 1,
  cattle: 2,
  genealogy: 3,
  movements: 4,
  weighings: 5,
  healthRecords: 6,
  treatments: 7,
  feedingRecords: 8,
  reproductionRecords: 9,
  alerts: 10,
  media: 11,
  weighingAnalysisJobs: 12
};

/**
 * Entidades habilitadas para Push en `POST /api/sync/operaciones`.
 * Si el Backend aún no habilita alguna (p. ej. `Pesaje`), `sync-http.client.ts`
 * clasifica el 400 "no está soportada" como error transitorio para conservarla en cola.
 */
const BACKEND_PUSH_SUPPORTED_ENTITIES = new Set<SyncEntityName>([
  'ranches',
  'lots',
  'pastures',
  'cattle',
  'genealogy',
  'weighings',
  'healthRecords',
  'treatments',
  'feedingRecords',
  'reproductionRecords',
  'movements',
  'alerts'
]);

const inFlightOperationIds = new Set<string>();
let activePushPromise: Promise<PushCycleSummary> | null = null;

function getEntityTable(entidad: SyncEntityName): Table<BaseLocalEntity, string> | null {
  switch (entidad) {
    case 'ranches':
      return db.ranches as unknown as Table<BaseLocalEntity, string>;
    case 'pastures':
      return db.pastures as unknown as Table<BaseLocalEntity, string>;
    case 'cattle':
      return db.cattle as unknown as Table<BaseLocalEntity, string>;
    case 'weighings':
      return db.weighings as unknown as Table<BaseLocalEntity, string>;
    case 'healthRecords':
      return db.healthRecords as unknown as Table<BaseLocalEntity, string>;
    case 'treatments':
      return db.treatments as unknown as Table<BaseLocalEntity, string>;
    case 'feedingRecords':
      return db.feedingRecords as unknown as Table<BaseLocalEntity, string>;
    case 'reproductionRecords':
      return db.reproductionRecords as unknown as Table<BaseLocalEntity, string>;
    case 'lots':
      return db.lots as unknown as Table<BaseLocalEntity, string>;
    case 'movements':
      return db.movements as unknown as Table<BaseLocalEntity, string>;
    case 'genealogy':
      return db.genealogy as unknown as Table<BaseLocalEntity, string>;
    case 'alerts':
      return db.alerts as unknown as Table<BaseLocalEntity, string>;
    case 'media':
      return db.media as unknown as Table<BaseLocalEntity, string>;
    case 'weighingAnalysisJobs':
      return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readGuidField(record: Record<string, unknown> | undefined, keys: readonly string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && isValidGuid(val.trim())) {
      return val.trim();
    }
  }
  return null;
}

/**
 * Resuelve el `idRancho` requerido por `POST /api/sync/operaciones` para cualquier entidad
 * (incluyendo entidades hijas como movimientos, tratamientos, salud o bajas lógicas).
 */
async function resolveOperationRanchId(
  op: LocalOutboxQueue,
  latestEntity: BaseLocalEntity | undefined
): Promise<string | null> {
  if (op.idRancho && isValidGuid(op.idRancho)) {
    return op.idRancho;
  }
  if (latestEntity?.ranchId && isValidGuid(latestEntity.ranchId)) {
    return latestEntity.ranchId;
  }

  const payloadRec = isPlainRecord(op.payload) ? op.payload : undefined;
  const entityRec = latestEntity as unknown as Record<string, unknown> | undefined;

  const direct =
    readGuidField(payloadRec, ['idRancho', 'ranchId']) ??
    readGuidField(entityRec, ['ranchId', 'idRancho']);
  if (direct) return direct;

  if (op.entidad === 'ranches' && isValidGuid(op.idEntidad)) {
    return op.idEntidad;
  }

  // Resolver desde animal padre si existe
  const cattleId =
    readGuidField(payloadRec, ['idAnimal', 'cattleId']) ??
    readGuidField(entityRec, ['cattleId', 'idAnimal']);
  if (cattleId) {
    const animal = await db.cattle.get(cattleId);
    if (animal?.ranchId && isValidGuid(animal.ranchId)) {
      return animal.ranchId;
    }
  }

  // Resolver desde lote padre si existe
  const lotId =
    readGuidField(payloadRec, ['idLote', 'lotId', 'loteId', 'idLoteDestino', 'idLoteOrigen']) ??
    readGuidField(entityRec, ['lotId', 'loteId', 'destinoLotId', 'origenLotId']);
  if (lotId) {
    const lot = await db.lots.get(lotId);
    if (lot?.ranchId && isValidGuid(lot.ranchId)) {
      return lot.ranchId;
    }
  }

  // Resolver desde evento sanitario padre (para tratamientos)
  const eventId =
    readGuidField(payloadRec, ['idEventoSanitario', 'eventoSanitarioId']) ??
    readGuidField(entityRec, ['eventoSanitarioId']);
  if (eventId) {
    const event = await db.healthRecords.get(eventId);
    if (event?.ranchId && isValidGuid(event.ranchId)) {
      return event.ranchId;
    }
    if (event?.cattleId) {
      const animal = await db.cattle.get(event.cattleId);
      if (animal?.ranchId && isValidGuid(animal.ranchId)) {
        return animal.ranchId;
      }
    }
  }

  // Compatibilidad con operaciones históricas sin idRancho explícito.
  const session = readSyncSession();
  if (session) {
    if (op.idUsuario && session.userId !== op.idUsuario) return null;
    return session.ranchIds.length === 1 ? session.ranchIds[0] : null;
  }

  const localRanches = await db.ranches.filter((ranch) => !ranch.deletedAt && isValidGuid(ranch.id)).limit(2).toArray();
  return localRanches.length === 1 ? localRanches[0].id : null;
}

interface ActiveSessionAuthContext {
  userId: string | null;
  authorizedRanchIds: Set<string> | null;
}

/**
 * Lee la identidad del usuario y el conjunto de ranchos autorizados para la sesión activa.
 * Devuelve `{ userId: null, authorizedRanchIds: null }` si no hay sesión persistida
 * (p. ej. entornos de pruebas unitarias sin auth).
 */
function readActiveSessionAuthContext(): ActiveSessionAuthContext {
  const session = readSyncSession();
  return {
    userId: session?.userId ?? DatabaseManager.getActiveUserId(),
    authorizedRanchIds: session ? new Set(session.ranchIds) : null
  };
}

function formatValidationErrorMessage(result: SyncOperationResultDto): string {
  const baseMessage =
    result.mensaje?.trim() || 'El servidor rechazó la operación por validación de datos.';

  if (!result.erroresCampos) {
    return baseMessage;
  }

  const details = Object.entries(result.erroresCampos)
    .flatMap(([field, errors]) =>
      Array.isArray(errors) ? errors.map((err) => `${field}: ${err}`) : []
    )
    .filter((entry) => entry.length > 0);

  if (details.length === 0) {
    return baseMessage;
  }

  return `${baseMessage} (${details.join('; ')})`;
}

export const PushSyncEngine = {
  /**
   * Espera progresiva exponencial con jitter proporcional acotado (±25%),
   * respetando `Retry-After` cuando el servidor lo envía (HTTP 429 / 503).
   */
  calculateBackoffMs(attemptsAlreadyMade: number, retryAfterMs?: number | null): number {
    return computeBackoffWithJitterMs({
      attempt: attemptsAlreadyMade,
      baseMs: 2_000,
      maxMs: 10 * 60 * 1_000,
      retryAfterMs
    });
  },

  /**
   * Prepara operaciones que agotaron sus reintentos automáticos y dispara
   * reconciliación contra el servidor conservando su `idOperacion`.
   */
  async reconcileExhaustedOperations(): Promise<PushCycleSummary> {
    await OutboxRepository.reconcileExhaustedOperations();
    return await this.pushPendingOperations({ ignoreReconciliationBackoff: true });
  },

  isRunning(): boolean {
    return activePushPromise !== null;
  },

  isOperationInFlight(idOperacion: string): boolean {
    return inFlightOperationIds.has(idOperacion);
  },

  /**
   * Ejecuta un ciclo completo de sincronización saliente (Push) garantizando
   * exclusión mutua para evitar envíos paralelos duplicados.
   */
  async pushPendingOperations(options?: {
    ignoreReconciliationBackoff?: boolean;
    isSessionStillValid?: () => boolean;
    cycleOwnsLock?: boolean;
  }): Promise<PushCycleSummary> {
    if (activePushPromise) {
      return await activePushPromise;
    }

    const task = async (): Promise<PushCycleSummary> => {
      if (options?.cycleOwnsLock) return this.executePushCycle(options);
      const isCurrent = DatabaseManager.captureContext();
      const lock = await SyncCrossTabLock.runExclusive(() => this.executePushCycle({
        ...options,
        isSessionStillValid: () => isCurrent() && (options?.isSessionStillValid?.() ?? true)
      }), { userId: DatabaseManager.getActiveUserId() });
      return lock.value ?? {
        status: 'already_running',
        confirmedCount: 0,
        alreadyProcessedCount: 0,
        conflictCount: 0,
        validationErrorCount: 0,
        transientErrorCount: 0,
        skippedBlockedByOrderCount: 0
      };
    };

    activePushPromise = task().finally(() => {
      activePushPromise = null;
    });

    return await activePushPromise;
  },

  /**
   * Reconcilia operaciones en estado `unknown_result` consultando explícitamente
   * `GET /api/sync/operaciones/{idOperacion}` antes de intentar reenviarlas por Push.
   */
  async reconcileUnknownResultOperations(
    summary: PushCycleSummary,
    authorizedRanchIds: Set<string> | null,
    ignoreBackoff = false,
    isContextStillValid?: () => boolean,
    currentUserId: string | null = null
  ): Promise<'continue' | 'offline' | 'auth_required' | 'network_down' | 'session_changed'> {
    const reconcilableOps = (
      await OutboxRepository.getReconcilableOperations(new Date().toISOString(), ignoreBackoff)
    ).filter((op) => BACKEND_PUSH_SUPPORTED_ENTITIES.has(op.entidad));

    if (reconcilableOps.length === 0) {
      return 'continue';
    }

    const orderedOps = [...reconcilableOps].sort((a, b) => {
      const prioA = ENTITY_SYNC_PRIORITY[a.entidad] ?? 99;
      const prioB = ENTITY_SYNC_PRIORITY[b.entidad] ?? 99;
      if (prioA !== prioB) return prioA - prioB;
      return a.fechaCreacion.localeCompare(b.fechaCreacion);
    });

    for (const op of orderedOps) {
      if (isContextStillValid && !isContextStillValid()) {
        return 'session_changed';
      }
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        return 'offline';
      }

      if (inFlightOperationIds.has(op.idOperacion)) {
        continue;
      }

      // Nunca reconciliar ni consultar operaciones creadas por un usuario distinto al autenticado
      if (op.idUsuario && currentUserId && op.idUsuario !== currentUserId) {
        summary.skippedForeignUserCount = (summary.skippedForeignUserCount ?? 0) + 1;
        summary.skippedForeignRanchCount = (summary.skippedForeignRanchCount ?? 0) + 1;
        continue;
      }

      const entityTable = getEntityTable(op.entidad);
      const latestEntity = entityTable ? await entityTable.get(op.idEntidad) : undefined;
      const resolvedRanchId = await resolveOperationRanchId(op, latestEntity);

      if (
        authorizedRanchIds !== null &&
        op.entidad !== 'ranches' &&
        resolvedRanchId &&
        !authorizedRanchIds.has(resolvedRanchId)
      ) {
        if (op.idUsuario && currentUserId && op.idUsuario === currentUserId) {
          const message =
            'Sin membresía vigente sobre el rancho. Tus cambios locales permanecen resguardados en este dispositivo hasta que recuperes permisos o los descartes.';
          await OutboxRepository.markInterventionRequired({
            idOperacion: op.idOperacion,
            categoriaError: 'FORBIDDEN',
            codigoHttp: 403,
            mensaje: message
          });
          await SyncMetadataRepository.recordError(op.entidad, {
            phase: 'push',
            message,
            code: 403,
            category: 'FORBIDDEN',
            idOperacion: op.idOperacion,
            ranchId: resolvedRanchId
          });
          summary.forbiddenCount = (summary.forbiddenCount ?? 0) + 1;
          summary.interventionRequiredCount = (summary.interventionRequiredCount ?? 0) + 1;
        } else {
          summary.skippedForeignRanchCount = (summary.skippedForeignRanchCount ?? 0) + 1;
        }
        continue;
      }

      inFlightOperationIds.add(op.idOperacion);
      try {
        if (isContextStillValid && !isContextStillValid()) return 'session_changed';
        const probe = await SyncHttpClient.getOperationStatus(op.idOperacion, op.idEntidad);
        if (isContextStillValid && !isContextStillValid()) return 'session_changed';

        if (probe.status === 'AUTH_REQUIRED') {
          summary.authErrorCount = (summary.authErrorCount ?? 0) + 1;
          await OutboxRepository.markUnknownResult({
            idOperacion: op.idOperacion,
            mensaje:
              probe.mensaje ||
              'Sesión expirada (401). Inicia sesión nuevamente para verificar esta operación.',
            nextRetryIso: null,
            incrementReconcileAttempt: false,
            categoriaError: 'AUTH_EXPIRED',
            codigoHttp: 401
          });
          await SyncMetadataRepository.recordError(op.entidad, {
            phase: 'push',
            message: probe.mensaje || 'Sesión expirada durante reconciliación.',
            code: 401,
            category: 'AUTH_EXPIRED',
            idOperacion: op.idOperacion,
            ranchId: resolvedRanchId
          });
          return 'auth_required';
        }

        if (probe.status === 'APPLIED') {
          const confirmedRemoteId = probe.idRegistro ?? latestEntity?.remoteId ?? op.idEntidad;
          await this.applyConfirmedOutcome(
            op,
            {
              idOperacion: op.idOperacion,
              entidad: probe.entidad ?? op.entidad,
              idEntidad: op.idEntidad,
              resultado: 'ALREADY_PROCESSED',
              remoteId: confirmedRemoteId,
              versionServidor: probe.versionServidor ?? null,
              estadoServidor: probe.estadoServidor ?? null,
              procesadoEnServidor: probe.aplicadoEn ?? undefined
            },
            probe.eliminado === true
          );
          if (op.entidad === 'ranches' && op.tipoOperacion === 'CREATE' && authorizedRanchIds) {
            if (typeof confirmedRemoteId === 'string' && confirmedRemoteId.trim().length > 0) {
              authorizedRanchIds.add(confirmedRemoteId.trim());
            }
            authorizedRanchIds.add(op.idEntidad);
          }
          await SyncMetadataRepository.recordSuccess(op.entidad, 'push', resolvedRanchId);
          summary.confirmedCount++;
          summary.alreadyProcessedCount++;
          summary.reconciledConfirmedCount = (summary.reconciledConfirmedCount ?? 0) + 1;
          continue;
        }

        if (probe.status === 'NOT_FOUND') {
          await OutboxRepository.markReconciledNotFound({
            idOperacion: op.idOperacion,
            mensaje:
              'Reconciliación confirmada: el servidor no registró la operación. Lista para reintento seguro con el mismo idOperacion.'
          });
          summary.reconciledNotFoundCount = (summary.reconciledNotFoundCount ?? 0) + 1;
          continue;
        }

        if (probe.status === 'FORBIDDEN') {
          const forbiddenMessage =
            probe.mensaje ||
            'Permisos insuficientes sobre el rancho (403) al consultar esta operación. Conservada localmente para intervención.';
          await OutboxRepository.markInterventionRequired({
            idOperacion: op.idOperacion,
            categoriaError: 'FORBIDDEN',
            codigoHttp: 403,
            mensaje: forbiddenMessage
          });
          await SyncMetadataRepository.recordError(op.entidad, {
            phase: 'push',
            message: forbiddenMessage,
            code: 403,
            category: 'FORBIDDEN',
            idOperacion: op.idOperacion,
            ranchId: resolvedRanchId
          });
          summary.forbiddenCount = (summary.forbiddenCount ?? 0) + 1;
          summary.interventionRequiredCount = (summary.interventionRequiredCount ?? 0) + 1;
          continue;
        }

        // UNKNOWN: servidor no disponible o respuesta no concluyente -> conservar en `unknown_result`
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          await OutboxRepository.markUnknownResult({
            idOperacion: op.idOperacion,
            mensaje:
              'Sin conexión durante la reconciliación. Se verificará automáticamente al recuperar red.',
            nextRetryIso: null,
            incrementReconcileAttempt: false,
            categoriaError: 'NETWORK_ERROR',
            codigoHttp: 0
          });
          summary.unknownResultCount = (summary.unknownResultCount ?? 0) + 1;
          return 'offline';
        }

        const backoffMs = this.calculateBackoffMs(
          op.intentosReconciliacion ?? 0,
          probe.retryAfterMs
        );
        const nextRetryIso = new Date(Date.now() + backoffMs).toISOString();
        await OutboxRepository.markUnknownResult({
          idOperacion: op.idOperacion,
          mensaje:
            probe.mensaje ||
            'No se pudo determinar el estado de la operación en el servidor. Se volverá a consultar automáticamente.',
          nextRetryIso,
          incrementReconcileAttempt: true,
          categoriaError: probe.categoriaError ?? 'UNKNOWN',
          codigoHttp: probe.codigoHttp ?? null
        });
        summary.unknownResultCount = (summary.unknownResultCount ?? 0) + 1;

        if (probe.codigoHttp === 0) {
          return 'network_down';
        }
      } finally {
        inFlightOperationIds.delete(op.idOperacion);
      }
    }

    return 'continue';
  },

  async executePushCycle(options?: {
    ignoreReconciliationBackoff?: boolean;
    isSessionStillValid?: () => boolean;
  }): Promise<PushCycleSummary> {
    const summary: PushCycleSummary = {
      status: 'completed',
      confirmedCount: 0,
      alreadyProcessedCount: 0,
      reconciledConfirmedCount: 0,
      reconciledNotFoundCount: 0,
      unknownResultCount: 0,
      conflictCount: 0,
      validationErrorCount: 0,
      forbiddenCount: 0,
      notFoundErrorCount: 0,
      rateLimitedCount: 0,
      interventionRequiredCount: 0,
      transientErrorCount: 0,
      skippedBlockedByOrderCount: 0,
      authErrorCount: 0,
      skippedForeignRanchCount: 0,
      skippedForeignUserCount: 0
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return { ...summary, status: 'offline' };
    }

    if (DatabaseManager.isLocked()) {
      return { ...summary, status: 'session_changed' };
    }

    const isDatabaseCurrent = DatabaseManager.captureContext();
    const isContextStillValid = (): boolean =>
      isDatabaseCurrent() && canSyncActiveAccount() &&
      (options?.isSessionStillValid ? options.isSessionStillValid() : true);

    if (!isContextStillValid()) {
      return { ...summary, status: 'session_changed' };
    }

    // Recuperar operaciones que quedaron en 'processing' tras cierre inesperado (-> 'unknown_result' si ya se enviaron)
    await OutboxRepository.recoverInterruptedOperations(inFlightOperationIds);
    if (!isContextStillValid()) return { ...summary, status: 'session_changed' };

    // Verificar si el endpoint real de Push existe en el backend; nunca simular confirmación
    const availability = SyncHttpClient.getEndpointAvailability();
    if (!availability.pushDisponible) {
      return { ...summary, status: 'backend_pending' };
    }

    // Leer identidad y ranchos autorizados de la sesión activa para no enviar ops de otra cuenta ni de ranchos revocados
    const { userId: currentUserId, authorizedRanchIds } = readActiveSessionAuthContext();

    // FASE 1: Reconciliar operaciones cuyo resultado quedó desconocido (`unknown_result`)
    const reconcileOutcome = await this.reconcileUnknownResultOperations(
      summary,
      authorizedRanchIds,
      options?.ignoreReconciliationBackoff === true,
      isContextStillValid,
      currentUserId
    );
    if (reconcileOutcome === 'session_changed') {
      return { ...summary, status: 'session_changed' };
    }
    if (reconcileOutcome === 'offline') {
      return { ...summary, status: 'offline' };
    }
    if (reconcileOutcome === 'auth_required') {
      return { ...summary, status: 'auth_required' };
    }
    if (reconcileOutcome === 'network_down') {
      return summary;
    }

    if (!isContextStillValid()) {
      return { ...summary, status: 'session_changed' };
    }

    // FASE 2: Despachar operaciones `pending` y `retryable` (incluyendo las recién marcadas NOT_FOUND)
    const allDispatchableOps = await OutboxRepository.getDispatchableOperations();
    const dispatchableOps = allDispatchableOps.filter((op) =>
      BACKEND_PUSH_SUPPORTED_ENTITIES.has(op.entidad)
    );
    if (dispatchableOps.length === 0) {
      summary.repairedCattleCount = await repairRejectedMovementPositions(
        isContextStillValid, currentUserId, authorizedRanchIds
      );
      if (!isContextStillValid()) return { ...summary, status: 'session_changed' };
      const didReconcileWork =
        (summary.reconciledConfirmedCount ?? 0) > 0 ||
        (summary.reconciledNotFoundCount ?? 0) > 0 ||
        (summary.unknownResultCount ?? 0) > 0 ||
        summary.repairedCattleCount > 0;
      return { ...summary, status: didReconcileWork ? 'completed' : 'nothing_to_push' };
    }

    // Agrupar por entidad exacta `${entidad}:${idEntidad}` conservando orden cronológico estricto
    const entityStreams = new Map<string, LocalOutboxQueue[]>();
    for (const op of dispatchableOps) {
      const streamKey = `${op.entidad}:${op.idEntidad}`;
      const list = entityStreams.get(streamKey);
      if (list) {
        list.push(op);
      } else {
        entityStreams.set(streamKey, [op]);
      }
    }

    // Ordenar los flujos por prioridad referencial y por fecha de su primera operación
    const orderedStreams = Array.from(entityStreams.entries()).sort(([, opsA], [, opsB]) => {
      const prioA = ENTITY_SYNC_PRIORITY[opsA[0].entidad] ?? 99;
      const prioB = ENTITY_SYNC_PRIORITY[opsB[0].entidad] ?? 99;
      if (prioA !== prioB) return prioA - prioB;
      return opsA[0].fechaCreacion.localeCompare(opsB[0].fechaCreacion);
    });

    for (const [, streamOps] of orderedStreams) {
      const firstOp = streamOps[0];

      // Verificar si existen operaciones previas no confirmadas para la misma entidad
      // (ej. un conflicto abierto, un error de validación previo, `unknown_result` o backoff pendiente)
      const allEntityOps = await OutboxRepository.getByEntity(firstOp.entidad, firstOp.idEntidad);
      const unconfirmedEntityOps = allEntityOps.filter((op) => op.estado !== 'confirmed' && !op.retiroDeRancho);

      let blockedByEarlierUnconfirmed = false;

      for (const op of streamOps) {
        if (!isContextStillValid()) {
          summary.status = 'session_changed';
          return summary;
        }

        if (blockedByEarlierUnconfirmed) {
          summary.skippedBlockedByOrderCount++;
          continue;
        }

        if (
          unconfirmedEntityOps.length > 0 &&
          unconfirmedEntityOps[0].idOperacion !== op.idOperacion
        ) {
          blockedByEarlierUnconfirmed = true;
          summary.skippedBlockedByOrderCount++;
          continue;
        }

        if (inFlightOperationIds.has(op.idOperacion)) {
          blockedByEarlierUnconfirmed = true;
          continue;
        }

        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          summary.status = 'offline';
          return summary;
        }

        // Releer la operación desde IndexedDB por si una operación anterior confirmada en este ciclo
        // actualizó su `versionBase` encadenada.
        const freshOp = (await db.outbox.get(op.idOperacion)) ?? op;
        if (!isContextStillValid()) return { ...summary, status: 'session_changed' };
        const outcome = await this.processSingleOperation(
          freshOp,
          authorizedRanchIds,
          currentUserId
        );
        if (!isContextStillValid()) return { ...summary, status: 'session_changed' };

        if (outcome === 'ACCEPTED') {
          summary.confirmedCount++;
          const idx = unconfirmedEntityOps.findIndex((item) => item.idOperacion === op.idOperacion);
          if (idx !== -1) unconfirmedEntityOps.splice(idx, 1);
        } else if (outcome === 'ALREADY_PROCESSED') {
          summary.confirmedCount++;
          summary.alreadyProcessedCount++;
          const idx = unconfirmedEntityOps.findIndex((item) => item.idOperacion === op.idOperacion);
          if (idx !== -1) unconfirmedEntityOps.splice(idx, 1);
        } else if (outcome === 'DEFERRED_DEPENDENCY') {
          summary.skippedBlockedByOrderCount++;
          blockedByEarlierUnconfirmed = true;
        } else if (outcome === 'AUTH_ERROR') {
          summary.authErrorCount = (summary.authErrorCount ?? 0) + 1;
          summary.status = 'auth_required';
          return summary;
        } else if (outcome === 'OFFLINE_INTERRUPTED') {
          summary.status = 'offline';
          return summary;
        } else if (outcome === 'NETWORK_DOWN') {
          summary.unknownResultCount = (summary.unknownResultCount ?? 0) + 1;
          summary.transientErrorCount++;
          return summary;
        } else if (outcome === 'UNKNOWN_RESULT') {
          summary.unknownResultCount = (summary.unknownResultCount ?? 0) + 1;
          summary.transientErrorCount++;
          blockedByEarlierUnconfirmed = true;
        } else if (outcome === 'FORBIDDEN') {
          summary.forbiddenCount = (summary.forbiddenCount ?? 0) + 1;
          summary.interventionRequiredCount = (summary.interventionRequiredCount ?? 0) + 1;
          blockedByEarlierUnconfirmed = true;
        } else if (outcome === 'NOT_FOUND') {
          summary.notFoundErrorCount = (summary.notFoundErrorCount ?? 0) + 1;
          summary.interventionRequiredCount = (summary.interventionRequiredCount ?? 0) + 1;
          blockedByEarlierUnconfirmed = true;
        } else if (outcome === 'RATE_LIMITED') {
          summary.rateLimitedCount = (summary.rateLimitedCount ?? 0) + 1;
          summary.transientErrorCount++;
          blockedByEarlierUnconfirmed = true;
        } else if (outcome === 'FOREIGN_USER_SKIPPED') {
          summary.skippedForeignUserCount = (summary.skippedForeignUserCount ?? 0) + 1;
          summary.skippedForeignRanchCount = (summary.skippedForeignRanchCount ?? 0) + 1;
          blockedByEarlierUnconfirmed = true;
        } else if (outcome === 'FOREIGN_RANCH_SKIPPED') {
          summary.skippedForeignRanchCount = (summary.skippedForeignRanchCount ?? 0) + 1;
          blockedByEarlierUnconfirmed = true;
        } else if (outcome === 'CONFLICT') {
          summary.conflictCount++;
          summary.interventionRequiredCount = (summary.interventionRequiredCount ?? 0) + 1;
          blockedByEarlierUnconfirmed = true;
        } else if (outcome === 'VALIDATION_ERROR') {
          summary.validationErrorCount++;
          summary.interventionRequiredCount = (summary.interventionRequiredCount ?? 0) + 1;
          blockedByEarlierUnconfirmed = true;
        } else {
          summary.transientErrorCount++;
          blockedByEarlierUnconfirmed = true;
        }
      }
    }

    summary.repairedCattleCount = await repairRejectedMovementPositions(
      isContextStillValid, currentUserId, authorizedRanchIds
    );
    return isContextStillValid() ? summary : { ...summary, status: 'session_changed' };
  },

  async processSingleOperation(
    op: LocalOutboxQueue,
    authorizedRanchIds: Set<string> | null = null,
    currentUserId: string | null = null
  ): Promise<
    | 'ACCEPTED'
    | 'ALREADY_PROCESSED'
    | 'CONFLICT'
    | 'VALIDATION_ERROR'
    | 'FORBIDDEN'
    | 'NOT_FOUND'
    | 'RATE_LIMITED'
    | 'TRANSIENT_ERROR'
    | 'UNKNOWN_RESULT'
    | 'AUTH_ERROR'
    | 'OFFLINE_INTERRUPTED'
    | 'NETWORK_DOWN'
    | 'DEFERRED_DEPENDENCY'
    | 'FOREIGN_RANCH_SKIPPED'
    | 'FOREIGN_USER_SKIPPED'
  > {
    const isCurrent = DatabaseManager.captureContext();
    // INVARIANTE DE SEGURIDAD: nunca enviar una operación bajo una identidad distinta a la que la creó
    if (op.idUsuario && currentUserId && op.idUsuario !== currentUserId) {
      return 'FOREIGN_USER_SKIPPED';
    }

    inFlightOperationIds.add(op.idOperacion);
    let dispatchedToNetwork = false;

    try {
      const entityTable = getEntityTable(op.entidad);
      const latestEntity = entityTable ? await entityTable.get(op.idEntidad) : undefined;
      if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
      const resolvedRanchId = await resolveOperationRanchId(op, latestEntity);
      if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
      if (op.tipoOperacion !== 'DELETE') {
        const dto = SyncHttpClient.serializeOperationDto(op, latestEntity?.remoteId ?? null, resolvedRanchId);
        const waiting = await hasUnconfirmedPushDependency(
          op.entidad, op.idEntidad, resolvedRanchId, normalizeBackendPushPayload(dto)
        );
        if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
        if (waiting) return 'DEFERRED_DEPENDENCY';
      }

      const acquired = await OutboxRepository.markInProgress(op.idOperacion);
      if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
      if (!acquired) {
        return 'TRANSIENT_ERROR';
      }

      const effectiveVersionBase =
        op.versionBase !== null && op.versionBase !== undefined
          ? op.versionBase
          : (latestEntity?.serverVersion ?? null);

      if (op.tipoOperacion === 'DELETE' && effectiveVersionBase === null && !latestEntity?.remoteId) {
        await OutboxRepository.discardOperation(op.idOperacion, { allowInProgress: true });
        return 'ALREADY_PROCESSED';
      }

      if (op.tipoOperacion === 'UPDATE' && effectiveVersionBase === null && !latestEntity?.remoteId) {
        const message =
          'Esta actualización pertenece a un registro local que nunca se creó en el servidor. Puedes descartarla desde el Centro de Sincronización.';
        await this.applyValidationErrorOutcome(op, {
          idOperacion: op.idOperacion,
          entidad: op.entidad,
          idEntidad: op.idEntidad,
          resultado: 'VALIDATION_ERROR',
          mensaje: message
        });
        if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
        await SyncMetadataRepository.recordError(op.entidad, {
          phase: 'push',
          message,
          code: 400,
          ranchId: op.idRancho ?? null
        });
        return 'VALIDATION_ERROR';
      }

      if (
        authorizedRanchIds !== null &&
        op.entidad !== 'ranches' &&
        resolvedRanchId &&
        !authorizedRanchIds.has(resolvedRanchId)
      ) {
        if (op.idUsuario && currentUserId && op.idUsuario === currentUserId) {
          const message =
            'Sin membresía vigente sobre el rancho. Tus cambios locales permanecen resguardados en este dispositivo hasta que recuperes permisos o decidas descartarlos.';
          await OutboxRepository.markInterventionRequired({
            idOperacion: op.idOperacion,
            categoriaError: 'FORBIDDEN',
            codigoHttp: 403,
            mensaje: message
          });
          if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
          await SyncMetadataRepository.recordError(op.entidad, {
            phase: 'push',
            message,
            code: 403,
            category: 'FORBIDDEN',
            idOperacion: op.idOperacion,
            ranchId: resolvedRanchId
          });
          return 'FORBIDDEN';
        }
        await db.outbox.update(op.idOperacion, {
          estado: 'pending',
          proximoIntento: null
        });
        return 'FOREIGN_RANCH_SKIPPED';
      }

      if (op.entidad !== 'ranches' && !resolvedRanchId) {
        const message =
          'Registra o sincroniza un rancho en la sección Ranchos para poder subir esta operación.';
        await this.applyTransientErrorOutcome(op, {
          idOperacion: op.idOperacion,
          entidad: op.entidad,
          idEntidad: op.idEntidad,
          resultado: 'TRANSIENT_ERROR',
          mensaje: message
        });
        if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
        await SyncMetadataRepository.recordError(op.entidad, {
          phase: 'push',
          message,
          ranchId: null
        });
        return 'TRANSIENT_ERROR';
      }

      // Persistir `idDispositivo` y `idRancho` antes del primer envío para estabilidad del HashSolicitud
      const stableDeviceId = op.idDispositivo || getOrCreateDeviceId();
      const outboxMetaPatch: Partial<LocalOutboxQueue> = {};
      if (resolvedRanchId && op.idRancho !== resolvedRanchId) {
        outboxMetaPatch.idRancho = resolvedRanchId;
      }
      if (!op.idDispositivo) {
        outboxMetaPatch.idDispositivo = stableDeviceId;
      }
      if (Object.keys(outboxMetaPatch).length > 0) {
        await db.outbox.update(op.idOperacion, outboxMetaPatch);
      }

      const effectiveOp: LocalOutboxQueue = {
        ...acquired,
        versionBase: effectiveVersionBase,
        idRancho: resolvedRanchId ?? op.idRancho ?? null,
        idDispositivo: stableDeviceId
      };

      const dto: SyncOperationRequestDto = SyncHttpClient.serializeOperationDto(
        effectiveOp,
        latestEntity?.remoteId ?? null,
        resolvedRanchId
      );

      if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
      dispatchedToNetwork = true;
      const result = await SyncHttpClient.sendOperation(dto);
      if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';

      // 1. Expiración de JWT (401): rechazada antes de procesar -> pausar limpiamente en 'pending' sin quemar reintentos
      if (result.resultado === 'AUTH_EXPIRED' || result.codigoHttp === 401) {
        const authMessage =
          result.mensaje?.trim() ||
          'Sesión expirada (401). Inicia sesión nuevamente para continuar sincronizando.';
        await db.outbox.update(op.idOperacion, {
          estado: 'pending',
          categoriaError: 'AUTH_EXPIRED',
          ultimoCodigoHttp: 401,
          ultimoError: authMessage,
          proximoIntento: null
        });
        if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
        await SyncMetadataRepository.recordError(op.entidad, {
          phase: 'push',
          message: authMessage,
          code: 401,
          category: 'AUTH_EXPIRED',
          idOperacion: op.idOperacion,
          ranchId: resolvedRanchId
        });
        return 'AUTH_ERROR';
      }

      // 2. Permisos insuficientes (403): conservar operación y datos locales, solicitar intervención sin quemar reintentos
      if (result.resultado === 'FORBIDDEN' || result.codigoHttp === 403) {
        const forbiddenMessage =
          result.mensaje?.trim() ||
          'Permisos insuficientes sobre el rancho (403). Tu operación se conserva localmente y requiere verificación de permisos.';
        await OutboxRepository.markInterventionRequired({
          idOperacion: op.idOperacion,
          categoriaError: 'FORBIDDEN',
          codigoHttp: 403,
          mensaje: forbiddenMessage
        });
        if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
        await SyncMetadataRepository.recordError(op.entidad, {
          phase: 'push',
          message: forbiddenMessage,
          code: 403,
          category: 'FORBIDDEN',
          idOperacion: op.idOperacion,
          ranchId: resolvedRanchId
        });
        return 'FORBIDDEN';
      }

      // 3. Recurso inexistente en servidor (404): conservar operación y pedir intervención sin quemar reintentos
      if (result.resultado === 'NOT_FOUND' || result.codigoHttp === 404) {
        const notFoundMessage =
          result.mensaje?.trim() ||
          'El registro o referencia solicitada no existe en el servidor (404). Requiere revisión antes de reintentar.';
        await OutboxRepository.markInterventionRequired({
          idOperacion: op.idOperacion,
          categoriaError: 'NOT_FOUND',
          codigoHttp: 404,
          mensaje: notFoundMessage
        });
        if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
        await SyncMetadataRepository.recordError(op.entidad, {
          phase: 'push',
          message: notFoundMessage,
          code: 404,
          category: 'NOT_FOUND',
          idOperacion: op.idOperacion,
          ranchId: resolvedRanchId
        });
        return 'NOT_FOUND';
      }

      // 4. Caída de conexión tras iniciar el envío Push: pasar a `unknown_result` sin quemar intentos
      if (
        (result.resultado === 'NETWORK_ERROR' ||
          result.resultado === 'TIMEOUT' ||
          result.resultado === 'SERVER_ERROR' ||
          result.resultado === 'UNKNOWN_RESULT' ||
          result.resultado === 'TRANSIENT_ERROR') &&
        typeof navigator !== 'undefined' &&
        !navigator.onLine
      ) {
        const offlineMessage =
          'Conexión perdida durante el envío. La operación queda en verificación (unknown_result) para reconciliar con el servidor al reconectar.';
        await OutboxRepository.markUnknownResult({
          idOperacion: op.idOperacion,
          mensaje: offlineMessage,
          nextRetryIso: null,
          incrementReconcileAttempt: false,
          categoriaError: 'NETWORK_ERROR',
          codigoHttp: 0
        });
        if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
        await SyncMetadataRepository.recordError(op.entidad, {
          phase: 'push',
          message: offlineMessage,
          code: 0,
          category: 'NETWORK_ERROR',
          idOperacion: op.idOperacion,
          ranchId: resolvedRanchId
        });
        return 'OFFLINE_INTERRUPTED';
      }

      switch (result.resultado) {
        case 'ACCEPTED':
        case 'ALREADY_PROCESSED': {
          await this.applyConfirmedOutcome(effectiveOp, result);
          if (op.entidad === 'ranches' && op.tipoOperacion === 'CREATE' && authorizedRanchIds) {
            if (typeof result.remoteId === 'string' && result.remoteId.trim().length > 0) {
              authorizedRanchIds.add(result.remoteId.trim());
            }
            authorizedRanchIds.add(op.idEntidad);
          }
          if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
          await SyncMetadataRepository.recordSuccess(op.entidad, 'push', resolvedRanchId);
          return result.resultado;
        }
        case 'CONFLICT': {
          await this.applyConflictOutcome(effectiveOp, result);
          if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
          await SyncMetadataRepository.recordError(op.entidad, {
            phase: 'push',
            message:
              result.mensaje?.trim() ||
              'Conflicto de versión: el registro fue modificado en el servidor.',
            code: result.codigoHttp ?? 409,
            category: 'CONFLICT',
            idOperacion: op.idOperacion,
            ranchId: resolvedRanchId
          });
          return 'CONFLICT';
        }
        case 'VALIDATION_ERROR': {
          await this.applyValidationErrorOutcome(effectiveOp, result);
          if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
          await SyncMetadataRepository.recordError(op.entidad, {
            phase: 'push',
            message: formatValidationErrorMessage(result),
            code: result.codigoHttp ?? 422,
            category: 'VALIDATION_ERROR',
            idOperacion: op.idOperacion,
            ranchId: resolvedRanchId
          });
          return 'VALIDATION_ERROR';
        }
        case 'RATE_LIMITED': {
          await this.applyTransientErrorOutcome(effectiveOp, {
            ...result,
            categoriaError: 'RATE_LIMITED',
            codigoHttp: result.codigoHttp ?? 429
          });
          if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
          await SyncMetadataRepository.recordError(op.entidad, {
            phase: 'push',
            message:
              result.mensaje?.trim() ||
              'Límite de solicitudes alcanzado (429). Reintento programado respetando Retry-After.',
            code: result.codigoHttp ?? 429,
            category: 'RATE_LIMITED',
            idOperacion: op.idOperacion,
            ranchId: resolvedRanchId
          });
          return 'RATE_LIMITED';
        }
        case 'NETWORK_ERROR':
        case 'TIMEOUT':
        case 'SERVER_ERROR':
        case 'UNKNOWN_RESULT': {
          const effectiveCategory =
            result.categoriaError ??
            (result.resultado === 'NETWORK_ERROR'
              ? 'NETWORK_ERROR'
              : result.resultado === 'TIMEOUT'
                ? 'TIMEOUT'
                : result.resultado === 'SERVER_ERROR'
                  ? 'SERVER_ERROR'
                  : 'UNKNOWN');
          await this.applyUnknownResultOutcome(effectiveOp, {
            ...result,
            categoriaError: effectiveCategory
          });
          if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
          await SyncMetadataRepository.recordError(op.entidad, {
            phase: 'push',
            message:
              result.mensaje?.trim() ||
              'Respuesta no concluyente del servidor; la operación queda en estado unknown_result para reconciliación.',
            code: result.codigoHttp ?? null,
            category: effectiveCategory,
            idOperacion: op.idOperacion,
            ranchId: resolvedRanchId
          });
          if (result.resultado === 'NETWORK_ERROR' || result.codigoHttp === 0) {
            return 'NETWORK_DOWN';
          }
          return 'UNKNOWN_RESULT';
        }
        case 'TRANSIENT_ERROR':
        default: {
          const fallbackCategory =
            result.categoriaError ??
            (result.codigoHttp === 429
              ? 'RATE_LIMITED'
              : result.codigoHttp && result.codigoHttp >= 500
                ? 'SERVER_ERROR'
                : 'UNKNOWN');
          await this.applyTransientErrorOutcome(effectiveOp, {
            ...result,
            categoriaError: fallbackCategory
          });
          if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
          await SyncMetadataRepository.recordError(op.entidad, {
            phase: 'push',
            message:
              result.mensaje?.trim() || 'Error temporal de red o disponibilidad del servidor.',
            code: result.codigoHttp ?? null,
            category: fallbackCategory,
            idOperacion: op.idOperacion,
            ranchId: resolvedRanchId
          });
          if (result.codigoHttp === 0) {
            return 'NETWORK_DOWN';
          }
          return 'TRANSIENT_ERROR';
        }
      }
    } catch (err) {
      if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
      const errorMessage =
        err instanceof Error
          ? err.message
          : 'Error inesperado durante el envío o confirmación local de la operación.';

      // Escenario I / fallo tras el envío (incluida falla de confirmación local en IndexedDB):
      // preservar la operación como `unknown_result` para que el próximo ciclo la reconcilie con el servidor.
      if (dispatchedToNetwork) {
        const isOfflineNow = typeof navigator !== 'undefined' && !navigator.onLine;
        const nextRetryIso = isOfflineNow
          ? null
          : new Date(Date.now() + this.calculateBackoffMs(op.intentosReconciliacion ?? 0)).toISOString();
        try {
          await OutboxRepository.markUnknownResult({
            idOperacion: op.idOperacion,
            mensaje: isOfflineNow
              ? 'Conexión perdida durante la confirmación local. Pendiente de reconciliación al reconectar.'
              : `No se pudo completar la confirmación local (${errorMessage}). Pendiente de reconciliación.`,
            nextRetryIso,
            incrementReconcileAttempt: false
          });
        } catch {
          // Si la BD también falló en el rollback, `recoverInterruptedOperations` moverá `processing` -> `unknown_result`
        }
        try {
          if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
          await SyncMetadataRepository.recordError(op.entidad, {
            phase: 'push',
            message: errorMessage,
            ranchId: op.idRancho ?? null
          });
        } catch {
          // Ignorar fallo secundario de metadata
        }
        return isOfflineNow ? 'OFFLINE_INTERRUPTED' : 'UNKNOWN_RESULT';
      }

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await db.outbox.update(op.idOperacion, {
          estado: 'pending',
          ultimoError: 'Conexión perdida antes del envío.',
          proximoIntento: null
        });
        return 'OFFLINE_INTERRUPTED';
      }
      await this.applyTransientErrorOutcome(op, {
        idOperacion: op.idOperacion,
        entidad: op.entidad,
        idEntidad: op.idEntidad,
        resultado: 'TRANSIENT_ERROR',
        mensaje: errorMessage
      });
      if (!isCurrent()) return 'FOREIGN_USER_SKIPPED';
      await SyncMetadataRepository.recordError(op.entidad, {
        phase: 'push',
        message: errorMessage,
        ranchId: op.idRancho ?? null
      });
      return 'TRANSIENT_ERROR';
    } finally {
      inFlightOperationIds.delete(op.idOperacion);
    }
  },

  /**
   * Marca la operación como 'confirmed' en db.outbox y actualiza el registro local
   * existente (por su UUID) con remoteId y serverVersion sin duplicar registros,
   * encadenando versionBase en operaciones locales posteriores de la misma entidad.
   */
  async applyConfirmedOutcome(
    op: LocalOutboxQueue,
    result: SyncOperationResultDto,
    eliminado = false
  ): Promise<void> {
    await OutboxRepository.markConfirmed({
      idOperacion: op.idOperacion,
      remoteId: result.remoteId,
      versionServidor: result.versionServidor,
      eliminado: eliminado || op.tipoOperacion === 'DELETE',
      aplicadoEn: result.procesadoEnServidor ?? null
    });
  },

  async applyUnknownResultOutcome(
    op: LocalOutboxQueue,
    result: SyncOperationResultDto
  ): Promise<void> {
    const rawMessage =
      result.mensaje?.trim() ||
      'No se recibió confirmación del servidor tras el envío; se consultará su estado antes de reintentar.';
    const backoffMs = this.calculateBackoffMs(
      op.intentosReconciliacion ?? 0,
      result.retryAfterMs
    );
    const nextRetryIso = new Date(Date.now() + backoffMs).toISOString();

    await OutboxRepository.markUnknownResult({
      idOperacion: op.idOperacion,
      mensaje: rawMessage,
      nextRetryIso,
      incrementReconcileAttempt: false,
      categoriaError: result.categoriaError ?? 'UNKNOWN',
      codigoHttp: result.codigoHttp ?? null
    });
  },

  /**
   * Conserva la operación en estado 'conflict', crea un conflicto persistente
   * en db.syncConflicts y marca la entidad local como 'conflict' sin borrar cambios.
   */
  async applyConflictOutcome(
    op: LocalOutboxQueue,
    result: SyncOperationResultDto
  ): Promise<void> {
    const entityTable = getEntityTable(op.entidad);
    const tablesToLock = entityTable
      ? [db.outbox, db.syncConflicts, entityTable]
      : [db.outbox, db.syncConflicts];

    await db.transaction('rw', tablesToLock, async () => {
      const now = new Date().toISOString();
      const message =
        result.mensaje?.trim() ||
        'Conflicto de versión: el registro fue modificado en el servidor.';

      await db.outbox.update(op.idOperacion, {
        estado: 'conflict',
        categoriaError: 'CONFLICT',
        ultimoCodigoHttp: result.codigoHttp ?? 409,
        requiereIntervencion: true,
        ultimoError: message,
        proximoIntento: null
      });

      const localRecord = entityTable ? await entityTable.get(op.idEntidad) : undefined;
      const existingConflict = await db.syncConflicts
        .where('idOperacion')
        .equals(op.idOperacion)
        .first();

      const conflictEntry: LocalSyncConflict = {
        idConflicto: existingConflict?.idConflicto ?? generateUuid(),
        idOperacion: op.idOperacion,
        entidad: op.entidad,
        idEntidad: op.idEntidad,
        remoteId: result.remoteId ?? localRecord?.remoteId ?? null,
        operacionLocal: {
          ...op,
          estado: 'conflict',
          intentos: op.intentos + 1,
          ultimoError: message,
          proximoIntento: null
        },
        datosLocales: localRecord
          ? ({ ...localRecord } as unknown as Record<string, unknown>)
          : isPlainRecord(op.payload)
            ? op.payload
            : {},
        versionBase: op.versionBase,
        estadoServidor: result.estadoServidor ?? null,
        versionServidor: result.versionServidor ?? null,
        tipoConflicto:
          result.tipoConflicto ??
          (op.tipoOperacion === 'DELETE' ? 'DELETED_ON_SERVER' : 'VERSION_MISMATCH'),
        estadoResolucion: 'pendiente',
        fechaDeteccion: existingConflict?.fechaDeteccion ?? now,
        fechaResolucion: null,
        notasResolucion: null
      };

      await db.syncConflicts.put(conflictEntry);

      if (entityTable && localRecord) {
        const entityUpdates: Partial<BaseLocalEntity> = {
          syncStatus: 'conflict'
        };
        if (result.versionServidor !== null && result.versionServidor !== undefined) {
          entityUpdates.serverVersion = result.versionServidor;
        }
        await entityTable.update(
          op.idEntidad,
          entityUpdates as unknown as UpdateSpec<BaseLocalEntity>
        );
      }
    });
  },

  /**
   * Registra el error de validación definitivo (`failed`) en db.outbox sin crear conflicto,
   * sin quemar presupuesto de reintentos de red y conservando el detalle de campos (`422`/`400`).
   */
  async applyValidationErrorOutcome(
    op: LocalOutboxQueue,
    result: SyncOperationResultDto
  ): Promise<void> {
    await OutboxRepository.markInterventionRequired({
      idOperacion: op.idOperacion,
      categoriaError: 'VALIDATION_ERROR',
      codigoHttp: result.codigoHttp ?? 422,
      mensaje: formatValidationErrorMessage(result),
      erroresValidacion: result.erroresCampos ?? null
    });
  },

  /**
   * Conserva la operación intacta con su mismo idOperacion en estado `retryable`
   * y programa el siguiente reintento con espera exponencial + jitter (respetando `Retry-After`)
   * hasta MAX_PUSH_RETRY_ATTEMPTS (marcando `reintentosAgotados` sin perder la operación).
   */
  async applyTransientErrorOutcome(
    op: LocalOutboxQueue,
    result: SyncOperationResultDto
  ): Promise<void> {
    const rawMessage =
      result.mensaje?.trim() || 'Error temporal de red o disponibilidad del servidor.';

    const backoffMs = this.calculateBackoffMs(op.intentos, result.retryAfterMs);

    const nextRetryIso =
      op.intentos + 1 >= MAX_PUSH_RETRY_ATTEMPTS
        ? null
        : new Date(Date.now() + backoffMs).toISOString();

    await OutboxRepository.markRetryable({
      idOperacion: op.idOperacion,
      mensaje: rawMessage,
      nextRetryIso,
      categoriaError: result.categoriaError ?? 'SERVER_ERROR',
      codigoHttp: result.codigoHttp ?? null
    });
  }
};
