import { db } from '../db';
import { BaseTransactionalRepository } from './base-transactional.repository';
import type { LocalAlert } from '../schema';

function compareAlertsChronologically(
  a: LocalAlert,
  b: LocalAlert,
  order: 'asc' | 'desc' = 'asc'
): number {
  const timeA = Date.parse(a.fecha);
  const timeB = Date.parse(b.fecha);
  let diff =
    !Number.isNaN(timeA) && !Number.isNaN(timeB) && timeA !== timeB
      ? timeA - timeB
      : a.fecha.localeCompare(b.fecha);

  if (diff === 0) {
    diff = a.createdAt.localeCompare(b.createdAt);
  }
  if (diff === 0) {
    diff = a.id.localeCompare(b.id);
  }

  return order === 'asc' ? diff : -diff;
}

class AlertTransactionalRepository extends BaseTransactionalRepository<LocalAlert> {
  constructor() {
    super('alerts');
  }

  async getAllWithOptions(options?: {
    includeDeleted?: boolean;
    order?: 'asc' | 'desc';
  }): Promise<LocalAlert[]> {
    const items = await db.alerts.toArray();
    const filtered = options?.includeDeleted
      ? items
      : items.filter((a) => !a.deletedAt);

    return filtered.sort((a, b) =>
      compareAlertsChronologically(a, b, options?.order ?? 'asc')
    );
  }

  async getByIdIncludingDeleted(id: string): Promise<LocalAlert | undefined> {
    const direct = await db.alerts.get(id);
    if (direct) return direct;
    return await db.alerts.where('remoteId').equals(id).first();
  }

  async getByCattleId(cattleId: string, ranchId: string, treatmentIds: string[] = []): Promise<LocalAlert[]> {
    const [direct, linked] = await Promise.all([
      db.alerts.where('cattleId').equals(cattleId).filter((alert) => alert.ranchId === ranchId && !alert.deletedAt).toArray(),
      treatmentIds.length === 0 ? [] : db.alerts.where('treatmentId').anyOf(treatmentIds)
        .filter((alert) => alert.ranchId === ranchId && !alert.deletedAt && !alert.cattleId && !alert.lotId).toArray()
    ]);
    return [...direct, ...linked];
  }

  async markAsRead(identifier: string | number): Promise<LocalAlert> {
    const now = new Date().toISOString();
    return await this.update(
      identifier,
      { leida: true, estado: 'Completado', fechaCompletado: now },
      { estado: 'Completado', fechaCompletado: now }
    );
  }

  async getUnread(): Promise<LocalAlert[]> {
    return await db.alerts
      .filter((a) => !a.deletedAt && !a.leida && a.estado !== 'Completado' && a.estado !== 'Cancelado')
      .toArray();
  }

  /**
   * Hidrata o actualiza recordatorios desde la respuesta real del Backend
   * delegando a las reglas centrales de `BaseTransactionalRepository.upsertFromServer`.
   */
  async upsertManyFromServer(items: LocalAlert[]): Promise<void> {
    if (items.length === 0) return;
    await this.upsertFromServer(items.map((item) => ({ ...item, syncStatus: 'synced' })));
  }
}

export const AlertRepository = new AlertTransactionalRepository();
