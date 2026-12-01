import Dexie from 'dexie';
import { bytesToBase64Url, sha256Bytes, utf8ToBytes } from '../security/local-crypto';
import { DatabaseManager, DEFAULT_LOCAL_DB_NAME, LocalDatabaseLockedError, type FarmBoviLocalDB } from './db';
import { readLocalBlobBytes } from './private-rows';
import type { LocalOutboxQueue, LocalSyncConflict } from './schema';

const SHARED_DB_MIGRATION = 'shared-outbox-v1';
const ENTITY_TABLES = new Set([
  'ranches', 'cattle', 'lots', 'pastures', 'weighings', 'healthRecords', 'treatments',
  'feedingRecords', 'reproductionRecords', 'movements', 'genealogy', 'alerts',
  'media', 'weighingAnalysisJobs'
]);

interface OwnedHistory {
  operations: LocalOutboxQueue[];
  entity?: Record<string, unknown>;
  conflicts: LocalSyncConflict[];
}

export interface ArchivedAccountHistory extends OwnedHistory {
  id: string;
  blobData?: Blob;
}

async function openSharedHistory(): Promise<Dexie | null> {
  if (!await Dexie.exists(DEFAULT_LOCAL_DB_NAME)) return null;
  // Open the actual legacy schema without upgrading the shared backup.
  return await new Dexie(DEFAULT_LOCAL_DB_NAME).open();
}

function assertAccountTarget(target: FarmBoviLocalDB, userId: string): void {
  if (target.name !== DatabaseManager.getDatabaseNameForUser(userId)) {
    throw new LocalDatabaseLockedError('El historial debe abrirse en la base de datos de su cuenta.');
  }
}

async function readOwnedHistory(source: Dexie, userId: string, archive = false): Promise<OwnedHistory[]> {
  const tables = new Set(source.tables.map((table) => table.name));
  if (!tables.has('outbox')) return [];
  const operations = await source.table<LocalOutboxQueue>('outbox').toArray();
  const groups = new Map<string, LocalOutboxQueue[]>();
  for (const operation of operations) {
    if (!ENTITY_TABLES.has(operation.entidad) || !operation.idEntidad) continue;
    const key = `${operation.entidad}:${operation.idEntidad}`;
    const group = groups.get(key) ?? [];
    group.push(operation);
    groups.set(key, group);
  }

  const conflicts = tables.has('syncConflicts') ? await source.table<LocalSyncConflict>('syncConflicts').toArray() : [];
  const owned: OwnedHistory[] = [];
  for (const history of groups.values()) {
    if (history.some((op) => op.idUsuario !== userId || !op.idOperacion || op.id !== op.idOperacion)) continue;
    const [{ entidad, idEntidad }] = history;
    const ids = new Set(history.map((op) => op.idOperacion));
    const relatedConflicts = conflicts.filter((conflict) =>
      ids.has(conflict.idOperacion) || (conflict.entidad === entidad && conflict.idEntidad === idEntidad)
    );
    if (relatedConflicts.some((conflict) =>
      conflict.entidad !== entidad || conflict.idEntidad !== idEntidad || !ids.has(conflict.idOperacion) ||
      conflict.operacionLocal?.idUsuario !== userId || conflict.operacionLocal.idOperacion !== conflict.idOperacion ||
      conflict.operacionLocal.entidad !== entidad || conflict.operacionLocal.idEntidad !== idEntidad
    )) continue;
    const pending = history.some((op) => op.estado !== 'confirmed');
    const entity = (pending || archive) && tables.has(entidad)
      ? await source.table<Record<string, unknown>>(entidad).get(idEntidad) : undefined;
    if (!entity && history.some((op) => op.tipoOperacion === 'CREATE' && op.estado !== 'confirmed')) continue;
    owned.push({ operations: history, entity, conflicts: relatedConflicts });
  }
  return owned;
}

async function archiveRecord(history: OwnedHistory): Promise<ArchivedAccountHistory | null> {
  const { blobData, ...entity } = history.entity ?? {};
  const file = blobData instanceof Blob ? blobData : undefined;
  if (blobData != null && !file) return null;
  const fileHash = file ? bytesToBase64Url(await sha256Bytes(new Uint8Array(await readLocalBlobBytes(file)))) : null;
  const content = { ...history, entity: history.entity ? entity : undefined };
  const fingerprint = JSON.stringify([content, file?.type, fileHash]);
  const id = bytesToBase64Url(await sha256Bytes(utf8ToBytes(fingerprint)));
  return { ...content, id, blobData: file };
}

export const MigrationService = {
  async importOwnedHistory(target: FarmBoviLocalDB, userId: string): Promise<void> {
    assertAccountTarget(target, userId);
    if (await target.localMigrations.get(SHARED_DB_MIGRATION)) return;
    const source = await openSharedHistory();
    let owned: OwnedHistory[] = [];
    try {
      if (source) owned = await source.transaction('r', source.tables, () => readOwnedHistory(source, userId));
    } finally {
      source?.close();
    }
    await target.transaction('rw', target.tables, async () => {
      if (await target.localMigrations.get(SHARED_DB_MIGRATION)) return;
      for (const { operations, entity, conflicts } of owned) {
        const [{ entidad, idEntidad }] = operations;
        const table = target.table(entidad);
        // Preserve newer personal data when an older copy collides.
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
  },

  async protectOwnedArchive(target: FarmBoviLocalDB, userId: string): Promise<void> {
    assertAccountTarget(target, userId);
    if (!target.hasDataKey()) return;
    const source = await openSharedHistory();
    if (!source) return;
    try {
      const owned = await source.transaction('r', source.tables, () => readOwnedHistory(source, userId, true));
      const archived = new Set<string>();
      for (const history of owned) {
        if (!target.hasDataKey()) return;
        const record = await archiveRecord(history);
        if (!record) continue;
        // IndexedDB cannot transact across databases. Keep the source until the sealed copy commits.
        await target.historicalArchive.put(record);
        archived.add(record.id);
      }
      if (!archived.size) return;

      await source.transaction('rw', source.tables, async () => {
        const current = await readOwnedHistory(source, userId, true);
        for (const history of current) {
          const record = await Dexie.waitFor(archiveRecord(history));
          if (!target.hasDataKey() || !record || !archived.has(record.id)) continue;
          const [{ entidad, idEntidad }] = history.operations;
          if (history.entity) await source.table(entidad).delete(idEntidad);
          await source.table('outbox').bulkDelete(history.operations.map((operation) => operation.id));
          if (history.conflicts.length) {
            await source.table('syncConflicts').bulkDelete(history.conflicts.map((conflict) => conflict.idConflicto));
          }
        }
      });
    } finally {
      source.close();
    }
  }
};
