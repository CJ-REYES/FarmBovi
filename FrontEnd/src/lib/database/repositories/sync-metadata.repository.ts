import { db } from '../db';
import type { LocalSyncMetadata, SyncEntityName, SyncErrorCategory } from '../schema';

export type SyncMetadataPhase = 'push' | 'pull' | 'media';

export const SyncMetadataRepository = {
  async getAll(): Promise<LocalSyncMetadata[]> {
    return await db.syncMetadata.toArray();
  },

  async getByEntity(entityName: SyncEntityName | string): Promise<LocalSyncMetadata | undefined> {
    return await db.syncMetadata.get(entityName);
  },

  async getEntitiesWithErrors(): Promise<LocalSyncMetadata[]> {
    const all = await db.syncMetadata.toArray();
    return all.filter((item) => Boolean(item.lastError && item.lastError.trim().length > 0));
  },

  async recordSuccess(
    entityName: SyncEntityName | string,
    phase: SyncMetadataPhase,
    ranchId?: string | null
  ): Promise<void> {
    const now = new Date().toISOString();
    await db.transaction('rw', [db.syncMetadata], async () => {
      const existing = await db.syncMetadata.get(entityName);
      const keepOtherPhaseError = Boolean(existing?.lastErrorPhase && existing.lastErrorPhase !== phase);
      const next: LocalSyncMetadata = {
        ...existing,
        entityName,
        lastSyncedAt: now,
        lastPushAt: phase === 'push' ? now : (existing?.lastPushAt ?? null),
        lastPullAt: phase === 'pull' ? now : (existing?.lastPullAt ?? null),
        lastRanchId: ranchId ?? existing?.lastRanchId ?? null,
        // Limpiar el error persistido solo si corresponde a la misma fase o ya se completó con éxito
        lastError: keepOtherPhaseError ? existing?.lastError ?? null : null,
        lastErrorCode: keepOtherPhaseError ? existing?.lastErrorCode ?? null : null,
        lastErrorCategory: keepOtherPhaseError ? existing?.lastErrorCategory ?? null : null,
        lastOperationId: keepOtherPhaseError ? existing?.lastOperationId ?? null : null,
        lastErrorPhase: keepOtherPhaseError ? existing?.lastErrorPhase ?? null : null,
        lastErrorAt: keepOtherPhaseError ? existing?.lastErrorAt ?? null : null,
        consecutiveFailures: keepOtherPhaseError ? (existing?.consecutiveFailures ?? 0) : 0
      };
      await db.syncMetadata.put(next);
    });
  },

  async recordError(
    entityName: SyncEntityName | string,
    params: {
      phase: SyncMetadataPhase;
      message: string;
      code?: number | string | null;
      category?: SyncErrorCategory | null;
      idOperacion?: string | null;
      ranchId?: string | null;
    }
  ): Promise<void> {
    const now = new Date().toISOString();
    await db.transaction('rw', [db.syncMetadata], async () => {
      const existing = await db.syncMetadata.get(entityName);
      const next: LocalSyncMetadata = {
        ...existing,
        entityName,
        lastError: params.message.trim() || 'Error de sincronización.',
        lastErrorCode: params.code ?? null,
        lastErrorCategory: params.category ?? null,
        lastOperationId: params.idOperacion ?? existing?.lastOperationId ?? null,
        lastErrorPhase: params.phase,
        lastErrorAt: now,
        lastRanchId: params.ranchId ?? existing?.lastRanchId ?? null,
        consecutiveFailures: (existing?.consecutiveFailures ?? 0) + 1
      };
      await db.syncMetadata.put(next);
    });
  },

  /**
   * Limpia errores persistidos obsoletos de fase `push` cuando la entidad ya no tiene
   * operaciones con fallo, conflicto, reintento o resultado desconocido en `db.outbox`.
   * Preserva errores vigentes de fase `pull` o `media` hasta que esas fases completen con éxito.
   */
  async reconcileStalePushErrors(
    entitiesWithActivePushIssues: ReadonlySet<string>
  ): Promise<number> {
    let cleared = 0;
    await db.transaction('rw', [db.syncMetadata], async () => {
      const all = await db.syncMetadata.toArray();
      for (const meta of all) {
        if (!meta.lastError || meta.lastErrorPhase !== 'push') continue;
        if (entitiesWithActivePushIssues.has(meta.entityName)) continue;
        await db.syncMetadata.put({
          ...meta,
          lastError: null,
          lastErrorCode: null,
          lastErrorCategory: null,
          lastOperationId: null,
          lastErrorPhase: null,
          lastErrorAt: null,
          consecutiveFailures: 0
        });
        cleared++;
      }
    });
    return cleared;
  },

  async clearError(entityName: SyncEntityName | string): Promise<void> {
    const existing = await db.syncMetadata.get(entityName);
    if (!existing) return;
    await db.syncMetadata.put({
      ...existing,
      lastError: null,
      lastErrorCode: null,
      lastErrorCategory: null,
      lastOperationId: null,
      lastErrorPhase: null,
      lastErrorAt: null,
      consecutiveFailures: 0
    });
  },

  async clearAll(): Promise<void> {
    await db.syncMetadata.clear();
  }
};
