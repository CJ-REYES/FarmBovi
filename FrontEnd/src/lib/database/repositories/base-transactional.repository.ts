import type { Table, UpdateSpec } from 'dexie';
import { generateUuid, isValidUuid } from '../../uuid';
import { DatabaseManager, db } from '../db';
import { canHydrateCattle } from '../cattle-scope';
import { computeStableNegativeId } from '../migrations';
import { StorageQuotaExceededError, isQuotaExceededError } from '../storage-monitor';
import { OutboxRepository } from './outbox.repository';
import type {
  BaseLocalEntity,
  LocalOutboxQueue,
  OutboxOperationType,
  SyncEntityName
} from '../schema';

export class DuplicateEntityUuidError extends Error {
  readonly entityName: SyncEntityName;
  readonly entityId: string;

  constructor(entityName: SyncEntityName, entityId: string) {
    super(`El UUID ${entityId} ya identifica un registro en ${entityName}.`);
    this.name = 'DuplicateEntityUuidError';
    this.entityName = entityName;
    this.entityId = entityId;
  }
}

const inFlightOperationKeys = new Set<string>();

function canonicalSerialize(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerialize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const entries = sortedKeys.map((k) => `${JSON.stringify(k)}:${canonicalSerialize(record[k])}`);
  return `{${entries.join(',')}}`;
}

export class BaseTransactionalRepository<T extends BaseLocalEntity> {
  protected readonly entityName: SyncEntityName;

  constructor(entityName: SyncEntityName) {
    this.entityName = entityName;
  }

  protected get table(): Table<T, string> {
    return db.table<T, string>(this.entityName);
  }

  protected async resolveNextEntityTimestamp(idEntidad: string): Promise<string> {
    const existingOps = await OutboxRepository.getByEntity(this.entityName, idEntidad);
    const nowMs = Date.now();
    if (existingOps.length === 0) {
      return new Date(nowMs).toISOString();
    }

    const maxExistingMs = existingOps.reduce((max, op) => {
      const parsed = Date.parse(op.fechaCreacion);
      return Number.isNaN(parsed) ? max : Math.max(max, parsed);
    }, 0);

    const safeMs = Math.max(nowMs, maxExistingMs + 1);
    return new Date(safeMs).toISOString();
  }

  protected async isDuplicatePendingOperation(
    idEntidad: string,
    tipoOperacion: OutboxOperationType,
    payload: unknown
  ): Promise<boolean> {
    const existingOps = await OutboxRepository.getByEntity(this.entityName, idEntidad);
    const activeOps = existingOps.filter((op) =>
      tipoOperacion === 'CREATE'
        ? op.estado === 'pending' ||
          op.estado === 'processing' ||
          op.estado === 'retryable' ||
          op.estado === 'unknown_result' ||
          op.estado === 'failed'
        : op.estado === 'pending' ||
          op.estado === 'processing' ||
          op.estado === 'retryable' ||
          op.estado === 'unknown_result'
    );
    if (activeOps.length === 0) return false;

    const latestOp = activeOps[activeOps.length - 1];

    if (latestOp.tipoOperacion !== tipoOperacion) return false;
    if (tipoOperacion === 'DELETE') return true;

    return canonicalSerialize(latestOp.payload) === canonicalSerialize(payload);
  }

  async executeOutboxTransaction(
    data: Partial<T>,
    operation: OutboxOperationType,
    payload?: unknown
  ): Promise<T> {
    // Garantizar que los UUID de entidad y de operación se generen ANTES de abrir
    // o mutar IndexedDB: si falla Web Crypto, la base local permanece intacta.
    const preparedRecordId = operation === 'CREATE' ? data.id || generateUuid() : data.id;
    const preparedOperationId = generateUuid();

    const lockTarget = String(data.id ?? canonicalSerialize(payload ?? data));
    const lockKey = `${DatabaseManager.getActiveDatabaseName()}:${this.entityName}:${operation}:${lockTarget}`;

    if (inFlightOperationKeys.has(lockKey)) {
      throw new Error('Operación duplicada bloqueada: ya existe una transacción en curso.');
    }

    inFlightOperationKeys.add(lockKey);

    try {
      return await db.transaction('rw', [this.table, db.outbox, db.syncConflicts], async () => {
        const recordId = preparedRecordId;

        if (operation === 'CREATE') {
          if (!recordId || !isValidUuid(recordId)) {
            throw new Error(`Identificador UUID válido requerido para CREATE en ${this.entityName}.`);
          }
          const now = await this.resolveNextEntityTimestamp(recordId);
          const effectivePayload = payload ?? data;

          const existingRecord = await this.table.get(recordId);
          if (existingRecord) {
            const isDup = !existingRecord.deletedAt && await this.isDuplicatePendingOperation(
              recordId,
              'CREATE',
              effectivePayload
            );
            if (isDup) {
              return existingRecord;
            }
            // El UUID identifica el mismo expediente aunque ya tenga una baja local.
            throw new DuplicateEntityUuidError(this.entityName, recordId);
          }

          const newRecord = {
            ...(data as T),
            id: recordId,
            localNumericId: data.localNumericId ?? computeStableNegativeId(recordId),
            createdAt: now,
            updatedAt: now,
            syncStatus: 'pending',
            serverVersion: null,
            deletedAt: null
          } as T;

          await this.table.put(newRecord);

          const outboxEntry: LocalOutboxQueue = {
            ...OutboxRepository.createOperationRecord({
              idOperacion: preparedOperationId,
              entidad: this.entityName,
              idEntidad: recordId,
              tipoOperacion: 'CREATE',
              versionBase: null,
              payload: effectivePayload,
              idRancho: newRecord.ranchId ?? null
            }),
            fechaCreacion: now
          };

          const existingOpCollision = await db.outbox.get(outboxEntry.idOperacion);
          if (existingOpCollision) {
            throw new Error(
              `Colisión de idOperacion ${outboxEntry.idOperacion} al encolar CREATE en ${this.entityName}.`
            );
          }
          await db.outbox.put(outboxEntry);
          const persisted = await this.table.get(recordId);
          if (!persisted) {
            throw new Error(`No se pudo confirmar la creación local en ${this.entityName}.`);
          }
          return persisted;
        }

        if (!recordId) {
          throw new Error(`Identificador local requerido para ${operation} en ${this.entityName}.`);
        }

        const current = await this.table.get(recordId);
        if (!current) {
          throw new Error(`Registro no encontrado en ${this.entityName} para ${operation}.`);
        }

        if (current.deletedAt) {
          if (operation === 'DELETE') {
            return current;
          }
          throw new Error(`No se puede modificar un registro eliminado en ${this.entityName}.`);
        }

        const effectivePayload = payload ?? data;
        const isDuplicate = await this.isDuplicatePendingOperation(
          recordId,
          operation,
          effectivePayload
        );
        if (isDuplicate) {
          return current;
        }

        const now = await this.resolveNextEntityTimestamp(recordId);
        const versionBase: number | string | null = current.serverVersion ?? null;

        if (operation === 'UPDATE') {
          const updateChanges = {
            ...data,
            id: current.id,
            localNumericId: current.localNumericId ?? computeStableNegativeId(current.id),
            updatedAt: now,
            syncStatus: 'pending'
          } as UpdateSpec<T>;
          await this.table.update(recordId, updateChanges);
        } else if (operation === 'DELETE') {
          // Si el registro es puramente local (nunca confirmado en el servidor),
          // cancelar sus operaciones pendientes/fallidas en lugar de encolar un DELETE
          // huérfano que provocaría errores 409/400 al sincronizar.
          const entityOutboxOps = await db.outbox
            .where('[entidad+idEntidad]')
            .equals([this.entityName, recordId])
            .toArray();
          const mayExistOnServer =
            Boolean(current.remoteId) ||
            (current.serverVersion !== null && current.serverVersion !== undefined) ||
            entityOutboxOps.some(
              (op) => op.estado === 'confirmed' || op.estado === 'processing' || op.estado === 'unknown_result'
            );

          if (!mayExistOnServer) {
            const unconfirmedIds = entityOutboxOps
              .filter((op) => op.estado !== 'confirmed')
              .map((op) => op.idOperacion);
            if (unconfirmedIds.length > 0) {
              await db.outbox.bulkDelete(unconfirmedIds);
            }
            const relatedConflicts = await db.syncConflicts
              .where('idEntidad')
              .equals(recordId)
              .filter((c) => c.entidad === this.entityName)
              .toArray();
            if (relatedConflicts.length > 0) {
              await db.syncConflicts.bulkDelete(relatedConflicts.map((c) => c.idConflicto));
            }

            const localOnlyTombstone: Partial<BaseLocalEntity> = {
              deletedAt: now,
              updatedAt: now,
              syncStatus: 'synced'
            };
            await this.table.update(recordId, localOnlyTombstone as unknown as UpdateSpec<T>);

            const cancelledRecord = await this.table.get(recordId);
            if (!cancelledRecord) {
              throw new Error(`Fallo al verificar consistencia tras DELETE local en ${this.entityName}.`);
            }
            return cancelledRecord;
          }

          const tombstoneChanges: Partial<BaseLocalEntity> = {
            deletedAt: now,
            updatedAt: now,
            syncStatus: 'pending'
          };
          await this.table.update(recordId, tombstoneChanges as unknown as UpdateSpec<T>);
        }

        const outboxEntry: LocalOutboxQueue = {
          ...OutboxRepository.createOperationRecord({
            idOperacion: preparedOperationId,
            entidad: this.entityName,
            idEntidad: recordId,
            tipoOperacion: operation,
            versionBase,
            payload: effectivePayload,
            idRancho: (data.ranchId ?? current.ranchId) ?? null
          }),
          fechaCreacion: now
        };

        const existingOpCollision = await db.outbox.get(outboxEntry.idOperacion);
        if (existingOpCollision) {
          throw new Error(
            `Colisión de idOperacion ${outboxEntry.idOperacion} al encolar ${operation} en ${this.entityName}.`
          );
        }
        await db.outbox.put(outboxEntry);

        const updatedRecord = await this.table.get(recordId);
        if (!updatedRecord) {
          throw new Error(`Fallo al verificar consistencia tras ${operation} en ${this.entityName}.`);
        }
        return updatedRecord;
      });
    } catch (err) {
      if (isQuotaExceededError(err)) {
        throw new StorageQuotaExceededError(undefined, {
          cause: err,
          entityName: this.entityName
        });
      }
      throw err;
    } finally {
      inFlightOperationKeys.delete(lockKey);
    }
  }

  async create(
    data: Omit<T, keyof BaseLocalEntity> & Partial<BaseLocalEntity>,
    payload?: unknown
  ): Promise<T> {
    return await this.executeOutboxTransaction(data as Partial<T>, 'CREATE', payload ?? data);
  }

  async update(identifier: string | number, changes: Partial<T>, payload?: unknown): Promise<T> {
    const existing = await this.resolveByIdentifier(identifier);
    if (!existing) {
      throw new Error(`Registro no encontrado en ${this.entityName} para actualización.`);
    }
    return await this.executeOutboxTransaction(
      { ...changes, id: existing.id },
      'UPDATE',
      payload ?? changes
    );
  }

  async softDelete(identifier: string | number, payload?: unknown): Promise<void> {
    const existing = await this.resolveByIdentifier(identifier);
    if (!existing) return;

    await this.executeOutboxTransaction(
      { id: existing.id } as Partial<T>,
      'DELETE',
      payload ?? { id: existing.remoteId ?? existing.id }
    );
  }

  async getById(id: string): Promise<T | undefined> {
    const record = await this.table.get(id);
    return record && !record.deletedAt ? record : undefined;
  }

  async getByRemoteId(remoteId: string | number): Promise<T | undefined> {
    const record = await this.table.where('remoteId').equals(remoteId).first();
    return record && !record.deletedAt ? record : undefined;
  }

  async getByLocalNumericId(localNumericId: number): Promise<T | undefined> {
    const record = await this.table.where('localNumericId').equals(localNumericId).first();
    return record && !record.deletedAt ? record : undefined;
  }

  async resolveByIdentifier(identifier: string | number): Promise<T | undefined> {
    if (typeof identifier === 'string') {
      const byUuid = await this.table.get(identifier);
      if (byUuid) return byUuid;
      const byRemoteGuid = await this.getByRemoteId(identifier);
      if (byRemoteGuid) return byRemoteGuid;
      const parsed = Number(identifier);
      if (!Number.isNaN(parsed)) {
        return (await this.getByRemoteId(parsed)) ?? (await this.getByLocalNumericId(parsed));
      }
      return undefined;
    }

    if (identifier < 0) {
      return await this.getByLocalNumericId(identifier);
    }
    return (await this.getByRemoteId(identifier)) ?? (await this.getByLocalNumericId(identifier));
  }

  async getAll(): Promise<T[]> {
    return await this.table.filter((item) => !item.deletedAt && !item.scopeRemoved).toArray();
  }

  /**
   * Construye un índice en memoria O(1) por `id` y `remoteId` en una sola lectura
   * de IndexedDB para evitar bucles N+1 con `resolveByIdentifier()` al hidratar listados.
   */
  async getIdentifierMap(includeDeleted = true): Promise<Map<string, T>> {
    const rows = includeDeleted
      ? await this.table.toArray()
      : await this.table.filter((item) => !item.deletedAt).toArray();
    const map = new Map<string, T>();
    for (const row of rows) {
      map.set(row.id, row);
      if (row.remoteId !== undefined && row.remoteId !== null) {
        const remoteKey = String(row.remoteId);
        if (!map.has(remoteKey)) {
          map.set(remoteKey, row);
        }
      }
    }
    return map;
  }

  /**
   * Hidrata únicamente registros confirmados por el servidor central sin pisar
   * mutaciones locales pendientes, en error, en conflicto ni operaciones no confirmadas en Outbox.
   * Utiliza lectura masiva + `bulkPut` para evitar consultas N+1 en IndexedDB.
   */
  async upsertFromServer(serverItems: T[]): Promise<void> {
    if (serverItems.length === 0) return;

    for (const item of serverItems) {
      if (item.syncStatus !== 'synced') {
        throw new Error(
          `upsertFromServer solo acepta registros confirmados por servidor en ${this.entityName}.`
        );
      }
    }

    const isCattle = this.entityName === 'cattle';
    const tables = isCattle ? [this.table, db.outbox, db.cattleScopeExits] : [this.table, db.outbox];
    await db.transaction('rw', tables, async () => {
      const unconfirmedOps = await db.outbox
        .where('entidad')
        .equals(this.entityName)
        .filter((op) => op.estado !== 'confirmed')
        .toArray();
      const unconfirmedByEntity = new Map<string, LocalOutboxQueue[]>();
      for (const op of unconfirmedOps) {
        const list = unconfirmedByEntity.get(op.idEntidad) ?? [];
        list.push(op);
        unconfirmedByEntity.set(op.idEntidad, list);
      }
      const exitIds = isCattle ? [...new Set(serverItems.flatMap((item) =>
        typeof item.remoteId === 'string' ? [item.remoteId] : []
      ))] : [];
      const exitRows = exitIds.length ? await db.cattleScopeExits.bulkGet(exitIds) : [];
      const exits = new Map(exitRows.flatMap((exit) => exit ? [[exit.id, exit] as const] : []));

      const existingById = new Map<string, T>();
      const existingByRemoteId = new Map<string | number, T>();

      if (serverItems.length > 8) {
        // 1 lectura masiva en lugar de 2*N consultas secuenciales sobre IndexedDB
        const existingRows = await this.table.toArray();
        for (const row of existingRows) {
          existingById.set(row.id, row);
          if (row.remoteId !== undefined && row.remoteId !== null) {
            existingByRemoteId.set(row.remoteId, row);
          }
        }
      } else {
        for (const item of serverItems) {
          const existing =
            (item.remoteId !== undefined && item.remoteId !== null
              ? await this.table.where('remoteId').equals(item.remoteId).first()
              : undefined) ?? (await this.table.get(item.id));
          if (existing) {
            existingById.set(existing.id, existing);
            if (existing.remoteId !== undefined && existing.remoteId !== null) {
              existingByRemoteId.set(existing.remoteId, existing);
            }
          }
        }
      }

      const recordsToPut: T[] = [];

      for (const item of serverItems) {
        const exit = typeof item.remoteId === 'string' ? exits.get(item.remoteId) : undefined;
        if (!canHydrateCattle(exit, item.ranchId, item.serverVersion)) continue;
        const existing =
          (item.remoteId !== undefined && item.remoteId !== null
            ? existingByRemoteId.get(item.remoteId)
            : undefined) ?? existingById.get(item.id);

        const stableId = existing?.id || exit?.idEntidad || item.id || generateUuid();
        const pending = unconfirmedByEntity.get(stableId);
        if (pending?.some((op) => !op.retiroDeRancho)) continue;
        const replacesWithdrawnRow = exit && existing?.scopeRemoved;
        if (existing && (
          (!replacesWithdrawnRow && existing.syncStatus !== 'synced') ||
          (existing.serverVersion != null && item.serverVersion != null &&
            Number(existing.serverVersion) > Number(item.serverVersion))
        )) continue;

        const normalized: T = {
          ...item,
          id: stableId,
          localNumericId: existing?.localNumericId ?? exit?.localNumericId ?? computeStableNegativeId(stableId),
          syncStatus: 'synced'
        };

        existingById.set(stableId, normalized);
        if (normalized.remoteId !== undefined && normalized.remoteId !== null) {
          existingByRemoteId.set(normalized.remoteId, normalized);
        }
        recordsToPut.push(normalized);
      }

      if (recordsToPut.length > 0) {
        await this.table.bulkPut(recordsToPut);
      }
    });
  }

  /**
   * Importación transaccional por lotes (utilizada por MigrationService):
   * - Registros con syncStatus === 'synced' se hidratan sin pisar cambios pendientes.
   * - Registros no sincronizados se guardan junto con su operación en db.outbox
   *   dentro de la misma transacción Dexie.
   */
  async bulkUpsert(items: T[]): Promise<void> {
    if (items.length === 0) return;

    await db.transaction('rw', [this.table, db.outbox], async () => {
      const now = new Date().toISOString();

      for (const item of items) {
        const existing =
          (item.remoteId !== undefined && item.remoteId !== null
            ? await this.table.where('remoteId').equals(item.remoteId).first()
            : undefined) ?? (await this.table.get(item.id));

        if (existing && (existing.syncStatus === 'pending' || existing.syncStatus === 'conflict')) {
          continue;
        }

        const stableId = existing?.id || item.id || generateUuid();
        const localNumericId =
          existing?.localNumericId ?? item.localNumericId ?? computeStableNegativeId(stableId);

        if (item.syncStatus === 'synced') {
          const syncedRecord: T = {
            ...item,
            id: stableId,
            localNumericId,
            syncStatus: 'synced'
          };
          await this.table.put(syncedRecord);
        } else {
          const pendingRecord: T = {
            ...item,
            id: stableId,
            localNumericId,
            createdAt: item.createdAt || now,
            updatedAt: now,
            syncStatus: 'pending',
            deletedAt: item.deletedAt ?? null
          };
          await this.table.put(pendingRecord);

          const outboxOp = OutboxRepository.createOperationRecord({
            entidad: this.entityName,
            idEntidad: stableId,
            tipoOperacion: existing ? 'UPDATE' : 'CREATE',
            versionBase: existing?.serverVersion ?? null,
            payload: pendingRecord
          });
          await db.outbox.put(outboxOp);
        }
      }
    });
  }
}
