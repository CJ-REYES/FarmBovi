import Dexie from 'dexie';
import { DEFAULT_LOCAL_DB_NAME, type FarmBoviLocalDB } from './db';
import type { LocalOutboxQueue, LocalSyncConflict } from './schema';

const SHARED_DB_MIGRATION = 'shared-outbox-v1';
const ENTITY_TABLES = new Set([
  'ranches', 'cattle', 'lots', 'weighings', 'healthRecords', 'treatments',
  'feedingRecords', 'reproductionRecords', 'movements', 'genealogy', 'alerts',
  'media', 'weighingAnalysisJobs'
]);

interface OwnedHistory {
  operations: LocalOutboxQueue[];
  entity?: unknown;
  conflicts: LocalSyncConflict[];
}

async function readOwnedHistory(userId: string): Promise<OwnedHistory[]> {
  if (!await Dexie.exists(DEFAULT_LOCAL_DB_NAME)) return [];

  // Sin registrar versiones, Dexie abre el esquema real sin ejecutar las migraciones del candidato.
  const source = new Dexie(DEFAULT_LOCAL_DB_NAME);
  try {
    await source.open();
    const tables = new Set(source.tables.map((table) => table.name));
    if (!tables.has('outbox')) return [];

    return await source.transaction('r', source.tables, async () => {
      const operations = await source.table<LocalOutboxQueue>('outbox').toArray();
      const groups = new Map<string, LocalOutboxQueue[]>();
      for (const operation of operations) {
        if (!ENTITY_TABLES.has(operation.entidad) || !operation.idEntidad) continue;
        const key = `${operation.entidad}:${operation.idEntidad}`;
        const matches = groups.get(key) ?? [];
        matches.push(operation);
        groups.set(key, matches);
      }

      const conflicts = tables.has('syncConflicts')
        ? await source.table<LocalSyncConflict>('syncConflicts').toArray()
        : [];
      const owned: OwnedHistory[] = [];
      for (const history of groups.values()) {
        if (history.some((op) => op.idUsuario !== userId || !op.idOperacion || op.id !== op.idOperacion)) {
          continue;
        }
        const ids = new Set(history.map((op) => op.idOperacion));
        const relatedConflicts = conflicts.filter((conflict) => ids.has(conflict.idOperacion));
        if (relatedConflicts.some((conflict) => conflict.operacionLocal?.idUsuario !== userId)) continue;

        const [{ entidad, idEntidad }] = history;
        const pending = history.some((op) => op.estado !== 'confirmed');
        const entity = pending && tables.has(entidad) ? await source.table(entidad).get(idEntidad) : undefined;
        // Una creación sin su entidad local no tiene los datos suficientes para recuperarla.
        if (!entity && history.some((op) => op.tipoOperacion === 'CREATE' && op.estado !== 'confirmed')) continue;
        owned.push({ operations: history, entity, conflicts: relatedConflicts });
      }
      return owned;
    });
  } finally {
    source.close();
  }
}

export const MigrationService = {
  async importOwnedHistory(target: FarmBoviLocalDB, userId: string): Promise<void> {
    if (await target.localMigrations.get(SHARED_DB_MIGRATION)) return;

    const owned = await readOwnedHistory(userId);
    await target.transaction('rw', target.tables, async () => {
      if (await target.localMigrations.get(SHARED_DB_MIGRATION)) return;
      for (const { operations, entity, conflicts } of owned) {
        const [{ entidad, idEntidad }] = operations;
        const table = target.table(entidad);
        // La base personal puede contener datos más recientes. El historial original queda archivado.
        if ((entity && await table.get(idEntidad)) ||
            (await target.outbox.bulkGet(operations.map((op) => op.idOperacion))).some(Boolean) ||
            (await target.syncConflicts.bulkGet(conflicts.map((conflict) => conflict.idConflicto))).some(Boolean)) {
          continue;
        }
        if (entity) await table.add(entity);
        await target.outbox.bulkAdd(operations);
        await target.syncConflicts.bulkAdd(conflicts);
      }
      await target.localMigrations.add({ id: SHARED_DB_MIGRATION });
    });
  }
};
