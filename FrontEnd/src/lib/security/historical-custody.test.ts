import { Blob as NodeBlob } from 'node:buffer';
import Dexie from 'dexie';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeHistoricalValue, openHistoricalArchive } from './historical-custody-format';
import { historicalCustodyDb, sealHistoricalDatabase } from '../database/historical-custody';

const secretText = 'registro privado sintético AUD-8672';
const originalBytes = new Uint8Array([31, 0, 79, 113, 255]);
const sourceName = 'historical-custody-test';
let custodyKey: CryptoKeyPair;
let unrelatedKey: CryptoKeyPair;
let publicKey: ArrayBuffer;
let source: Dexie;

function readFile(file: Blob) {
  if (typeof file.text === 'function') return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

async function decodeArchive(file: Blob, privateKey = custodyKey.privateKey) {
  const content = await readFile(file);
  return openHistoricalArchive(content.trimEnd().split('\n'), privateKey);
}

describe('custodia independiente de un historial IndexedDB ambiguo', () => {
  beforeAll(async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const algorithm: RsaHashedKeyGenParams = {
      name: 'RSA-OAEP', hash: 'SHA-256', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1])
    };
    // Vitest usa JSDOM. Web Crypto real de Node ejecuta las primitivas utilizadas por el navegador.
    const subtle = globalThis.crypto.subtle;
    custodyKey = await subtle.generateKey(algorithm, true, ['encrypt', 'decrypt']);
    unrelatedKey = await subtle.generateKey(algorithm, true, ['encrypt', 'decrypt']);
    publicKey = await subtle.exportKey('spki', custodyKey.publicKey);
  });

  afterAll(() => vi.unstubAllGlobals());

  beforeEach(async () => {
    await Dexie.delete(sourceName);
    await historicalCustodyDb.archives.clear();
    source = new Dexie(sourceName);
    source.version(1).stores({
      cattle: 'id,&arete', outbox: 'id,idOperacion', media: 'id', checkpoints: 'entidad,ranchId',
      conflicts: 'idConflicto', receipts: 'idOperacion', empty: 'id'
    });
    await source.open();
    await source.table('cattle').add({ id: 'bovino-uuid', arete: secretText, version: 3 });
    await source.table('outbox').add({
      id: 'op-uuid', idOperacion: 'op-uuid', entidad: 'cattle', idEntidad: 'bovino-uuid',
      payload: { nota: secretText, ausente: undefined }, estado: 'pending'
    });
    await source.table('media').add({ id: 'foto-uuid', cattleId: 'bovino-uuid', blobData: new Blob([originalBytes], { type: 'image/jpeg' }) });
    await source.table('checkpoints').add({ entidad: 'cattle', ranchId: 'origen-uuid', cursorOpaco: 'cursor-opaco' });
    await source.table('conflicts').add({ idConflicto: 'conflicto-uuid', idOperacion: 'op-uuid' });
    await source.table('receipts').add({ idOperacion: 'op-uuid-anterior', resultado: 'confirmado' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    source.close();
    await Dexie.delete(sourceName);
  });

  it('protege una copia completa y recupera claves primarias, versiones, pendientes, cursores y foto sin una cuenta', async () => {
    expect(await source.table('cattle').get('bovino-uuid')).toMatchObject({ arete: secretText });
    const sealed = await sealHistoricalDatabase(publicKey, { sourceName });
    expect(sealed).not.toBeNull();
    const persisted = await historicalCustodyDb.archives.get(sealed!.id);
    const file = persisted!.file;
    const text = await readFile(file);
    expect(text).not.toContain(secretText);
    expect(text).not.toContain('op-uuid');
    expect(text).not.toContain('image/jpeg');
    const restored = await decodeArchive(file);
    expect(restored.manifest.stores.find((store) => store.name === 'empty')?.count).toBe(0);
    expect(restored.manifest.stores.find((store) => store.name === 'cattle')?.indexes)
      .toEqual([{ name: 'arete', keyPath: 'arete', unique: true, multiEntry: false }]);
    const records = Object.fromEntries(restored.rows.map((row) => [row.store, decodeHistoricalValue(row.value)]));
    expect(records.cattle).toEqual({ id: 'bovino-uuid', arete: secretText, version: 3 });
    expect(records.outbox).toMatchObject({ idOperacion: 'op-uuid', idEntidad: 'bovino-uuid', payload: { nota: secretText, ausente: undefined } });
    expect(records.checkpoints).toMatchObject({ ranchId: 'origen-uuid', cursorOpaco: 'cursor-opaco' });
    expect(records.conflicts).toMatchObject({ idOperacion: 'op-uuid' });
    expect(records.receipts).toMatchObject({ idOperacion: 'op-uuid-anterior' });
    const media = records.media as { blobData: Blob; cattleId: string };
    expect(media.cattleId).toBe('bovino-uuid');
    expect(media.blobData.type).toBe('image/jpeg');
    expect(new Uint8Array(await media.blobData.arrayBuffer())).toEqual(originalBytes);
    expect(await source.table('outbox').count()).toBe(1);
  });

  it('rechaza la llave equivocada, el truncamiento y un bloque manipulado', async () => {
    const { file } = (await sealHistoricalDatabase(publicKey, { sourceName }))!;
    await expect(decodeArchive(file, unrelatedKey.privateKey)).rejects.toThrow();
    const content = await readFile(file);
    const truncated = content.trimEnd().split('\n');
    truncated.pop();
    await expect(openHistoricalArchive(truncated, custodyKey.privateKey)).rejects.toThrow();
    const tampered = content.trimEnd().split('\n');
    const row = JSON.parse(tampered[1]);
    row.data = (row.data[0] === 'A' ? 'B' : 'A') + row.data.slice(1);
    tampered[1] = JSON.stringify(row);
    await expect(openHistoricalArchive(tampered, custodyKey.privateKey)).rejects.toThrow();
  });

  it('conserva el origen cuando falla la cuota o se cancela, y converge al reintentar desde dos ventanas', async () => {
    vi.spyOn(historicalCustodyDb.archives, 'add')
      .mockRejectedValueOnce(new DOMException('cuota sintética', 'QuotaExceededError'));
    await expect(sealHistoricalDatabase(publicKey, { sourceName })).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(await historicalCustodyDb.archives.count()).toBe(0);
    expect(await source.table('cattle').count()).toBe(1);
    const stop = new AbortController();
    stop.abort();
    await expect(sealHistoricalDatabase(publicKey, { sourceName, signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' });
    const [one, two] = await Promise.all([
      sealHistoricalDatabase(publicKey, { sourceName }), sealHistoricalDatabase(publicKey, { sourceName })
    ]);
    expect(one!.id).toBe(two!.id);
    expect(await historicalCustodyDb.archives.count()).toBe(1);
    expect(await source.table('media').count()).toBe(1);
  });

  it('puede volver a sellar una copia dañada mientras siga disponible el origen', async () => {
    const first = (await sealHistoricalDatabase(publicKey, { sourceName }))!;
    await historicalCustodyDb.archives.update(first.id, { file: new Blob(['custodia truncada']) });
    const fresh = (await sealHistoricalDatabase(publicKey, { sourceName }))!;
    expect(fresh.id).toBe(first.id);
    expect(fresh.archiveId).not.toBe(first.archiveId);
    const restored = await decodeArchive(fresh.file);
    expect(restored.rows).toHaveLength(6);
    expect(await source.table('outbox').count()).toBe(1);
  });

  it('revierte la escritura del archivo si se cancela antes de confirmar la transacción', async () => {
    const controller = new AbortController();
    const add = historicalCustodyDb.archives.add.bind(historicalCustodyDb.archives);
    vi.spyOn(historicalCustodyDb.archives, 'add').mockImplementationOnce((record) =>
      add(record).then((id) => {
        controller.abort();
        return id;
      })
    );
    await expect(sealHistoricalDatabase(publicKey, { sourceName, signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(await historicalCustodyDb.archives.count()).toBe(0);
    expect(await source.table('outbox').count()).toBe(1);
  });
});
