import { base64ToBytes, bytesToBase64, sha256Bytes } from './local-crypto.ts';

const FORMAT = 'ganabivi-historical-custody-v1';
const RSA_OAEP = { name: 'RSA-OAEP', hash: 'SHA-256' };
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const HEX_SHA256 = /^[a-f0-9]{64}$/;

type EncodedValue =
  | boolean | number | string | null
  | ['number', string] | ['undefined'] | ['date', string | null] | ['bigint', string]
  | ['object', [string, EncodedValue][]] | ['array', [number, EncodedValue][], number]
  | ['blob', string, string] | ['file', string, string, string, number]
  | ['buffer', string] | ['view', string, string];

type KeyPath = string | string[] | null;
export interface HistoricalStore {
  name: string;
  keyPath: KeyPath;
  autoIncrement: boolean;
  indexes: { name: string; keyPath: Exclude<KeyPath, null>; unique: boolean; multiEntry: boolean }[];
  count: number;
}
export interface HistoricalRow {
  store: string;
  key: EncodedValue;
  value: EncodedValue;
}
export interface HistoricalManifest {
  source: string;
  version: number;
  stores: HistoricalStore[];
  contentSha256: string;
  createdAt: string;
}
interface ArchiveHeader {
  format: typeof FORMAT;
  id: string;
  fingerprint: string;
  wrappedKey: string;
}
interface ArchiveBlock {
  kind: 'row' | 'manifest';
  iv: string;
  data: string;
}
interface HistoricalSnapshot {
  source: string;
  version: number;
  stores: HistoricalStore[];
  rows: { store: string; key: IDBValidKey; value: unknown }[];
}

const typedArrayConstructors: Record<string, new (buffer: ArrayBuffer) => ArrayBufferView> = {
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
  Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView
};

function b64Buffer(base64: string): ArrayBuffer {
  return Uint8Array.from(base64ToBytes(base64)).buffer;
}

async function hexDigest(bytes: Uint8Array): Promise<string> {
  const digest = await sha256Bytes(bytes);
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function historicalKeyFingerprint(key: ArrayBuffer): Promise<string> {
  return hexDigest(new Uint8Array(key));
}

async function readBlobBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

export async function historicalArchiveChecksum(file: Blob, signal?: AbortSignal): Promise<string> {
  // Verificar la copia guardada sin materializar todo el archivo en otro ArrayBuffer.
  let hash = await hexDigest(encoder.encode(FORMAT + ':archivo'));
  const blockSize = 1024 * 1024;
  for (let offset = 0; offset < file.size; offset += blockSize) {
    signal?.throwIfAborted();
    const bytes = new Uint8Array(await readBlobBytes(file.slice(offset, offset + blockSize)));
    hash = await hexDigest(encoder.encode(hash + await hexDigest(bytes)));
  }
  return hash;
}

async function encodeHistoricalValue(value: unknown, ancestors = new Set<object>()): Promise<EncodedValue> {
  if (value === undefined) return ['undefined'];
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return ['number', '-0'];
    return Number.isFinite(value) ? value : ['number', String(value)];
  }
  if (typeof value === 'bigint') return ['bigint', String(value)];
  if (typeof value !== 'object' || ancestors.has(value)) {
    throw new Error('El historial contiene un tipo de dato que no se puede preservar en este formato.');
  }

  if (value instanceof Date) return ['date', value.toJSON()];
  if (value instanceof ArrayBuffer) return ['buffer', bytesToBase64(new Uint8Array(value))];
  if (ArrayBuffer.isView(value) && Object.hasOwn(typedArrayConstructors, value.constructor.name)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return ['view', value.constructor.name, bytesToBase64(bytes)];
  }
  if (value instanceof Blob) {
    const bytes = bytesToBase64(new Uint8Array(await readBlobBytes(value)));
    return value instanceof File
      ? ['file', bytes, value.type, value.name, value.lastModified]
      : ['blob', bytes, value.type];
  }

  const branch = new Set(ancestors).add(value);
  if (Array.isArray(value)) {
    const entries: [number, EncodedValue][] = [];
    for (const key of Object.keys(value)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length) {
        throw new Error('El arreglo contiene propiedades que no se pueden preservar en este formato.');
      }
      entries.push([Number(key), await encodeHistoricalValue(value[Number(key)], branch)]);
    }
    return ['array', entries, value.length];
  }
  // IndexedDB devuelve los registros ordinarios como objetos estructurados. Los
  // tipos diferentes deben detener el sellado para conservar intacto el origen.
  if (Object.prototype.toString.call(value) !== '[object Object]') {
    throw new Error('El historial contiene un tipo de dato que no se puede preservar en este formato.');
  }
  const entries: [string, EncodedValue][] = [];
  for (const [key, field] of Object.entries(value)) {
    entries.push([key, await encodeHistoricalValue(field, branch)]);
  }
  return ['object', entries];
}

export function decodeHistoricalValue(encoded: EncodedValue): unknown {
  if (!Array.isArray(encoded)) return encoded;
  switch (encoded[0]) {
    case 'undefined': return undefined;
    case 'number': return Number(encoded[1]);
    case 'date': return new Date(encoded[1] ?? Number.NaN);
    case 'bigint': return BigInt(encoded[1]);
    case 'buffer': return b64Buffer(encoded[1]);
    case 'view': {
      const name = encoded[1];
      const Constructor = Object.hasOwn(typedArrayConstructors, name)
        ? typedArrayConstructors[name] : null;
      if (!Constructor) throw new Error('La representación binaria del historial no es compatible.');
      return new Constructor(b64Buffer(encoded[2]));
    }
    case 'blob': return new Blob([b64Buffer(encoded[1])], { type: encoded[2] });
    case 'file': return new File([b64Buffer(encoded[1])], encoded[3], { type: encoded[2], lastModified: encoded[4] });
    case 'object': return Object.fromEntries(encoded[1].map(([name, value]) => [name, decodeHistoricalValue(value)]));
    case 'array': {
      const array = new Array(encoded[2]);
      for (const [key, value] of encoded[1]) array[key] = decodeHistoricalValue(value);
      return array;
    }
    default: throw new Error('El historial contiene una representación desconocida.');
  }
}

// Los IV de 96 bits son únicos dentro de este DEK recién generado. La secuencia y
// la cabecera se autentican en todos los bloques. El manifiesto final detecta truncamientos.
function ivFor(sequence: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, BigInt(sequence));
  return iv;
}

function additionalData(header: ArchiveHeader, sequence: number, kind: ArchiveBlock['kind']) {
  return encoder.encode(JSON.stringify([
    header.format, header.id, header.fingerprint, header.wrappedKey, sequence, kind
  ]));
}

export async function packageHistoricalSnapshot(snapshot: HistoricalSnapshot, spki: ArrayBuffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const fingerprint = await historicalKeyFingerprint(spki);
  const publicKey = await crypto.subtle.importKey('spki', spki, RSA_OAEP, false, ['encrypt']);
  if ((publicKey.algorithm as RsaHashedKeyAlgorithm).modulusLength < 3072) {
    throw new Error('La llave pública de custodia debe ser RSA de 3072 bits o superior.');
  }
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  let key: CryptoKey;
  let wrappedKey: string;
  try {
    key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
    wrappedKey = bytesToBase64(new Uint8Array(await crypto.subtle.encrypt(RSA_OAEP, publicKey, rawKey)));
  } finally {
    rawKey.fill(0);
  }
  const header: ArchiveHeader = { format: FORMAT, id: crypto.randomUUID(), fingerprint, wrappedKey };
  const parts: string[] = [JSON.stringify(header) + '\n'];
  const structure = { source: snapshot.source, version: snapshot.version, stores: snapshot.stores };
  let hash = await hexDigest(encoder.encode(JSON.stringify(structure)));
  let sequence = 0;

  async function append(kind: ArchiveBlock['kind'], bytes: Uint8Array<ArrayBuffer>) {
    signal?.throwIfAborted();
    const iv = ivFor(sequence);
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: additionalData(header, sequence, kind) }, key, bytes
    );
    parts.push(JSON.stringify({ kind, iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(ciphertext)) }) + '\n');
    sequence++;
  }

  for (const { store, key: primaryKey, value } of snapshot.rows) {
    signal?.throwIfAborted();
    const row: HistoricalRow = { store, key: await encodeHistoricalValue(primaryKey), value: await encodeHistoricalValue(value) };
    const bytes = encoder.encode(JSON.stringify(row));
    hash = await hexDigest(encoder.encode(hash + await hexDigest(bytes)));
    await append('row', bytes);
  }
  const createdAt = new Date().toISOString();
  const manifest: HistoricalManifest = { ...structure, contentSha256: hash, createdAt };
  await append('manifest', encoder.encode(JSON.stringify(manifest)));
  return {
    id: fingerprint + ':' + hash, archiveId: header.id, fingerprint, createdAt,
    file: new Blob(parts, { type: 'application/vnd.ganabivi.historical-custody' })
  };
}

function invalidArchive(): Error {
  return new Error('El archivo de custodia está incompleto, dañado o tiene un formato incompatible.');
}

export async function openHistoricalArchive(
  lines: AsyncIterable<string> | Iterable<string>,
  privateKey: CryptoKey,
  authorizedFingerprint?: string
): Promise<{ header: ArchiveHeader; manifest: HistoricalManifest; rows: HistoricalRow[] }> {
  let header: ArchiveHeader | undefined;
  let manifest: HistoricalManifest | undefined;
  let key: CryptoKey | undefined;
  let sequence = 0;
  const rows: HistoricalRow[] = [];

  for await (const line of lines) {
    if (line.length === 0 || manifest) throw invalidArchive();
    if (!header) {
      const object = JSON.parse(line) as ArchiveHeader;
      if (object?.format !== FORMAT || typeof object.id !== 'string' || !HEX_SHA256.test(object.fingerprint) ||
          typeof object.wrappedKey !== 'string') throw invalidArchive();
      if (authorizedFingerprint && object.fingerprint !== authorizedFingerprint) {
        throw new Error('La llave privada no corresponde al custodio de este archivo.');
      }
      header = object;
      const rawKey = new Uint8Array(await crypto.subtle.decrypt(RSA_OAEP, privateKey, b64Buffer(header.wrappedKey)));
      try {
        key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
      } finally {
        rawKey.fill(0);
      }
      continue;
    }
    const block = JSON.parse(line) as ArchiveBlock;
    if (!key || (block?.kind !== 'row' && block?.kind !== 'manifest') ||
        block.iv !== bytesToBase64(ivFor(sequence)) || typeof block.data !== 'string') throw invalidArchive();
    const bytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivFor(sequence), additionalData: additionalData(header, sequence, block.kind) },
      key, b64Buffer(block.data)
    );
    if (block.kind === 'row') rows.push(JSON.parse(decoder.decode(bytes)) as HistoricalRow);
    else manifest = JSON.parse(decoder.decode(bytes)) as HistoricalManifest;
    sequence++;
  }
  if (!header || !manifest || !Array.isArray(manifest.stores) || !HEX_SHA256.test(manifest.contentSha256)) {
    throw invalidArchive();
  }
  const { source, version, stores } = manifest;
  let hash = await hexDigest(encoder.encode(JSON.stringify({ source, version, stores })));
  const counts = new Map(stores.map(({ name }) => [name, 0]));
  if (counts.size !== stores.length) throw invalidArchive();
  for (const row of rows) {
    if (!counts.has(row.store)) throw invalidArchive();
    counts.set(row.store, (counts.get(row.store) ?? 0) + 1);
    hash = await hexDigest(encoder.encode(hash + await hexDigest(encoder.encode(JSON.stringify(row)))));
  }
  if (hash !== manifest.contentSha256 || stores.some(({ name, count }) => counts.get(name) !== count)) {
    throw invalidArchive();
  }
  return { header, manifest, rows };
}
