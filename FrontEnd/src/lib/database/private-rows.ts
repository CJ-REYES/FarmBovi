import Dexie, { type DBCore, type DBCoreCursor, type DBCoreTable } from 'dexie';
import { bytesToBase64, decryptLocalBytes, encryptLocalBytes, type EncryptedLocalBytes } from '../security/local-crypto';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const FORMAT = '_ganabiviEncrypted';

// Columns used by repository lookups and synchronization. Describe the retained
// identifiers, states, relationships and timestamps in the offline security docs.
const queryFields = new Set([
  'remoteId', 'localNumericId', 'ranchId', 'cattleId', 'loteId', 'lotId', 'potreroId',
  'eventoSanitarioId', 'sourceAnalysisJobId', 'padreId', 'madreId', 'idBovino',
  'entidad', 'idEntidad', 'idOperacion', 'estado', 'estadoArchivo', 'estadoResolucion',
  'fechaCreacion', 'syncStatus'
]);

type Row = Record<string, unknown>;
interface RowContent {
  record: Row;
  attachmentType: string | null;
}

function rowProjection(table: DBCoreTable, row: Row): Row {
  const fields = new Set([String(table.schema.primaryKey.keyPath)]);
  for (const index of table.schema.indexes) {
    const paths = Array.isArray(index.keyPath) ? index.keyPath : [index.keyPath];
    for (const path of paths) {
      if (path && (queryFields.has(path) || (table.name === 'media' && path === 'tipo') ||
          (table.name === 'feedingRecords' && path === 'fecha'))) fields.add(path);
    }
  }
  return Object.fromEntries([...fields].filter((field) => row[field] !== undefined).map((field) => [field, row[field]]));
}

function associatedData(table: string, projection: Row): string {
  const keys = Object.keys(projection).sort();
  return `idb-row:${table}:${JSON.stringify(keys.map((key) => [key, projection[key]]))}`;
}

function attachmentPurpose(purpose: string, iv: ArrayBuffer): string {
  return `${purpose}:attachment:${bytesToBase64(new Uint8Array(iv))}`;
}

export function readLocalBlobBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

async function seal(table: DBCoreTable, row: Row, userId: string, key: CryptoKey): Promise<Row> {
  const { blobData, ...fields } = row;
  const blob = blobData instanceof Blob ? blobData : null;
  // Reject unsupported binary formats rather than silently serializing them as JSON.
  if (blobData != null && !blob) throw new Error('El archivo local no se pudo cifrar.');
  const projection = rowProjection(table, row);
  const purpose = associatedData(table.name, projection);
  const content: RowContent = { record: fields, attachmentType: blob?.type ?? null };
  const encryptedRow = await encryptLocalBytes(key, encoder.encode(JSON.stringify(content)).buffer, userId, purpose);
  const attachment = blob
    ? await encryptLocalBytes(key, await readLocalBlobBytes(blob), userId, attachmentPurpose(purpose, encryptedRow.iv))
    : null;
  return { ...projection, [FORMAT]: { version: 1, encryptedRow, attachment } };
}

async function unseal(
  table: string, raw: Row | undefined, userId: string, key: CryptoKey, allowLegacy: boolean
): Promise<Row | undefined> {
  if (raw === undefined) return undefined;
  const { [FORMAT]: encrypted, ...projection } = raw;
  if (encrypted === undefined && allowLegacy) return raw;
  const envelope = encrypted as {
    version: number; encryptedRow: EncryptedLocalBytes; attachment: EncryptedLocalBytes | null;
  } | undefined;
  if (envelope?.version !== 1) throw new Error('El registro local carece de un formato de cifrado válido.');
  const purpose = associatedData(table, projection);
  const plaintext = await decryptLocalBytes(key, envelope.encryptedRow, userId, purpose);
  const content = JSON.parse(decoder.decode(plaintext)) as RowContent;
  if ((content.attachmentType !== null) !== Boolean(envelope.attachment)) {
    throw new Error('El archivo local cifrado está incompleto.');
  }
  if (envelope.attachment) {
    const bytes = await decryptLocalBytes(key, envelope.attachment, userId, attachmentPurpose(purpose, envelope.encryptedRow.iv));
    content.record.blobData = new Blob([bytes], { type: content.attachmentType ?? '' });
  }
  return content.record;
}

function protectCursor(
  tableName: string,
  cursor: DBCoreCursor,
  decode: (row: Row | undefined) => Promise<Row | undefined>
): DBCoreCursor {
  let value: Row | undefined;
  const protectedCursor: DBCoreCursor = {
    get trans() { return cursor.trans; },
    get key() { return cursor.key; },
    get primaryKey() { return cursor.primaryKey; },
    get value() { return value; },
    get done() { return cursor.done; },
    continue: (key) => cursor.continue(key),
    continuePrimaryKey: (key, primaryKey) => cursor.continuePrimaryKey(key, primaryKey),
    advance: (count) => cursor.advance(count),
    stop: (result) => cursor.stop(result),
    fail: (error) => cursor.fail(error),
    start: (onNext) => cursor.start(() => {
      const store = (cursor.trans as IDBTransaction).objectStore(tableName);
      let decrypted = false;
      let failed = false;

      // Las siguientes iteraciones pueden llegar fuera del contexto de Dexie.
      // WebKit exige avanzar el cursor desde un evento de la transacción nativa.
      Dexie.Promise.resolve(decode(cursor.value)).timeout(60_000).then((row) => {
        value = row;
        decrypted = true;
      }, (error: Error) => {
        failed = true;
        cursor.fail(error);
      });

      const resumeWhenDecrypted = () => {
        if (failed) return;
        try {
          if (decrypted) {
            onNext();
            return;
          }

          const pending = store.getKey(Dexie.minKey);
          pending.onsuccess = resumeWhenDecrypted;
          pending.onerror = () => cursor.fail(pending.error ?? new Error('Falló la lectura local.'));
        } catch (error) {
          cursor.fail(error as Error);
        }
      };
      resumeWhenDecrypted();
    }),
    next: () => {
      let skip = true;
      return protectedCursor.start(() => {
        if (skip) {
          skip = false;
          cursor.continue();
        } else cursor.stop();
      }).then(() => protectedCursor);
    }
  };
  return protectedCursor;
}

export function installPrivateRows(db: Dexie, userId: string, requireKey: () => CryptoKey, allowLegacy: () => boolean): void {
  db.use({
    stack: 'dbcore',
    // Beneath Dexie's hooks, compound indices and observability, so all callers
    // (including modify, bulk operations and live queries) see the same row shape.
    level: -0.5,
    name: 'GanaBiviPrivateRows',
    create(core: DBCore) {
      return {
        ...core,
        table(name: string) {
          const table = core.table(name);
          if (name === 'localMigrations') return table;
          const decode = (row: Row | undefined) => unseal(name, row, userId, requireKey(), allowLegacy()).then((value) => {
            requireKey();
            return value;
          });
          return {
            ...table,
            mutate(request) {
              const key = requireKey();
              if (request.type !== 'add' && request.type !== 'put') return table.mutate(request);
              const encode = (row: Row) => seal(table, row, userId, key);
              return Dexie.waitFor(Promise.all(request.values.map(encode))).then((values) => {
                requireKey();
                return table.mutate({ ...request, values });
              });
            },
            get(request) {
              return table.get(request).then((row) => Dexie.waitFor(decode(row)));
            },
            getMany(request) {
              return table.getMany(request).then((rows) => Dexie.waitFor(Promise.all(rows.map(decode))));
            },
            query(request) {
              if (!request.values) return table.query(request);
              return table.query(request).then(({ result }) =>
                Dexie.waitFor(Promise.all(result.map(decode))).then((rows) => ({ result: rows }))
              );
            },
            openCursor(request) {
              return table.openCursor(request).then((cursor) =>
                cursor && request.values ? protectCursor(name, cursor, decode) : cursor
              );
            }
          };
        }
      };
    }
  });
}
