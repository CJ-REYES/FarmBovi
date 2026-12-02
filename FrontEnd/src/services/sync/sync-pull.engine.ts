import type { Table, UpdateSpec } from 'dexie';
import { ApiError } from '../../lib/api';
import { generateUuid } from '../../lib/uuid';
import { DatabaseManager, db } from '../../lib/database/db';
import { canHydrateCattle, recordCattleScopeExit } from '../../lib/database/cattle-scope';
import { CheckpointRepository } from '../../lib/database/repositories/checkpoint.repository';
import { resolveEntitySyncStatusFromRemainingOps } from '../../lib/database/repositories/outbox.repository';
import { SyncMetadataRepository } from '../../lib/database/repositories/sync-metadata.repository';
import type {
  BaseLocalEntity,
  ConflictType,
  LocalOutboxQueue,
  LocalSyncCheckpoint,
  LocalSyncConflict,
  SyncEntityName,
  SyncErrorCategory
} from '../../lib/database/schema';
import type { SyncPullResponseDto, SyncRemoteChangeItemDto } from '../../types/sync-contracts';
import { classifySyncError, computeBackoffWithJitterMs } from './sync-error-classifier';
import { SyncHttpClient } from './sync-http.client';
import { getSyncEntityTable, mapRemoteChangeToLocalEntity } from './sync-pull.mapper';
import { canSyncActiveAccount } from './sync-session';

export type PullEntityStatus =
  | 'completed'
  | 'already_running'
  | 'offline'
  | 'auth_required'
  | 'forbidden'
  | 'endpoint_not_configured'
  | 'session_changed'
  | 'pagination_stalled'
  | 'transaction_failed';

export interface PullEntitySummary {
  entidad: SyncEntityName;
  ranchId?: string;
  status: PullEntityStatus;
  pagesProcessed: number;
  appliedCount: number;
  deletedCount: number;
  reconciledCount?: number;
  conflictCount: number;
  skippedPendingCount: number;
  retriesPerformed?: number;
  previousCursor: string | null;
  currentCursor: string | null;
  httpStatus?: number;
  errorCategory?: SyncErrorCategory;
  errorMessage?: string;
}

export interface PullOptions {
  pageSize?: number;
  ranchId?: string;
  maxPagesPerPass?: number;
  maxRetriesPerPage?: number;
  retryDelayMs?: number;
  isSessionStillValid?: () => boolean;
}

/**
 * Orden topológico padre -> hijo limitado a las entidades habilitadas en `SyncController`
 * (`GET /api/sync/cambios`). Evita solicitudes 400 contra entidades aún no modeladas en Backend.
 */
export const PULL_ENTITY_ORDER: readonly SyncEntityName[] = [
  'ranches',
  'lots',
  'pastures',
  'cattle',
  'genealogy',
  'reproductionRecords',
  'weighings',
  'healthRecords',
  'treatments',
  'feedingRecords',
  'movements',
  'alerts'
];

const inFlightPullEntities = new Set<SyncEntityName>();

async function holdRetiredOperations(operations: LocalOutboxQueue[], ranchId: string | undefined) {
  for (const operation of operations) {
    if (operation.retiroDeRancho) continue;
    await db.outbox.update(operation.idOperacion, {
      idRancho: operation.idRancho ?? ranchId,
      estado: 'failed',
      categoriaError: 'FORBIDDEN',
      ultimoError: 'El expediente cambió de rancho. El cambio local se conserva en la cola.',
      requiereIntervencion: true,
      ...(operation.entidad === 'cattle' ? { retiroDeRancho: true } : {}),
      proximoIntento: null
    });
  }
}

function toRecordObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { valor: value };
}

function isTransientPullError(err: unknown): boolean {
  const policy = classifySyncError(err, { phase: 'pull' });
  return policy.retryable;
}

function waitMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

interface BatchApplyMetrics {
  appliedCount: number;
  deletedCount: number;
  reconciledCount: number;
  conflictCount: number;
  skippedPendingCount: number;
  committedCheckpoint: LocalSyncCheckpoint;
}

export const SyncPullEngine = {
  isEntityPulling(entidad: SyncEntityName): boolean {
    return inFlightPullEntities.has(entidad);
  },

  /**
   * Aplica un lote validado de cambios remotos y avanza el cursor opaco dentro de
   * una única transacción Dexie 'rw'. Si cualquier registro falla, IndexedDB revierte
   * todos los cambios del lote y conserva el cursor anterior.
   */
  async applyBatchAtomically(params: {
    entidad: SyncEntityName;
    ranchId?: string;
    response: SyncPullResponseDto<Record<string, unknown>>;
    currentCheckpoint?: LocalSyncCheckpoint;
  }): Promise<BatchApplyMetrics> {
    const entityTable = getSyncEntityTable(params.entidad);
    if (!entityTable) {
      throw new Error(`No existe tabla local configurada para la entidad ${params.entidad}.`);
    }

    const tables: Table<unknown, string>[] = [
      entityTable as unknown as Table<unknown, string>,
      db.outbox as unknown as Table<unknown, string>,
      db.syncConflicts as unknown as Table<unknown, string>,
      db.syncCheckpoints as unknown as Table<unknown, string>
    ];

    // Se incluyen tablas padre para resolver referencias remoteId -> UUID local en modo lectura
    if (params.entidad !== 'ranches') {
      tables.push(db.ranches as unknown as Table<unknown, string>);
    }
    if (params.entidad !== 'cattle') {
      tables.push(db.cattle as unknown as Table<unknown, string>);
    }
    if (params.entidad !== 'lots') {
      tables.push(db.lots as unknown as Table<unknown, string>);
    }
    if (params.entidad === 'cattle' || params.entidad === 'movements') {
      tables.push(db.pastures as unknown as Table<unknown, string>);
    }
    if (params.entidad === 'cattle') {
      tables.push(db.cattleScopeExits as unknown as Table<unknown, string>);
    }
    if (params.entidad !== 'healthRecords') {
      tables.push(db.healthRecords as unknown as Table<unknown, string>);
    }
    if (params.entidad !== 'treatments') {
      tables.push(db.treatments as unknown as Table<unknown, string>);
    }

    return await db.transaction('rw', tables, async () => {
      let appliedCount = 0;
      let deletedCount = 0;
      let reconciledCount = 0;
      let conflictCount = 0;
      let skippedPendingCount = 0;

      for (const change of params.response.cambios) {
        const existing = await this.findExistingLocalRecord(entityTable, change, params.entidad);
        const cattleRemoteId = params.entidad === 'cattle' && typeof change.remoteId === 'string'
          ? change.remoteId : undefined;
        const pullRanch = params.ranchId;
        const scopeExit = cattleRemoteId && change.retiradoDelRancho && pullRanch
          ? await recordCattleScopeExit(cattleRemoteId, pullRanch, change.versionServidor, existing)
          : false;
        if (change.retiradoDelRancho &&
            (!existing || existing.ranchId !== pullRanch ||
             Number(existing.serverVersion) > Number(change.versionServidor))) {
          if (scopeExit) deletedCount++;
          continue;
        }
        const exit = cattleRemoteId && !change.retiradoDelRancho
          ? await db.cattleScopeExits.get(cattleRemoteId)
          : undefined;
        if (!canHydrateCattle(exit, pullRanch, change.versionServidor)) continue;

        const pendingOps = existing
          ? (await this.findUnconfirmedOutboxOps(params.entidad, existing.id)).filter((op) => !op.retiroDeRancho)
          : [];
        const isRemoteDelete = change.eliminado === true || change.operacion === 'DELETE';
        const receivedAtDestination = Boolean(cattleRemoteId && pullRanch && existing?.ranchId &&
          pullRanch !== existing.ranchId && !isRemoteDelete &&
          (existing.scopeRemoved || Number(change.versionServidor) > Number(existing.serverVersion ?? 0)));
        if (receivedAtDestination && cattleRemoteId && existing?.ranchId) {
          await holdRetiredOperations(pendingOps, existing.ranchId);
          await recordCattleScopeExit(cattleRemoteId, existing.ranchId, change.versionServidor, existing);
        }

        const hasPendingLocalChanges = !receivedAtDestination && (
          Boolean(
            existing && !(exit && existing.scopeRemoved) &&
              (existing.syncStatus === 'pending' ||
                existing.syncStatus === 'conflict' ||
                existing.syncStatus === 'error')
          ) || pendingOps.length > 0
        );

        if (change.retiradoDelRancho && existing) {
          if (hasPendingLocalChanges) {
            await holdRetiredOperations(pendingOps, pullRanch);
            await entityTable.update(existing.id, { scopeRemoved: true, syncStatus: 'error' });
          } else {
            await entityTable.delete(existing.id);
          }
          deletedCount++;
          continue;
        }

        if (hasPendingLocalChanges && existing) {
          const outcome = await this.handlePendingLocalCollision({
            entidad: params.entidad,
            entityTable,
            existing,
            pendingOps,
            change,
            isRemoteDelete
          });

          if (outcome === 'reconciled_by_operation_id') {
            reconciledCount++;
            if (isRemoteDelete) {
              deletedCount++;
            } else {
              appliedCount++;
            }
          } else if (outcome === 'conflict_recorded') {
            conflictCount++;
          } else if (outcome === 'convergent_delete_confirmed') {
            deletedCount++;
          } else {
            skippedPendingCount++;
          }
          continue;
        }

        // Protección monotónica contra reintentos o repeticiones de versiones ya superadas
        if (existing && existing.serverVersion !== null && existing.serverVersion !== undefined) {
          const existingNumericVersion = Number(existing.serverVersion);
          const incomingNumericVersion = Number(change.versionServidor);
          if (
            Number.isFinite(existingNumericVersion) &&
            Number.isFinite(incomingNumericVersion) &&
            incomingNumericVersion < existingNumericVersion
          ) {
            continue;
          }
        }

        if (isRemoteDelete) {
          if (await this.applyRemoteDelete(params.entidad, entityTable, change, existing)) {
            deletedCount++;
          }
          continue;
        }

        // UPSERT limpio sin mutaciones locales pendientes
        const mappedRecord = await mapRemoteChangeToLocalEntity(
          params.entidad,
          !existing && exit ? { ...change, clientUuid: exit.idEntidad } : change,
          existing
        );
        if (!existing && exit?.localNumericId != null) mappedRecord.localNumericId = exit.localNumericId;
        await entityTable.put(mappedRecord);
        appliedCount++;
      }

      // Paso final dentro de la misma transacción: avanzar el cursor opaco por rancho
      const nextCheckpoint = CheckpointRepository.buildNextCheckpoint({
        entidad: params.entidad,
        ranchId: params.ranchId,
        currentCheckpoint: params.currentCheckpoint,
        siguienteCursorOpaco: params.response.siguienteCursorOpaco,
        fechaServidor: params.response.fechaServidor
      });

      await db.syncCheckpoints.put(nextCheckpoint);

      return {
        appliedCount,
        deletedCount,
        reconciledCount,
        conflictCount,
        skippedPendingCount,
        committedCheckpoint: nextCheckpoint
      };
    });
  },

  async applyRemoteDelete(
    entidad: SyncEntityName,
    entityTable: Table<BaseLocalEntity, string>,
    change: SyncRemoteChangeItemDto<Record<string, unknown>>,
    existing?: BaseLocalEntity
  ): Promise<boolean> {
    if (entidad === 'movements' && change.datos && !change.retiradoDelRancho) {
      const movement = await mapRemoteChangeToLocalEntity(entidad, change, existing);
      await entityTable.put({ ...movement, deletedAt: change.actualizadoEnServidor });
      return true;
    }

    if (!existing) return false;
    const tombstonePatch: Partial<BaseLocalEntity> = {
      remoteId: change.remoteId,
      deletedAt: existing.deletedAt || change.actualizadoEnServidor,
      updatedAt: change.actualizadoEnServidor,
      serverVersion: change.versionServidor,
      syncStatus: 'synced'
    };
    await entityTable.update(existing.id, tombstonePatch as unknown as UpdateSpec<BaseLocalEntity>);
    return true;
  },

  async findExistingLocalRecord(
    entityTable: Table<BaseLocalEntity, string>,
    change: SyncRemoteChangeItemDto<Record<string, unknown>>,
    entidad?: SyncEntityName
  ): Promise<BaseLocalEntity | undefined> {
    const byRemoteId = await entityTable.where('remoteId').equals(change.remoteId).first();
    if (byRemoteId) return byRemoteId;

    if (change.clientUuid) {
      const byClientUuid = await entityTable.get(change.clientUuid);
      if (byClientUuid) return byClientUuid;
    }

    // El Backend (`SyncController`) entrega `idRegistro` (UUID) en `remoteId` y `clientUuid: null`.
    // Buscar también por llave primaria local evita duplicar o sobrescribir silenciosamente registros pendientes.
    if (typeof change.remoteId === 'string' && change.remoteId.trim().length > 0) {
      const byPrimaryId = await entityTable.get(change.remoteId.trim());
      if (byPrimaryId) return byPrimaryId;
    }

    // Unicidad por animal en genealogía: evita crear dos registros para el mismo `cattleId`
    // y detecta colisiones si el dispositivo local tenía cambios pendientes para el mismo ejemplar.
    if (entidad === 'genealogy' && change.datos && typeof change.datos === 'object') {
      const rawAnimalId = change.datos.idAnimal ?? change.datos.cattleId ?? change.datos.animalId;
      if (typeof rawAnimalId === 'string' && rawAnimalId.trim().length > 0) {
        const byAnimal = await db.genealogy.where('cattleId').equals(rawAnimalId.trim()).first();
        if (byAnimal) return byAnimal as unknown as BaseLocalEntity;
      }
    }

    return undefined;
  },

  async findUnconfirmedOutboxOps(
    entidad: SyncEntityName,
    idEntidad: string
  ): Promise<LocalOutboxQueue[]> {
    const ops = await db.outbox
      .where('idEntidad')
      .equals(idEntidad)
      .filter((op) => op.entidad === entidad && op.estado !== 'confirmed')
      .toArray();
    return ops.sort((a, b) => a.fechaCreacion.localeCompare(b.fechaCreacion));
  },

  /**
   * Protege registros con mutaciones locales pendientes y reconcilia cambios propios:
   * 1. Si `change.idOperacion` coincide con una operación local en Outbox, confirma esa operación
   *    sin generar conflicto falso y sin sobrescribir modificaciones locales posteriores no confirmadas.
   * 2. Nunca sobrescribe modificaciones locales pendientes de otro origen.
   * 3. Si la versión o eliminación remota proviene de otro dispositivo y diverge, registra conflicto.
   */
  async handlePendingLocalCollision(params: {
    entidad: SyncEntityName;
    entityTable: Table<BaseLocalEntity, string>;
    existing: BaseLocalEntity;
    pendingOps: LocalOutboxQueue[];
    change: SyncRemoteChangeItemDto<Record<string, unknown>>;
    isRemoteDelete: boolean;
  }): Promise<
    | 'reconciled_by_operation_id'
    | 'conflict_recorded'
    | 'convergent_delete_confirmed'
    | 'preserved_pending'
  > {
    const { entidad, entityTable, existing, pendingOps, change, isRemoteDelete } = params;
    const headOp = pendingOps[0];

    // 1. Correlación exacta por `idOperacion`: este cambio remoto corresponde a nuestra propia operación local
    const matchedLocalOp = change.idOperacion
      ? pendingOps.find((op) => op.idOperacion === change.idOperacion)
      : undefined;

    if (matchedLocalOp) {
      const now = new Date().toISOString();
      await db.outbox.update(matchedLocalOp.idOperacion, {
        estado: 'confirmed',
        ultimoError: null,
        proximoIntento: null,
        ultimaReconciliacionEn: now
      });

      // Cerrar cualquier conflicto obsoleto vinculado a esa misma operación
      const linkedConflicts = await db.syncConflicts
        .where('idOperacion')
        .equals(matchedLocalOp.idOperacion)
        .toArray();
      for (const c of linkedConflicts) {
        if (c.estadoResolucion === 'pendiente') {
          await db.syncConflicts.update(c.idConflicto, {
            estadoResolucion: 'resuelto_servidor',
            fechaResolucion: now,
            notasResolucion: 'Reconciliado vía Pull: idOperacion confirmado por el servidor.'
          });
        }
      }

      const remainingOps = pendingOps.filter(
        (op) => op.idOperacion !== matchedLocalOp.idOperacion
      );

      // Encadenar versionBase en operaciones locales posteriores pendientes sobre el mismo registro
      for (const sibling of remainingOps) {
        const matchesChain =
          (matchedLocalOp.versionBase === null && sibling.versionBase === null) ||
          (matchedLocalOp.versionBase !== null &&
            sibling.versionBase !== null &&
            String(sibling.versionBase) === String(matchedLocalOp.versionBase));
        if (
          matchesChain &&
          (sibling.estado === 'pending' ||
            sibling.estado === 'retryable' ||
            sibling.estado === 'unknown_result')
        ) {
          await db.outbox.update(sibling.idOperacion, {
            versionBase: change.versionServidor
          });
        }
      }

      if (remainingOps.length === 0) {
        if (isRemoteDelete) {
          await this.applyRemoteDelete(entidad, entityTable, change, existing);
        } else {
          const mappedRecord = await mapRemoteChangeToLocalEntity(entidad, change, existing);
          await entityTable.put({
            ...mappedRecord,
            syncStatus: 'synced'
          });
        }
      } else {
        // Hay modificaciones locales posteriores aún no enviadas: NO sobrescribir sus campos;
        // actualizar únicamente metadatos de versión y remoteId.
        const metadataPatch: Partial<BaseLocalEntity> = {
          remoteId: change.remoteId,
          serverVersion: change.versionServidor,
          syncStatus: resolveEntitySyncStatusFromRemainingOps(remainingOps)
        };
        await entityTable.update(
          existing.id,
          metadataPatch as unknown as UpdateSpec<BaseLocalEntity>
        );
      }

      return 'reconciled_by_operation_id';
    }

    // 2. Caso convergente: ambos dispositivos eliminaron el mismo registro
    if (isRemoteDelete && (existing.deletedAt || headOp?.tipoOperacion === 'DELETE')) {
      await this.applyRemoteDelete(entidad, entityTable, change, existing);

      for (const op of pendingOps) {
        if (op.tipoOperacion === 'DELETE') {
          await db.outbox.update(op.idOperacion, {
            estado: 'confirmed',
            ultimoError: null,
            proximoIntento: null
          });
        }
      }

      return 'convergent_delete_confirmed';
    }

    const baseVersion = existing.serverVersion ?? headOp?.versionBase ?? null;
    const numericBase = baseVersion !== null ? Number(baseVersion) : Number.NaN;
    const numericRemote = Number(change.versionServidor);
    const hasNumericComparison = Number.isFinite(numericBase) && Number.isFinite(numericRemote);

    const hasVersionDivergence =
      isRemoteDelete ||
      baseVersion === null ||
      (hasNumericComparison
        ? numericRemote > numericBase
        : String(baseVersion) !== String(change.versionServidor));

    if (!hasVersionDivergence) {
      // Misma versión servidor conocida: conservar el cambio local pendiente intacto sin sobrescribir
      if (existing.remoteId === undefined || existing.remoteId === null) {
        const remoteIdPatch: Partial<BaseLocalEntity> = { remoteId: change.remoteId };
        await entityTable.update(
          existing.id,
          remoteIdPatch as unknown as UpdateSpec<BaseLocalEntity>
        );
      }
      return 'preserved_pending';
    }

    // 3. Divergencia real (otro dispositivo modificó el registro): conservar ambas versiones
    const now = new Date().toISOString();
    const conflictType: ConflictType = isRemoteDelete
      ? 'DELETED_ON_SERVER'
      : 'VERSION_MISMATCH';

    const conflictMessage = isRemoteDelete
      ? 'El registro fue eliminado en otro dispositivo mientras tenía modificaciones locales pendientes.'
      : `Conflicto detectado durante descarga incremental: versión base local (${String(baseVersion)}) vs versión servidor (${String(change.versionServidor)}).`;

    const entityConflictPatch: Partial<BaseLocalEntity> = {
      remoteId: existing.remoteId ?? change.remoteId,
      syncStatus: 'conflict'
    };
    await entityTable.update(
      existing.id,
      entityConflictPatch as unknown as UpdateSpec<BaseLocalEntity>
    );

    const syntheticOperation: LocalOutboxQueue = headOp ?? {
      id: generateUuid(),
      idOperacion: generateUuid(),
      entidad,
      idEntidad: existing.id,
      tipoOperacion: existing.deletedAt ? 'DELETE' : 'UPDATE',
      versionBase: baseVersion,
      payload: existing,
      estado: 'conflict',
      fechaCreacion: now,
      intentos: 0,
      ultimoError: conflictMessage,
      proximoIntento: null
    };

    if (headOp) {
      await db.outbox.update(headOp.idOperacion, {
        estado: 'conflict',
        ultimoError: conflictMessage,
        proximoIntento: null
      });
    }

    const existingConflict = await db.syncConflicts
      .where('idOperacion')
      .equals(syntheticOperation.idOperacion)
      .first();

    const conflictRecord: LocalSyncConflict = {
      idConflicto: existingConflict?.idConflicto ?? generateUuid(),
      idOperacion: syntheticOperation.idOperacion,
      entidad,
      idEntidad: existing.id,
      remoteId: change.remoteId,
      operacionLocal: { ...syntheticOperation, estado: 'conflict', ultimoError: conflictMessage },
      datosLocales: toRecordObject(headOp?.payload ?? existing),
      versionBase: baseVersion,
      estadoServidor: isRemoteDelete
        ? { ...(change.datos ?? {}), eliminado: true, remoteId: change.remoteId }
        : (change.datos ?? null),
      versionServidor: change.versionServidor,
      tipoConflicto: conflictType,
      estadoResolucion: 'pendiente',
      fechaDeteccion: existingConflict?.fechaDeteccion ?? now,
      fechaResolucion: null,
      notasResolucion: null
    };

    await db.syncConflicts.put(conflictRecord);
    return 'conflict_recorded';
  },

  /**
   * Descarga incrementalmente todas las páginas disponibles para una entidad
   * avanzando el cursor opaco página por página de manera atómica.
   */
  async pullEntity(
    entidad: SyncEntityName,
    options: PullOptions = {}
  ): Promise<PullEntitySummary> {
    const isDatabaseCurrent = DatabaseManager.captureContext();
    const isCurrent = () => isDatabaseCurrent() && canSyncActiveAccount() &&
      (options.isSessionStillValid?.() ?? true);
    const initialCheckpoint = isCurrent() ? await CheckpointRepository.getByEntity(entidad) : undefined;
    const previousCursor = CheckpointRepository.extractCursorForRanch(
      initialCheckpoint,
      options.ranchId
    );

    const summary: PullEntitySummary = {
      entidad,
      ranchId: options.ranchId,
      status: 'completed',
      pagesProcessed: 0,
      appliedCount: 0,
      deletedCount: 0,
      reconciledCount: 0,
      conflictCount: 0,
      skippedPendingCount: 0,
      retriesPerformed: 0,
      previousCursor,
      currentCursor: previousCursor
    };

    const stopForAccountChange = () => ({ ...summary, status: 'session_changed' as const });
    if (!isCurrent()) return stopForAccountChange();
    if (inFlightPullEntities.has(entidad)) {
      summary.status = 'already_running';
      return summary;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      summary.status = 'offline';
      return summary;
    }

    const availability = SyncHttpClient.getEndpointAvailability();
    if (!availability.pullDisponible) {
      summary.status = 'endpoint_not_configured';
      return summary;
    }

    const pageSize = Math.min(500, Math.max(1, options.pageSize ?? 100));
    const maxPagesPerPass = Math.max(1, options.maxPagesPerPass ?? 50);
    const maxRetriesPerPage = Math.max(0, options.maxRetriesPerPage ?? 2);
    const baseRetryDelayMs = Math.max(0, options.retryDelayMs ?? 400);

    inFlightPullEntities.add(entidad);

    try {
      let activeCheckpoint = initialCheckpoint;
      let requestCursor = previousCursor;
      let hasMorePages = true;

      while (hasMorePages && summary.pagesProcessed < maxPagesPerPass) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          summary.status = 'offline';
          return summary;
        }

        // 1. Solicitar lote posterior al último cursor opaco confirmado (con reintentos transitorios acotados)
        let response: SyncPullResponseDto<Record<string, unknown>> | null = null;
        let attempt = 0;

        while (response === null) {
          if (!isCurrent()) return stopForAccountChange();
          try {
            response = await SyncHttpClient.fetchChanges<Record<string, unknown>>({
              entidad,
              cursorOpaco: requestCursor,
              limite: pageSize,
              ranchId: options.ranchId
            });
          } catch (fetchErr) {
            if (!isCurrent()) return stopForAccountChange();
            const policy = classifySyncError(fetchErr, { phase: 'pull' });
            const canRetry =
              attempt < maxRetriesPerPage &&
              policy.retryable &&
              isTransientPullError(fetchErr) &&
              (typeof navigator === 'undefined' || navigator.onLine);

            if (!canRetry) {
              throw fetchErr;
            }

            attempt++;
            summary.retriesPerformed = (summary.retriesPerformed ?? 0) + 1;
            const retryDelayMs = computeBackoffWithJitterMs({
              attempt: attempt - 1,
              baseMs: baseRetryDelayMs,
              maxMs: 5_000,
              retryAfterMs: policy.retryAfterMs,
              maxRetryAfterMs: 5_000
            });
            await waitMs(retryDelayMs);
          }
        }

        // 2. Aplicar cambios y actualizar checkpoint por rancho en la misma transacción Dexie
        if (!isCurrent()) return stopForAccountChange();
        const batchMetrics = await this.applyBatchAtomically({
          entidad,
          ranchId: options.ranchId,
          response,
          currentCheckpoint: activeCheckpoint
        });

        if (!isCurrent()) return stopForAccountChange();
        summary.pagesProcessed++;
        summary.appliedCount += batchMetrics.appliedCount;
        summary.deletedCount += batchMetrics.deletedCount;
        summary.reconciledCount = (summary.reconciledCount ?? 0) + batchMetrics.reconciledCount;
        summary.conflictCount += batchMetrics.conflictCount;
        summary.skippedPendingCount += batchMetrics.skippedPendingCount;

        activeCheckpoint = batchMetrics.committedCheckpoint;
        const nextCursor = CheckpointRepository.extractCursorForRanch(
          activeCheckpoint,
          options.ranchId
        );
        summary.currentCursor = nextCursor;

        // Protección contra paginación estancada del servidor
        if (response.hayMasPaginas && nextCursor === requestCursor) {
          summary.status = 'pagination_stalled';
          summary.errorMessage =
            'El servidor indicó hayMasPaginas=true sin avanzar siguienteCursorOpaco.';
          await SyncMetadataRepository.recordError(entidad, {
            phase: 'pull',
            message: summary.errorMessage,
            ranchId: options.ranchId
          });
          break;
        }

        requestCursor = nextCursor;
        hasMorePages = response.hayMasPaginas;
      }

      if (summary.status === 'completed') {
        await SyncMetadataRepository.recordSuccess(entidad, 'pull', options.ranchId);
      }

      return summary;
    } catch (err) {
      if (!isCurrent()) return stopForAccountChange();
      // Si la transacción o la red falló, activeCheckpoint conserva el último cursor comprometido
      const persistedAfterFailure = await CheckpointRepository.getByEntity(entidad);
      if (!isCurrent()) return stopForAccountChange();
      summary.currentCursor =
        CheckpointRepository.extractCursorForRanch(persistedAfterFailure, options.ranchId) ??
        previousCursor;

      const policy = classifySyncError(err, { phase: 'pull' });
      const message =
        err instanceof Error ? err.message : 'Error al procesar lote incremental.';
      summary.errorMessage = message;
      summary.errorCategory = policy.category;

      if (err instanceof ApiError) {
        summary.httpStatus = err.status;
        if (policy.category === 'AUTH_EXPIRED' || err.status === 401) {
          summary.status = 'auth_required';
          await SyncMetadataRepository.recordError(entidad, {
            phase: 'pull',
            message:
              'Sesión expirada (401). Inicia sesión nuevamente para descargar cambios.',
            code: 401,
            category: 'AUTH_EXPIRED',
            ranchId: options.ranchId
          });
          return summary;
        }
        if (policy.category === 'FORBIDDEN' || err.status === 403) {
          summary.status = 'forbidden';
          await SyncMetadataRepository.recordError(entidad, {
            phase: 'pull',
            message:
              message ||
              'Permisos insuficientes sobre el rancho (403). Tus datos locales permanecen intactos.',
            code: 403,
            category: 'FORBIDDEN',
            ranchId: options.ranchId
          });
          return summary;
        }
        if (
          (policy.category === 'NETWORK_ERROR' && err.status === 0) ||
          (typeof navigator !== 'undefined' && !navigator.onLine)
        ) {
          summary.status = 'offline';
          await SyncMetadataRepository.recordError(entidad, {
            phase: 'pull',
            message: 'Conexión perdida durante la descarga incremental.',
            code: 0,
            category: 'NETWORK_ERROR',
            ranchId: options.ranchId
          });
          return summary;
        }
        summary.status = 'transaction_failed';
        await SyncMetadataRepository.recordError(entidad, {
          phase: 'pull',
          message,
          code: err.status,
          category: policy.category,
          ranchId: options.ranchId
        });
        return summary;
      }

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        summary.status = 'offline';
        await SyncMetadataRepository.recordError(entidad, {
          phase: 'pull',
          message: 'Conexión perdida durante la descarga incremental.',
          code: 0,
          category: 'NETWORK_ERROR',
          ranchId: options.ranchId
        });
        return summary;
      }

      summary.status = 'transaction_failed';
      await SyncMetadataRepository.recordError(entidad, {
        phase: 'pull',
        message,
        category: policy.category,
        ranchId: options.ranchId
      });
      return summary;
    } finally {
      inFlightPullEntities.delete(entidad);
    }
  },

  /**
   * Ejecuta la descarga incremental en orden topológico (catálogos padre antes que hijos).
   */
  async pullAllEntities(options: PullOptions = {}): Promise<PullEntitySummary[]> {
    const isDatabaseCurrent = DatabaseManager.captureContext();
    const results: PullEntitySummary[] = [];
    for (const entidad of PULL_ENTITY_ORDER) {
      if (!isDatabaseCurrent()) break;
      const entityResult = await this.pullEntity(entidad, options);
      results.push(entityResult);
      if (
        entityResult.status === 'session_changed' ||
        entityResult.status === 'offline' ||
        entityResult.status === 'auth_required' ||
        entityResult.status === 'forbidden' ||
        entityResult.status === 'endpoint_not_configured' ||
        (entityResult.status === 'transaction_failed' &&
          (entityResult.httpStatus === 401 ||
            entityResult.httpStatus === 403 ||
            (entityResult.errorMessage &&
              /401|403|permiso|membresía|autoriz|sesión/i.test(entityResult.errorMessage))))
      ) {
        break;
      }
    }
    return results;
  }
};
