import { db } from '../db';
import { BaseTransactionalRepository } from './base-transactional.repository';
import { OutboxRepository } from './outbox.repository';
import { isQuotaExceededError, StorageQuotaExceededError } from '../storage-monitor';
import type { LocalCattle, OutboxOperationType } from '../schema';
import { CattleValidationError, EAR_TAG_UNAVAILABLE_MESSAGE } from '../../../services/cattle.validation';

const earTagCollator = new Intl.Collator('en', { sensitivity: 'base' });

class CattleTransactionalRepository extends BaseTransactionalRepository<LocalCattle> {
  constructor() {
    super('cattle', db.cattle);
  }

  async getByEarTag(arete: string): Promise<LocalCattle | undefined> {
    const normalized = arete.trim().toLowerCase();
    return await db.cattle
      .filter(
        (c) =>
          !c.deletedAt &&
          (c.arete?.trim().toLowerCase() === normalized ||
            c.areteSiniiga?.trim().toLowerCase() === normalized)
      )
      .first();
  }

  override async executeOutboxTransaction(
    data: Partial<LocalCattle>,
    operation: OutboxOperationType,
    payload?: unknown
  ): Promise<LocalCattle> {
    const arete = data.arete?.trim() || data.areteSiniiga?.trim();
    if (!arete || operation === 'DELETE') {
      return await super.executeOutboxTransaction(data, operation, payload);
    }

    try {
      return await db.transaction('rw', [this.table, db.outbox, db.syncConflicts], async () => {
        const duplicate = await this.table.filter((animal) => {
          const reservesTag = !animal.deletedAt || animal.remoteId || animal.serverVersion != null ||
            animal.syncStatus !== 'synced';
          const assignedTag = animal.arete?.trim() || animal.areteSiniiga?.trim();
          return animal.id !== data.id && Boolean(reservesTag && assignedTag &&
            earTagCollator.compare(assignedTag, arete) === 0);
        }).first();

        if (duplicate) {
          throw new CattleValidationError(EAR_TAG_UNAVAILABLE_MESSAGE, { arete: EAR_TAG_UNAVAILABLE_MESSAGE });
        }

        if (operation === 'UPDATE' && data.id && payload) {
          const corrected = await this.replaceRejectedEarTagOperation(data.id, data, payload);
          if (corrected) return corrected;
        }
        return await super.executeOutboxTransaction(data, operation, payload);
      });
    } catch (err) {
      if (isQuotaExceededError(err)) {
        throw new StorageQuotaExceededError(undefined, { cause: err, entityName: this.entityName });
      }
      throw err;
    }
  }

  private async replaceRejectedEarTagOperation(
    id: string, changes: Partial<LocalCattle>, payload: unknown
  ): Promise<LocalCattle | undefined> {
    const current = await this.table.get(id);
    if (!current || current.deletedAt) return;

    const operations = await OutboxRepository.getByEntity(this.entityName, id);
    const rejected = operations.find((op) => op.estado === 'failed' &&
      op.ultimoCodigoHttp === 409 && op.erroresValidacion?.arete?.length);
    if (!rejected) return;

    const unresolved = operations.filter((op) => op.estado !== 'confirmed' && op !== rejected);
    if (unresolved.some((op) => op.tipoOperacion !== 'UPDATE' || op.estado !== 'pending' || op.ultimoEnvioEn)) {
      throw new Error('Resuelve los otros cambios pendientes del expediente antes de corregir el arete.');
    }

    const updatedAt = await this.resolveNextEntityTimestamp(id);
    const updated: LocalCattle = { ...current, ...changes, updatedAt, syncStatus: 'pending' };
    const next = OutboxRepository.createOperationRecord({
      entidad: this.entityName,
      idEntidad: id,
      tipoOperacion: current.serverVersion == null && !current.remoteId ? 'CREATE' : 'UPDATE',
      versionBase: current.serverVersion ?? null,
      payload,
      idUsuario: rejected.idUsuario,
      idDispositivo: rejected.idDispositivo,
      idRancho: updated.ranchId ?? null
    });

    await this.table.put(updated);
    await db.outbox.bulkDelete([rejected.idOperacion, ...unresolved.map((op) => op.idOperacion)]);
    await db.outbox.add({ ...next, fechaCreacion: updatedAt });
    return updated;
  }

  async getAllWithOptions(options?: {
    ranchId?: string;
    includeDeleted?: boolean;
  }): Promise<LocalCattle[]> {
    const collection = options?.ranchId
      ? db.cattle.where('ranchId').equals(options.ranchId)
      : db.cattle.toCollection();

    const items = options?.includeDeleted
      ? await collection.toArray()
      : await collection.filter((c) => !c.deletedAt).toArray();

    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getByIdIncludingDeleted(id: string): Promise<LocalCattle | undefined> {
    return await this.resolveByIdentifier(id);
  }

  async getByLotId(loteId: string): Promise<LocalCattle[]> {
    return await db.cattle
      .where('loteId')
      .equals(loteId)
      .filter((c) => !c.deletedAt)
      .toArray();
  }
}

export const CattleRepository = new CattleTransactionalRepository();
