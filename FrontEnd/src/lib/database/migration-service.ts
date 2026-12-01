import { generateUuid } from '../uuid';
import { CattleRepository } from './repositories/cattle.repository';
import type { LocalCattle } from './schema';

const LEGACY_CACHE_KEY = 'farmbovi_cattle_cache_v1';
const MIGRATION_FLAG_KEY = 'farmbovi_indexeddb_migrated';

export const MigrationService = {
  async migrateLegacyCacheIfNeeded(): Promise<boolean> {
    if (typeof window === 'undefined') return false;

    const isAlreadyMigrated = localStorage.getItem(MIGRATION_FLAG_KEY);
    if (isAlreadyMigrated === 'true') {
      return true;
    }

    try {
      const legacyDataRaw = localStorage.getItem(LEGACY_CACHE_KEY);
      if (!legacyDataRaw) {
        localStorage.setItem(MIGRATION_FLAG_KEY, 'true');
        return true;
      }

      const legacyItems = JSON.parse(legacyDataRaw);
      if (Array.isArray(legacyItems) && legacyItems.length > 0) {
        const now = new Date().toISOString();
        const recordsToImport: LocalCattle[] = legacyItems.map((item) => {
          const arete = item.arete || item.areteSiniiga || item.tagNumber || 'SIN ARETE';
          const sexo = item.sexo || item.gender || item.sex || 'Hembra';
          const created = item.createdAt || now;
          return {
            id: item.id ? String(item.id) : generateUuid(),
            remoteId: item.id || undefined,
            arete,
            areteSiniiga: arete,
            nombre: item.nombre || item.name || '',
            raza: item.raza || item.breed || 'Cruzado',
            sexo,
            gender: sexo,
            fechaNacimiento: item.fechaNacimiento || undefined,
            fechaIngreso: item.fechaIngreso || String(created).slice(0, 10),
            procedencia: item.procedencia || 'Propio',
            estado: item.estado || 'Activo',
            fechaSalida: item.fechaSalida ?? null,
            observaciones: item.observaciones ?? null,
            createdAt: created,
            updatedAt: now,
            syncStatus: 'synced'
          };
        });

        await CattleRepository.bulkUpsert(recordsToImport);
      }

      // Marcar migración como completada únicamente tras importación exitosa
      localStorage.setItem(MIGRATION_FLAG_KEY, 'true');
      console.log('Migración de caché local a FarmBoviLocalDB completada exitosamente.');
      return true;
    } catch (error) {
      console.error('Error durante la migración de la caché previa:', error);
      return false;
    }
  }
};
