import { ApiError, hasActiveAuthSession, ranchesApi } from '../lib/api';
import { generateUuid } from '../lib/uuid';
import { RanchRepository } from '../lib/database/repositories/ranch.repository';
import type { LocalRanch } from '../lib/database/schema';
import type { RanchInput } from '../types/auth';
import { AuthService } from './auth.service';

export interface RanchMutationResult {
  ranch: LocalRanch;
  synced: boolean;
  syncMessage: string;
}

export interface RanchListResult {
  ranches: LocalRanch[];
  apiWarning: string | null;
}

export function validateRanchInput(input: RanchInput): string | null {
  const nombre = input.nombre.trim();
  const ubicacion = input.ubicacionGeneral.trim();
  const estado = input.estado.trim();

  if (!nombre) {
    return 'El nombre del rancho es obligatorio.';
  }
  if (nombre.length > 120) {
    return 'El nombre del rancho no puede superar los 120 caracteres.';
  }
  if (!ubicacion) {
    return 'La ubicación general del rancho es obligatoria.';
  }
  if (ubicacion.length > 250) {
    return 'La ubicación general no puede superar los 250 caracteres.';
  }
  if (!estado) {
    return 'El estado del rancho es obligatorio.';
  }
  if (estado.length > 20) {
    return 'El estado del rancho no puede superar los 20 caracteres.';
  }
  return null;
}

export const RanchService = {
  async listWithStatus(preferRemote = true): Promise<RanchListResult> {
    let apiWarning: string | null = null;
    if (preferRemote && hasActiveAuthSession() && (typeof navigator === 'undefined' || navigator.onLine)) {
      try {
        const remoteList = await ranchesApi.list(false);
        const now = new Date().toISOString();
        await RanchRepository.upsertFromServer(
          remoteList.map((r) => ({
            id: r.idRancho,
            remoteId: r.idRancho,
            ranchId: r.idRancho,
            nombre: r.nombre,
            ubicacionGeneral: r.ubicacionGeneral,
            estado: r.estado,
            createdAt: r.creadoEn || now,
            updatedAt: now,
            syncStatus: 'synced',
            serverVersion: r.versionRegistro ?? 1,
            deletedAt: r.eliminadoEn ?? null
          }))
        );
      } catch (err) {
        apiWarning =
          err instanceof Error && err.message.trim().length > 0
            ? `No se pudo actualizar la lista desde el servidor (${err.message}). Mostrando copia local.`
            : 'No se pudo actualizar la lista desde el servidor. Mostrando copia local.';
      }
    }

    const ranches = await RanchRepository.getActive();
    return { ranches, apiWarning };
  },

  async list(preferRemote = true): Promise<LocalRanch[]> {
    const result = await this.listWithStatus(preferRemote);
    return result.ranches;
  },

  /**
   * Registro estricto contra el Backend (`POST /api/ranchos`) para el flujo de onboarding
   * tras crear cuenta o iniciar sesión sin rancho. Delega todas las validaciones al Backend.
   */
  async registerOnBackend(input: RanchInput): Promise<RanchMutationResult> {
    const idRancho = generateUuid();
    const now = new Date().toISOString();

    const created = await ranchesApi.create({
      idRancho,
      nombre: input.nombre.trim(),
      ubicacionGeneral: input.ubicacionGeneral.trim(),
      estado: input.estado.trim()
    });

    const syncedRanch: LocalRanch = {
      id: created.idRancho,
      remoteId: created.idRancho,
      ranchId: created.idRancho,
      nombre: created.nombre,
      ubicacionGeneral: created.ubicacionGeneral,
      estado: created.estado,
      createdAt: created.creadoEn || now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: created.versionRegistro ?? 1,
      deletedAt: null
    };

    await RanchRepository.upsertFromServer([syncedRanch]);
    AuthService.appendRanchToSession({
      idRancho: created.idRancho,
      nombre: created.nombre,
      rol: 'Admin'
    });

    return {
      ranch: syncedRanch,
      synced: true,
      syncMessage: `Rancho "${created.nombre}" registrado en el servidor (rol Admin asignado).`
    };
  },

  /**
   * Crea un rancho contra `POST /api/ranchos` (el Backend asigna automáticamente rol Admin al creador).
   * Si no hay conexión o el servidor no responde por red, guarda en IndexedDB + outbox mediante `RanchRepository`.
   */
  async create(input: RanchInput): Promise<RanchMutationResult> {
    const validationErr = validateRanchInput(input);
    if (validationErr) {
      throw new Error(validationErr);
    }

    const idRancho = generateUuid();
    const nombre = input.nombre.trim();
    const ubicacionGeneral = input.ubicacionGeneral.trim();
    const estado = input.estado.trim() || 'Activo';
    const now = new Date().toISOString();

    const isOnline = typeof navigator === 'undefined' || navigator.onLine;

    if (isOnline && hasActiveAuthSession()) {
      try {
        const created = await ranchesApi.create({
          idRancho,
          nombre,
          ubicacionGeneral,
          estado
        });

        const syncedRanch: LocalRanch = {
          id: created.idRancho,
          remoteId: created.idRancho,
          ranchId: created.idRancho,
          nombre: created.nombre,
          ubicacionGeneral: created.ubicacionGeneral,
          estado: created.estado,
          createdAt: created.creadoEn || now,
          updatedAt: now,
          syncStatus: 'synced',
          serverVersion: created.versionRegistro ?? 1,
          deletedAt: null
        };

        await RanchRepository.upsertFromServer([syncedRanch]);
        AuthService.appendRanchToSession({
          idRancho: created.idRancho,
          nombre: created.nombre,
          rol: 'Admin'
        });

        return {
          ranch: syncedRanch,
          synced: true,
          syncMessage: `Rancho "${created.nombre}" registrado y sincronizado con el servidor (rol Admin asignado).`
        };
      } catch (err) {
        // Errores de validación o permisos del servidor se propagan explícitamente
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          throw err;
        }
        // Error transitorio de red -> continuar con guardado offline-first
      }
    }

    const localRanch = await RanchRepository.create(
      {
        id: idRancho,
        ranchId: idRancho,
        nombre,
        ubicacionGeneral,
        estado
      },
      {
        idRancho,
        nombre,
        ubicacionGeneral,
        estado
      }
    );

    if (AuthService.getSnapshot()) {
      AuthService.appendRanchToSession({
        idRancho: localRanch.id,
        nombre: localRanch.nombre,
        rol: 'Admin'
      });
    }

    return {
      ranch: localRanch,
      synced: false,
      syncMessage: isOnline
        ? `Rancho "${nombre}" guardado localmente. Inicia sesión para sincronizarlo con el servidor.`
        : `Sin conexión: rancho "${nombre}" guardado en IndexedDB y encolado para sincronizar al reconectar.`
    };
  },

  async update(idRancho: string, input: RanchInput): Promise<RanchMutationResult> {
    const validationErr = validateRanchInput(input);
    if (validationErr) {
      throw new Error(validationErr);
    }

    const existing = await RanchRepository.getById(idRancho);
    if (!existing) {
      throw new Error('El rancho seleccionado no existe en el dispositivo.');
    }

    const nombre = input.nombre.trim();
    const ubicacionGeneral = input.ubicacionGeneral.trim();
    const estado = input.estado.trim() || 'Activo';
    const now = new Date().toISOString();
    const isOnline = typeof navigator === 'undefined' || navigator.onLine;

    if (isOnline && hasActiveAuthSession() && existing.remoteId) {
      try {
        await ranchesApi.update(idRancho, {
          idRancho,
          nombre,
          ubicacionGeneral,
          estado
        });

        const updated: LocalRanch = {
          ...existing,
          nombre,
          ubicacionGeneral,
          estado,
          updatedAt: now,
          syncStatus: 'synced',
          serverVersion:
            typeof existing.serverVersion === 'number'
              ? existing.serverVersion + 1
              : (existing.serverVersion ?? 1)
        };
        await RanchRepository.upsertFromServer([updated]);
        const currentRole =
          AuthService.getSnapshot()?.ranchos.find((r) => r.idRancho === idRancho)?.rol || 'Admin';
        AuthService.appendRanchToSession({
          idRancho,
          nombre,
          rol: currentRole
        });

        return {
          ranch: updated,
          synced: true,
          syncMessage: `Rancho "${nombre}" actualizado y sincronizado con el servidor.`
        };
      } catch (err) {
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          throw err;
        }
      }
    }

    const updatedLocal = await RanchRepository.update(
      idRancho,
      {
        ranchId: idRancho,
        nombre,
        ubicacionGeneral,
        estado
      },
      {
        nombre,
        ubicacionGeneral,
        estado
      }
    );

    if (AuthService.getSnapshot()) {
      const currentRole =
        AuthService.getSnapshot()?.ranchos.find((r) => r.idRancho === idRancho)?.rol || 'Admin';
      AuthService.appendRanchToSession({
        idRancho,
        nombre,
        rol: currentRole
      });
    }

    return {
      ranch: updatedLocal,
      synced: false,
      syncMessage: `Cambios del rancho "${nombre}" guardados localmente y encolados para sincronización.`
    };
  }
};
