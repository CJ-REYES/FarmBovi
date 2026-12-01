import type { SyncEntityName } from '../../lib/database/schema';
import { OutboxRepository } from '../../lib/database/repositories/outbox.repository';
import { isValidGuid } from '../cattle.validation';

/** A local CREATE may still need a receipt, correction, or conflict resolution. */
export async function hasUnconfirmedCreate(entity: SyncEntityName, id: string): Promise<boolean> {
  const operations = await OutboxRepository.getByEntity(entity, id);
  return operations.some((operation) => operation.tipoOperacion === 'CREATE' && operation.estado !== 'confirmed');
}

const RELATED_FIELDS = [
  ['ranches', 'idRancho'],
  ['cattle', 'idAnimal', 'idPadre', 'idMadre', 'idSemental'],
  ['lots', 'idLote', 'idLoteOrigen', 'idLoteDestino'],
  ['pastures', 'idPotrero', 'idPotreroOrigen', 'idPotreroDestino'],
  ['healthRecords', 'idEventoSanitario'],
  ['treatments', 'idTratamiento']
] as const satisfies readonly [SyncEntityName, ...string[]][];

export async function hasUnconfirmedPushDependency(
  entity: SyncEntityName,
  id: string,
  ranchId: string | null,
  fields: Record<string, unknown>
): Promise<boolean> {
  for (const [parent, ...keys] of RELATED_FIELDS) {
    const candidates = parent === 'ranches' ? [ranchId] : keys.map((key) => fields[key]);
    const ids = new Set(candidates.filter((candidate): candidate is string =>
      typeof candidate === 'string' && isValidGuid(candidate) && (parent !== entity || candidate !== id)
    ));
    for (const parentId of ids) {
      if (await hasUnconfirmedCreate(parent, parentId)) return true;
    }
  }
  return false;
}
