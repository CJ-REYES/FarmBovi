import Dexie from 'dexie';
import { afterEach, describe, expect, it } from 'vitest';
import { generateAccountDataKey } from '../security/local-crypto';
import { FarmBoviLocalDB } from './db';

const userId = 'account-private-rows';
const name = 'ganabivi-private-rows-test';
const date = '2026-11-30T10:00:00.000Z';
const ranch = {
  id: 'ranch', nombre: 'Datos ganaderos privados', ubicacionGeneral: 'Ubicación privada', estado: 'Activo',
  createdAt: date, updatedAt: date, syncStatus: 'pending' as const
};
const operation = {
  id: 'operation', idOperacion: 'operation', entidad: 'ranches' as const, idEntidad: ranch.id,
  tipoOperacion: 'CREATE' as const, versionBase: null, payload: { nombre: ranch.nombre },
  estado: 'pending' as const, fechaCreacion: date, intentos: 0, ultimoError: null, proximoIntento: null
};

describe('Filas privadas de IndexedDB', () => {
  afterEach(async () => {
    await Dexie.delete(name);
  });

  it('migra filas existentes y mantiene transacciones, consultas y modificaciones tras reabrir', async () => {
    const legacy = new FarmBoviLocalDB(name);
    await legacy.ranches.put(ranch);
    await legacy.outbox.put(operation);
    legacy.close();

    const key = await generateAccountDataKey();
    const first = new FarmBoviLocalDB(name, { userId, key });
    await first.protectExistingRows();
    await first.transaction('rw', [first.ranches, first.outbox], async () => {
      await first.ranches.update(ranch.id, { nombre: 'Nombre editado' });
      await first.outbox.where('estado').equals('pending').modify((op) => { op.estado = 'processing'; });
    });
    first.close();

    const second = new FarmBoviLocalDB(name, { userId, key });
    await second.protectExistingRows();
    expect(await second.ranches.get(ranch.id)).toMatchObject({ nombre: 'Nombre editado' });
    expect(await second.outbox.where('[entidad+idEntidad]').equals(['ranches', ranch.id]).first())
      .toMatchObject({ ...operation, estado: 'processing' });
    expect(await second.outbox.filter((item) => item.payload != null).count()).toBe(1);

    const raw = new Dexie(name);
    await raw.open();
    const stored = await raw.table('outbox').get(operation.id);
    expect(stored).toMatchObject({ idOperacion: operation.id, estado: 'processing', _ganabiviEncrypted: { version: 1 } });
    expect(stored).not.toHaveProperty('payload');
    expect(await raw.table('ranches').get(ranch.id)).not.toHaveProperty('nombre');
    await raw.table('outbox').put({ ...stored, estado: 'confirmed' });
    await expect(second.outbox.get(operation.id)).rejects.toThrow();
    raw.close();
    second.close();
  });

  it('descifra el filtro del cursor con orden inverso y respeta sus límites', async () => {
    const key = await generateAccountDataKey();
    const database = new FarmBoviLocalDB(name, { userId, key });
    await database.protectExistingRows();
    await database.ranches.bulkPut([
      { ...ranch, id: 'ranch-a', nombre: 'Conservar A' },
      { ...ranch, id: 'ranch-b', nombre: 'Ignorar B' },
      { ...ranch, id: 'ranch-c', nombre: 'Conservar C' }
    ]);

    const matching = await database.ranches.orderBy(':id').reverse()
      .filter(({ nombre }) => nombre.startsWith('Conservar'))
      .limit(2).toArray();
    expect(matching.map(({ nombre }) => nombre)).toEqual(['Conservar C', 'Conservar A']);
    database.close();
  });

  it('protege el archivo y lo devuelve como Blob con su tipo original', async () => {
    const key = await generateAccountDataKey();
    const database = new FarmBoviLocalDB(name, { userId, key });
    await database.protectExistingRows();
    const blob = new Blob(['foto privada'], { type: 'image/png' });
    await database.media.add({
      id: 'photo', cattleId: 'cattle', entidadRelacionada: 'cattle', tipo: 'FotoPerfil',
      nombreArchivo: 'privada.png', mimeType: blob.type, tamanoBytes: blob.size, blobData: blob,
      estadoArchivo: 'pendiente_subida', intentosSubida: 0, fechaCaptura: date, createdAt: date,
      updatedAt: date, syncStatus: 'pending'
    });

    const file = (await database.media.where('cattleId').equals('cattle').first())?.blobData;
    expect(file).toBeInstanceOf(Blob);
    expect(file?.size).toBe(blob.size);
    expect(file?.type).toBe(blob.type);
    const raw = new Dexie(name);
    await raw.open();
    const stored = await raw.table('media').get('photo');
    expect(stored).not.toHaveProperty('blobData');
    expect(stored).not.toHaveProperty('nombreArchivo');
    expect(stored._ganabiviEncrypted.attachment.ciphertext.byteLength).toBe(blob.size + 16);
    raw.close();
    database.close();
  });
});
