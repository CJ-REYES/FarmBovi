import Dexie, { type Table } from 'dexie';
import {
  historicalArchiveChecksum, packageHistoricalSnapshot, type HistoricalStore
} from '../security/historical-custody-format';

const LEGACY_DATABASE = 'FarmBoviLocalDB';

export interface CustodyArchive {
  id: string;
  archiveId: string;
  fingerprint: string;
  createdAt: string;
  file: Blob;
  checksum: string;
}

class HistoricalCustodyDb extends Dexie {
  archives!: Table<CustodyArchive, string>;

  constructor() {
    super('GanaBiviHistoricalCustody');
    this.version(1).stores({ archives: 'id,createdAt' });
  }
}

export const historicalCustodyDb = new HistoricalCustodyDb();

export async function verifyStoredHistoricalArchive(archive: CustodyArchive, signal?: AbortSignal): Promise<boolean> {
  return archive.checksum === await historicalArchiveChecksum(archive.file, signal);
}

function openHistoricalDatabase(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    let absent = false;
    request.onupgradeneeded = () => {
      absent = true;
      request.transaction?.abort();
    };
    request.onerror = () => absent ? resolve(null) : reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function readSnapshot(source: IDBDatabase, signal?: AbortSignal) {
  const sourceName = source.name;
  const version = source.version;
  const names = Array.from(source.objectStoreNames);
  const stores: HistoricalStore[] = [];
  const rowsByStore: { store: string; key: IDBValidKey; value: unknown }[][] = [];
  if (!names.length) return Promise.resolve({ source: sourceName, version, stores, rows: rowsByStore.flat() });
  signal?.throwIfAborted();

  return new Promise<{ source: string; version: number; stores: HistoricalStore[]; rows: typeof rowsByStore[number] }>((resolve, reject) => {
    const transaction = source.transaction(names, 'readonly');
    const abort = () => transaction.abort();
    signal?.addEventListener('abort', abort, { once: true });
    transaction.onabort = () => {
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason ?? transaction.error ?? new DOMException('La copia se interrumpió.', 'AbortError'));
    };
    transaction.oncomplete = () => {
      signal?.removeEventListener('abort', abort);
      resolve({ source: sourceName, version, stores, rows: rowsByStore.flat() });
    };
    for (const name of names) {
      const store = transaction.objectStore(name);
      const indexes = Array.from(store.indexNames, (indexName) => {
        const index = store.index(indexName);
        return { name: indexName, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
      });
      const description: HistoricalStore = { name, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes, count: 0 };
      const rows: typeof rowsByStore[number] = [];
      stores.push(description);
      rowsByStore.push(rows);
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        description.count++;
        rows.push({ store: name, key: cursor.primaryKey, value: cursor.value });
        cursor.continue();
      };
    }
  });
}

/** Explicit custody action. No account store, ordinary migration or sync is involved. */
export async function sealHistoricalDatabase(spki: ArrayBuffer, options: { sourceName?: string; signal?: AbortSignal } = {}) {
  const { sourceName = LEGACY_DATABASE, signal } = options;
  signal?.throwIfAborted();
  const source = await openHistoricalDatabase(sourceName);
  if (!source) return null;
  const snapshot = await readSnapshot(source, signal).finally(() => source.close());
  if (snapshot.rows.length === 0) return null;
  const sealed = await packageHistoricalSnapshot(snapshot, spki, signal);
  const previous = await historicalCustodyDb.archives.get(sealed.id);
  if (previous && await verifyStoredHistoricalArchive(previous, signal)) return previous;
  const record = { ...sealed, checksum: await historicalArchiveChecksum(sealed.file, signal) };

  // One atomic insert per source snapshot and public key, even across windows.
  // Quota failure or interruption leaves the original database untouched.
  return historicalCustodyDb.transaction('rw', historicalCustodyDb.archives, async () => {
    const existing = await historicalCustodyDb.archives.get(record.id);
    signal?.throwIfAborted();
    if (existing && existing.archiveId !== previous?.archiveId) return existing;
    if (existing) await historicalCustodyDb.archives.put(record);
    else await historicalCustodyDb.archives.add(record);
    signal?.throwIfAborted();
    return record;
  });
}
