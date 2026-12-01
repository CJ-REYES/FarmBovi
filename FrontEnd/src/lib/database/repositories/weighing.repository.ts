import { db } from '../db';
import { computeStableNegativeId } from '../migrations';
import { BaseTransactionalRepository } from './base-transactional.repository';
import type { LocalWeighing } from '../schema';
import type { EstimacionPesoBoviScaleDto } from '../../../types/weighing';

function compareWeighingsChronologically(
  a: LocalWeighing,
  b: LocalWeighing,
  order: 'asc' | 'desc' = 'desc'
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

class WeighingTransactionalRepository extends BaseTransactionalRepository<LocalWeighing> {
  constructor() {
    super('weighings');
  }

  async getAllWithOptions(options?: {
    cattleId?: string;
    includeDeleted?: boolean;
    order?: 'asc' | 'desc';
  }): Promise<LocalWeighing[]> {
    let items: LocalWeighing[];
    if (options?.cattleId) {
      items = await db.weighings.where('cattleId').equals(options.cattleId).toArray();
    } else {
      items = await db.weighings.toArray();
    }

    items = items.filter((item) => !item.scopeRemoved);
    if (!options?.includeDeleted) {
      items = items.filter((w) => !w.deletedAt);
    }

    return items.sort((a, b) => compareWeighingsChronologically(a, b, options?.order ?? 'desc'));
  }

  async getByIdIncludingDeleted(id: string): Promise<LocalWeighing | undefined> {
    const direct = await db.weighings.get(id);
    if (direct) return direct;
    return await db.weighings.where('remoteId').equals(id).first();
  }

  async getByCattleId(cattleId: string): Promise<LocalWeighing[]> {
    return await this.getAllWithOptions({ cattleId, includeDeleted: false, order: 'desc' });
  }

  /**
   * Registra o actualiza de forma idempotente en IndexedDB un pesaje ya validado y persistido
   * en el backend .NET a partir de BoviScale IA, conservando intactos los pesajes anteriores
   * del bovino y evitando duplicados por `idPesaje` o `idSolicitud`.
   */
  async upsertConfirmedFromBoviScale(dto: EstimacionPesoBoviScaleDto): Promise<LocalWeighing> {
    if (!Number.isFinite(dto.pesoEstimadoKg) || dto.pesoEstimadoKg <= 0) {
      throw new Error('El peso confirmado desde BoviScale debe ser mayor a 0 kg.');
    }

    return await db.transaction('rw', [db.weighings], async () => {
      const now = new Date().toISOString();

      // Protección idempotente contra respuestas duplicadas por idPesaje o idSolicitud
      const existingById = await db.weighings.get(dto.idPesaje);
      const existingByRequest =
        !existingById && dto.idSolicitud
          ? await db.weighings
              .where('sourceAnalysisJobId')
              .equals(dto.idSolicitud)
              .filter((w) => !w.deletedAt && !w.scopeRemoved)
              .first()
          : undefined;

      const existing = existingById ?? existingByRequest;
      const targetId = existing?.id ?? dto.idPesaje;

      const record: LocalWeighing = {
        id: targetId,
        localNumericId: existing?.localNumericId ?? computeStableNegativeId(targetId),
        remoteId: dto.idPesaje,
        ranchId: dto.idRancho,
        cattleId: dto.idAnimal,
        pesoEstimadoKg: Number(dto.pesoEstimadoKg.toFixed(3)),
        fecha: dto.fechaPesaje || now,
        fuenteBascula: dto.fuenteBascula || 'BoviScale IA',
        responsable: dto.responsable || 'Operador de campo',
        observaciones: dto.observaciones ?? undefined,
        origenPesaje: 'boviscale_ia',
        sourceAnalysisJobId: dto.idSolicitud || existing?.sourceAnalysisJobId || null,
        sourceMediaId: dto.idArchivoMultimedia ?? existing?.sourceMediaId ?? null,
        createdAt: dto.creadoEn || existing?.createdAt || now,
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: dto.versionRegistro ?? existing?.serverVersion ?? 1,
        deletedAt: null
      };

      await db.weighings.put(record);
      return record;
    });
  }
}

export const WeighingRepository = new WeighingTransactionalRepository();
