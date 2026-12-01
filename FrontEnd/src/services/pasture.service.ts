import { db } from '../lib/database/db';
import { PastureRepository } from '../lib/database/repositories/pasture.repository';
import type { LocalPasture } from '../lib/database/schema';
import { generateUuid, isValidUuid } from '../lib/uuid';

export interface PastureInput {
  ranchId: string;
  nombre: string;
  ubicacion: string;
  estado: LocalPasture['estado'];
}

async function checkUnoccupied(id: string): Promise<void> {
  const occupied = await db.cattle.where('potreroId').equals(id)
    .filter((animal) => !animal.deletedAt && animal.estado === 'Activo').first();
  if (occupied) throw new Error('Reubica a los animales activos antes de desactivar el potrero.');
}

export const PastureService = {
  async getAll(ranchId?: string): Promise<LocalPasture[]> {
    const records = ranchId
      ? await db.pastures.where('ranchId').equals(ranchId).filter((pasture) => !pasture.deletedAt).toArray()
      : await PastureRepository.getAll();
    return records.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  },

  async save(input: PastureInput, id?: string): Promise<LocalPasture> {
    const nombre = input.nombre.trim();
    const ubicacion = input.ubicacion.trim();
    if (!nombre || nombre.length > 120) throw new Error('Escribe un nombre de hasta 120 caracteres.');
    if (ubicacion.length > 250) throw new Error('La ubicación admite hasta 250 caracteres.');
    if (!isValidUuid(input.ranchId)) throw new Error('Selecciona un rancho válido.');
    const ranch = await db.ranches.get(input.ranchId);
    if (!ranch || ranch.deletedAt) throw new Error('El rancho seleccionado no está disponible.');

    const duplicate = await db.pastures.where('ranchId').equals(input.ranchId)
      .filter((pasture) => pasture.id !== id && pasture.nombre.toLocaleLowerCase('es') === nombre.toLocaleLowerCase('es'))
      .first();
    if (duplicate) throw new Error('Ya existe un potrero con ese nombre en el rancho.');
    if (id && input.estado === 'Inactivo') await checkUnoccupied(id);

    const idPotrero = id ?? generateUuid();
    const values = { nombre, ubicacion: ubicacion || null, estado: input.estado };
    const payload = { ...values, idPotrero, idRancho: input.ranchId };
    if (id) {
      const existing = await PastureRepository.resolveByIdentifier(id);
      if (!existing || existing.deletedAt || existing.ranchId !== input.ranchId) {
        throw new Error('El potrero seleccionado ya no está disponible en el rancho.');
      }
      return await PastureRepository.update(id, values, payload);
    }
    return await PastureRepository.create({ ...values, id: idPotrero, ranchId: input.ranchId }, payload);
  },

  async remove(id: string): Promise<void> {
    await checkUnoccupied(id);
    await PastureRepository.softDelete(id, { idPotrero: id });
  }
};
