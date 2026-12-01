import type { Table, UpdateSpec } from 'dexie';
import { DatabaseManager, LocalDatabaseLockedError, StorageManager, db } from './db';
import {
  OutboxRepository,
  resolveEntitySyncStatusFromRemainingOps
} from './repositories/outbox.repository';
import { MediaRepository } from './repositories/media.repository';
import type { BaseLocalEntity, LocalOutboxQueue, SyncEntityName } from './schema';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

export class StorageQuotaExceededError extends Error {
  readonly isQuotaExceeded = true;
  readonly entityName?: string;

  constructor(
    message = 'El almacenamiento local del dispositivo está lleno (QuotaExceededError). La operación fue revertida de forma segura sin eliminar cambios pendientes. Libera espacio o sincroniza y limpia el historial confirmado.',
    options?: { cause?: unknown; entityName?: string }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'StorageQuotaExceededError';
    this.entityName = options?.entityName;
  }
}

/**
 * Detecta errores de cuota llena en IndexedDB / Dexie 4 en todos los navegadores
 * (Chromium, Firefox `NS_ERROR_DOM_QUOTA_REACHED`, Safari WebKit y wrappers Dexie).
 */
export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof StorageQuotaExceededError) return true;

  const visited = new Set<unknown>();
  let current: unknown = err;

  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);
    const rec = current as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      inner?: unknown;
      cause?: unknown;
    };

    if (
      rec.name === 'QuotaExceededError' ||
      rec.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      rec.code === 22 ||
      rec.code === 1014
    ) {
      return true;
    }

    if (
      typeof rec.message === 'string' &&
      /quotaexceeded|quota exceeded|ns_error_dom_quota_reached|almacenamiento local.*lleno/i.test(
        rec.message
      )
    ) {
      return true;
    }

    current = rec.inner ?? rec.cause ?? null;
  }

  return false;
}

export interface SafeCleanupOptions {
  /** Edad mínima en ms para purgar historial de Outbox ya confirmado (default: 7 días). */
  confirmedOutboxMaxAgeMs?: number;
  /** Edad mínima en ms para purgar conflictos ya resueltos (default: 14 días). */
  resolvedConflictsMaxAgeMs?: number;
  /** Edad mínima en ms para evictar `blobData` de fotos ya subidas y confirmadas (default: 14 días). */
  syncedMediaBlobMaxAgeMs?: number;
  /** Edad mínima en ms para purgar trabajos de análisis ya confirmados/cancelados (default: 14 días). */
  completedJobsMaxAgeMs?: number;
  /** Si es true (ej. presión de cuota >= 85%), evicta inmediatamente blobs de fotos ya subidas conservando metadatos/URL remota. */
  aggressiveMediaBlobEviction?: boolean;
  /** Marca de referencia temporal inyectable para pruebas deterministas. */
  nowMs?: number;
}

export interface SafeCleanupReport {
  purgedConfirmedOutboxCount: number;
  purgedResolvedConflictsCount: number;
  evictedSyncedMediaBlobsCount: number;
  freedEstimatedBytes: number;
  purgedCompletedJobsCount: number;
  preservedUnconfirmedOutboxCount: number;
}

export interface StorageIntegrityReport {
  recoveredInterruptedOps: number;
  recoveredInterruptedJobs: number;
  repairedEntityStatuses: number;
  orphanPendingEntities: Array<{ entidad: SyncEntityName; idEntidad: string }>;
  unconfirmedOutboxCount: number;
  pendingConflictsCount: number;
}

function getEntityTableForIntegrity(
  entidad: SyncEntityName
): Table<BaseLocalEntity, string> | null {
  switch (entidad) {
    case 'ranches':
      return db.ranches as unknown as Table<BaseLocalEntity, string>;
    case 'cattle':
      return db.cattle as unknown as Table<BaseLocalEntity, string>;
    case 'weighings':
      return db.weighings as unknown as Table<BaseLocalEntity, string>;
    case 'healthRecords':
      return db.healthRecords as unknown as Table<BaseLocalEntity, string>;
    case 'treatments':
      return db.treatments as unknown as Table<BaseLocalEntity, string>;
    case 'feedingRecords':
      return db.feedingRecords as unknown as Table<BaseLocalEntity, string>;
    case 'reproductionRecords':
      return db.reproductionRecords as unknown as Table<BaseLocalEntity, string>;
    case 'lots':
      return db.lots as unknown as Table<BaseLocalEntity, string>;
    case 'pastures':
      return db.pastures as unknown as Table<BaseLocalEntity, string>;
    case 'movements':
      return db.movements as unknown as Table<BaseLocalEntity, string>;
    case 'genealogy':
      return db.genealogy as unknown as Table<BaseLocalEntity, string>;
    case 'alerts':
      return db.alerts as unknown as Table<BaseLocalEntity, string>;
    case 'media':
      return db.media as unknown as Table<BaseLocalEntity, string>;
    case 'weighingAnalysisJobs':
      return null;
  }
}

const INTEGRITY_ENTITY_NAMES: readonly SyncEntityName[] = [
  'ranches',
  'lots',
  'pastures',
  'cattle',
  'genealogy',
  'movements',
  'weighings',
  'healthRecords',
  'treatments',
  'feedingRecords',
  'reproductionRecords',
  'alerts',
  'media'
];

export const StorageMonitor = {
  async initPersistenceAndCheck(): Promise<{
    persisted: boolean;
    percentage?: number;
    usage?: number;
    quota?: number;
    warning: boolean;
    cleanupReport?: SafeCleanupReport;
  }> {
    const isAlreadyPersisted = await StorageManager.checkIsPersisted();
    if (!isAlreadyPersisted) {
      await StorageManager.requestPersistentStorage();
    }

    const estimate = await StorageManager.getStorageEstimate();
    const percentage = estimate.percentage || 0;
    const warning = percentage >= 85;

    let cleanupReport: SafeCleanupReport | undefined;
    if (!DatabaseManager.isLocked() && warning) {
      // Ante presión de cuota (>= 85%), limpiar ÚNICAMENTE datos confirmados y prescindibles
      cleanupReport = await this.runSafeCleanup({ aggressiveMediaBlobEviction: true });
    }

    return {
      persisted: await StorageManager.checkIsPersisted(),
      percentage,
      usage: estimate.usage,
      quota: estimate.quota,
      warning,
      cleanupReport
    };
  },

  /**
   * Política de limpieza estrictamente segura:
   * - JAMÁS elimina operaciones Outbox no confirmadas (`pending`, `processing`, `retryable`, `failed`, `conflict`, `unknown_result`).
   * - JAMÁS elimina conflictos pendientes ni checkpoints ni registros locales sin confirmar.
   * - JAMÁS elimina `blobData` de fotografías que aún no han sido subidas y confirmadas en servidor.
   * - Solo depura historial confirmado antiguo y blobs locales redundantes de media ya respaldada en servidor.
   */
  async runSafeCleanup(options: SafeCleanupOptions = {}): Promise<SafeCleanupReport> {
    if (DatabaseManager.isLocked()) {
      return {
        purgedConfirmedOutboxCount: 0,
        purgedResolvedConflictsCount: 0,
        evictedSyncedMediaBlobsCount: 0,
        freedEstimatedBytes: 0,
        purgedCompletedJobsCount: 0,
        preservedUnconfirmedOutboxCount: 0
      };
    }

    const nowMs = options.nowMs ?? Date.now();
    const outboxCutoffMs = nowMs - (options.confirmedOutboxMaxAgeMs ?? SEVEN_DAYS_MS);
    const conflictsCutoffMs = nowMs - (options.resolvedConflictsMaxAgeMs ?? FOURTEEN_DAYS_MS);
    const mediaBlobCutoffMs = nowMs - (options.syncedMediaBlobMaxAgeMs ?? FOURTEEN_DAYS_MS);
    const jobsCutoffMs = nowMs - (options.completedJobsMaxAgeMs ?? FOURTEEN_DAYS_MS);

    return await db.transaction(
      'rw',
      [db.outbox, db.syncConflicts, db.media, db.weighingAnalysisJobs],
      async () => {
        const allOutbox = await db.outbox.toArray();
        const unconfirmedOps = allOutbox.filter((op) => op.estado !== 'confirmed');
        const unconfirmedMediaIds = new Set(
          unconfirmedOps.filter((op) => op.entidad === 'media').map((op) => op.idEntidad)
        );
        const unconfirmedOpIds = new Set(unconfirmedOps.map((op) => op.idOperacion));

        // 1. Purgar únicamente operaciones Outbox confirmadas cuya antigüedad supere la ventana de retención
        const confirmedToPurge = allOutbox
          .filter((op) => {
            if (op.estado !== 'confirmed') return false;
            const refIso = op.ultimaReconciliacionEn ?? op.fechaCreacion;
            const refMs = Date.parse(refIso);
            return !Number.isNaN(refMs) && refMs <= outboxCutoffMs;
          })
          .map((op) => op.idOperacion);

        if (confirmedToPurge.length > 0) {
          await db.outbox.bulkDelete(confirmedToPurge);
        }

        // 2. Purgar únicamente conflictos ya resueltos cuya operación ya no está pendiente
        const allConflicts = await db.syncConflicts.toArray();
        const conflictsToPurge = allConflicts
          .filter((c) => {
            if (c.estadoResolucion === 'pendiente') return false;
            if (unconfirmedOpIds.has(c.idOperacion)) return false;
            const refIso = c.fechaResolucion ?? c.fechaDeteccion;
            const refMs = Date.parse(refIso);
            return !Number.isNaN(refMs) && refMs <= conflictsCutoffMs;
          })
          .map((c) => c.idConflicto);

        if (conflictsToPurge.length > 0) {
          await db.syncConflicts.bulkDelete(conflictsToPurge);
        }

        // 3. Evictar `blobData` únicamente de media confirmada en servidor (`subido` + `synced` + `urlRemota`/`remoteId`)
        //    conservando sus metadatos y URL remota para carga bajo demanda.
        const allMedia = await db.media.toArray();
        let evictedSyncedMediaBlobsCount = 0;
        let freedEstimatedBytes = 0;

        for (const item of allMedia) {
          if (!item.blobData) continue;
          if (item.estadoArchivo !== 'subido' || item.syncStatus !== 'synced') continue;
          if (!item.urlRemota && !item.remoteId) continue;
          if (unconfirmedMediaIds.has(item.id)) continue;

          const refIso = item.fechaCarga ?? item.updatedAt ?? item.fechaCaptura;
          const refMs = Date.parse(refIso);
          const isOldEnough =
            options.aggressiveMediaBlobEviction === true ||
            (!Number.isNaN(refMs) && refMs <= mediaBlobCutoffMs);

          if (!isOldEnough) continue;

          const blobBytes = item.blobData.size || item.tamanoBytes || 0;
          await db.media.update(item.id, { blobData: undefined });
          evictedSyncedMediaBlobsCount++;
          freedEstimatedBytes += blobBytes;
        }

        // 4. Purgar trabajos de análisis IA finalizados/cancelados antiguos
        const allJobs = await db.weighingAnalysisJobs.toArray();
        const jobsToPurge = allJobs
          .filter((job) => {
            if (job.estado !== 'confirmado' && job.estado !== 'cancelado') return false;
            const refIso = job.completadoEn ?? job.actualizadoEn ?? job.fechaCreacion;
            const refMs = Date.parse(refIso);
            return !Number.isNaN(refMs) && refMs <= jobsCutoffMs;
          })
          .map((job) => job.idTrabajo);

        if (jobsToPurge.length > 0) {
          await db.weighingAnalysisJobs.bulkDelete(jobsToPurge);
        }

        return {
          purgedConfirmedOutboxCount: confirmedToPurge.length,
          purgedResolvedConflictsCount: conflictsToPurge.length,
          evictedSyncedMediaBlobsCount,
          freedEstimatedBytes,
          purgedCompletedJobsCount: jobsToPurge.length,
          preservedUnconfirmedOutboxCount: unconfirmedOps.length
        };
      }
    );
  },

  /**
   * Verifica y repara la integridad transaccional entre tablas de entidades, Outbox y conflictos
   * tras un cierre inesperado o reinicio de la PWA, sin eliminar jamás operaciones no confirmadas.
   */
  async verifyAndRecoverIntegrity(
    activeInFlightOpIds: ReadonlySet<string> = new Set()
  ): Promise<StorageIntegrityReport> {
    const isCurrent = DatabaseManager.captureContext();
    if (DatabaseManager.isLocked()) {
      return {
        recoveredInterruptedOps: 0,
        recoveredInterruptedJobs: 0,
        repairedEntityStatuses: 0,
        orphanPendingEntities: [],
        unconfirmedOutboxCount: 0,
        pendingConflictsCount: 0
      };
    }

    const [recoveredInterruptedOps, recoveredInterruptedJobs] = await Promise.all([
      OutboxRepository.recoverInterruptedOperations(activeInFlightOpIds),
      MediaRepository.recoverInterruptedJobs(new Set())
    ]);
    if (!isCurrent()) throw new LocalDatabaseLockedError();

    let repairedEntityStatuses = 0;
    const orphanPendingEntities: Array<{ entidad: SyncEntityName; idEntidad: string }> = [];

    const allTables = [
      db.ranches,
      db.lots,
      db.pastures,
      db.cattle,
      db.genealogy,
      db.movements,
      db.weighings,
      db.healthRecords,
      db.treatments,
      db.feedingRecords,
      db.reproductionRecords,
      db.alerts,
      db.media,
      db.outbox,
      db.syncConflicts
    ];

    const summary = await db.transaction('rw', allTables, async () => {
      const unconfirmedOps = await db.outbox.filter((op) => op.estado !== 'confirmed').toArray();
      const pendingConflicts = await db.syncConflicts
        .where('estadoResolucion')
        .equals('pendiente')
        .toArray();

      const opsByEntityKey = new Map<string, LocalOutboxQueue[]>();
      for (const op of unconfirmedOps) {
        const key = `${op.entidad}:${op.idEntidad}`;
        const list = opsByEntityKey.get(key);
        if (list) list.push(op);
        else opsByEntityKey.set(key, [op]);
      }

      const conflictEntityKeys = new Set(
        pendingConflicts.map((c) => `${c.entidad}:${c.idEntidad}`)
      );

      // 1. Reparar entidades cuyo estado local divergió del Outbox o conflictos activos
      for (const [key, ops] of opsByEntityKey.entries()) {
        const [entidad, idEntidad] = key.split(':') as [SyncEntityName, string];
        const table = getEntityTableForIntegrity(entidad);
        if (!table) continue;

        const entity = await table.get(idEntidad);
        if (!entity) continue;

        const expectedStatus = conflictEntityKeys.has(key)
          ? 'conflict'
          : resolveEntitySyncStatusFromRemainingOps(ops);

        if (entity.syncStatus !== expectedStatus) {
          await table.update(
            idEntidad,
            { syncStatus: expectedStatus } as unknown as UpdateSpec<BaseLocalEntity>
          );
          repairedEntityStatuses++;
        }
      }

      // 2. Garantizar que toda entidad con conflicto pendiente tenga syncStatus === 'conflict'
      for (const key of conflictEntityKeys) {
        const [entidad, idEntidad] = key.split(':') as [SyncEntityName, string];
        const table = getEntityTableForIntegrity(entidad);
        if (!table) continue;
        const entity = await table.get(idEntidad);
        if (entity && entity.syncStatus !== 'conflict') {
          await table.update(
            idEntidad,
            { syncStatus: 'conflict' } as unknown as UpdateSpec<BaseLocalEntity>
          );
          repairedEntityStatuses++;
        }
      }

      // 3. Detectar entidades marcadas 'pending' sin operación Outbox (sin borrar jamás datos)
      for (const entidad of INTEGRITY_ENTITY_NAMES) {
        const table = getEntityTableForIntegrity(entidad);
        if (!table) continue;
        const pendingRows = await table.where('syncStatus').equals('pending').toArray();
        for (const row of pendingRows) {
          if (row.deletedAt) continue;
          const key = `${entidad}:${row.id}`;
          if (!opsByEntityKey.has(key)) {
            orphanPendingEntities.push({ entidad, idEntidad: row.id });
          }
        }
      }

      return {
        unconfirmedOutboxCount: unconfirmedOps.length,
        pendingConflictsCount: pendingConflicts.length
      };
    });

    return {
      recoveredInterruptedOps,
      recoveredInterruptedJobs,
      repairedEntityStatuses,
      orphanPendingEntities,
      unconfirmedOutboxCount: summary.unconfirmedOutboxCount,
      pendingConflictsCount: summary.pendingConflictsCount
    };
  }
};
