import { cattleApi } from '../../lib/api';
import { db } from '../../lib/database/db';
import type { LocalCattle, LocalMovement, LocalOutboxQueue } from '../../lib/database/schema';
import { isValidGuid, toDateInputValue } from '../cattle.validation';
import { mapRemoteChangeToLocalEntity } from './sync-pull.mapper';

const finalRejections = new Set(['VALIDATION_ERROR', 'FORBIDDEN', 'NOT_FOUND']);
const projectedMovements = new Set(['alta', 'cambiointerno', 'traslado', 'venta', 'baja']);
const requestsPerSync = 4;

function isRejectedProjection(operation: LocalOutboxQueue): boolean {
  return operation.estado === 'failed' && operation.entidad === 'movements' &&
    operation.tipoOperacion === 'CREATE' && finalRejections.has(operation.categoriaError ?? '');
}

function mayHaveProjectedPosition(movement: LocalMovement | undefined): movement is LocalMovement {
  return !!movement && !movement.scopeRemoved && movement.esTransicionAplicada !== false &&
    projectedMovements.has(movement.tipo?.trim().toLowerCase().replace(/\s+/g, '') ?? '');
}

async function hasPendingPosition(cattleId: string): Promise<boolean> {
  const movements = await db.movements.where('cattleId').equals(cattleId).primaryKeys();
  const entities = [['cattle', cattleId], ...movements.map((id) => ['movements', id])];
  const pending = await db.outbox.where('[entidad+idEntidad]').anyOf(entities)
    .filter((op) => op.estado !== 'confirmed' && (op.entidad === 'cattle' ||
      (op.tipoOperacion === 'CREATE' && !isRejectedProjection(op)))).first();
  return pending !== undefined;
}

export async function repairRejectedMovementPositions(
  isCurrent: () => boolean,
  userId: string | null,
  authorizedRanches: ReadonlySet<string> | null
): Promise<number> {
  const rejected = await db.outbox.where('estado').equals('failed')
    .filter((op) => !op.proyeccionAnimalReconciliada && isRejectedProjection(op) &&
      (!op.idUsuario || op.idUsuario === userId)).toArray();
  rejected.sort((a, b) => (a.ultimaConsultaProyeccionAnimal ?? '').localeCompare(b.ultimaConsultaProyeccionAnimal ?? '') ||
    a.fechaCreacion.localeCompare(b.fechaCreacion));
  let repaired = 0;
  let requests = 0;

  for (const staleOperation of rejected) {
    if (!isCurrent() || requests >= requestsPerSync || (typeof navigator !== 'undefined' && !navigator.onLine)) break;
    const movement = await db.movements.get(staleOperation.idEntidad);
    if (!mayHaveProjectedPosition(movement)) continue;
    const cattle = await db.cattle.get(movement.cattleId);
    const ranchId = cattle?.ranchId;
    if (!cattle || !ranchId || cattle.deletedAt || cattle.scopeRemoved || cattle.syncStatus !== 'synced' ||
        (movement.ranchId && movement.ranchId !== ranchId) ||
        (staleOperation.idRancho && staleOperation.idRancho !== ranchId) ||
        (authorizedRanches && !authorizedRanches.has(ranchId))) continue;
    const remoteId = typeof cattle.remoteId === 'string' ? cattle.remoteId : cattle.id;
    if (!isValidGuid(remoteId) || await hasPendingPosition(cattle.id) || !isCurrent()) continue;

    requests++;
    // Keep transient reads eligible for the next sync without resending the rejected write.
    const remote = await cattleApi.getById(remoteId).catch(() => undefined);
    if (!isCurrent()) break;
    if (!remote || remote.idRancho !== ranchId || remote.eliminadoEn ||
        remote.idAnimal?.toLowerCase() !== remoteId.toLowerCase() || !Number.isSafeInteger(remote.versionRegistro) ||
        remote.versionRegistro < 1) {
      await db.outbox.update(staleOperation.idOperacion, { ultimaConsultaProyeccionAnimal: new Date().toISOString() });
      continue;
    }

    const updated = await db.transaction('rw', [db.cattle, db.movements, db.outbox, db.lots, db.pastures], async () => {
      const current = await db.cattle.get(cattle.id);
      const operation = await db.outbox.get(staleOperation.idOperacion);
      if (!isCurrent() || !current || !operation || operation.proyeccionAnimalReconciliada ||
          !isRejectedProjection(operation)) return false;
      await db.outbox.update(operation.idOperacion, { ultimaConsultaProyeccionAnimal: new Date().toISOString() });
      if (current.ranchId !== ranchId || (current.remoteId && current.remoteId !== remoteId) || current.deletedAt ||
          current.scopeRemoved || current.syncStatus !== 'synced' || current.updatedAt !== cattle.updatedAt ||
          current.loteId !== cattle.loteId || current.potreroId !== cattle.potreroId ||
          current.estado !== cattle.estado || current.fechaSalida !== cattle.fechaSalida ||
          Number(current.serverVersion ?? 0) > remote.versionRegistro || await hasPendingPosition(cattle.id)) return false;

      const server = await mapRemoteChangeToLocalEntity('cattle', {
        remoteId, operacion: 'UPSERT', versionServidor: remote.versionRegistro,
        eliminado: false, actualizadoEnServidor: new Date().toISOString(), datos: { ...remote }
      }, current) as LocalCattle;
      if (!isCurrent()) return false;
      const position = {
        loteId: server.loteId, potreroId: server.potreroId, estado: server.estado,
        fechaSalida: toDateInputValue(server.fechaSalida) || null
      };
      const newer = remote.versionRegistro > Number(current.serverVersion ?? 0);
      const changed = newer || current.loteId !== position.loteId || current.potreroId !== position.potreroId ||
        current.estado !== position.estado || (toDateInputValue(current.fechaSalida) || null) !== position.fechaSalida;
      if (newer) await db.cattle.put({ ...server, ...position });
      else if (changed) await db.cattle.update(current.id, position);
      await db.outbox.update(operation.idOperacion, { proyeccionAnimalReconciliada: true });
      return changed;
    });
    if (updated) repaired++;
  }
  return repaired;
}
