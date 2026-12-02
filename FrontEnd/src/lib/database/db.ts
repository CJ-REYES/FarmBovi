import Dexie, { type Table } from 'dexie';
import type {
  LocalRanch,
  LocalCattle,
  LocalCattleScopeExit,
  LocalWeighing,
  LocalHealthRecord,
  LocalTreatment,
  LocalFeedingRecord,
  LocalReproductionRecord,
  LocalLot,
  LocalPasture,
  LocalMovement,
  LocalGenealogy,
  LocalAlert,
  LocalMedia,
  LocalWeighingAnalysisJob,
  LocalOutboxQueue,
  LocalSyncConflict,
  LocalSyncCheckpoint,
  LocalSyncMetadata
} from './schema';
import { configureMigrations } from './migrations';
import { installPrivateRows } from './private-rows';
import type { ArchivedAccountHistory } from './migration-service';

export const DEFAULT_LOCAL_DB_NAME = 'FarmBoviLocalDB';
export const CURRENT_LOCAL_SCHEMA_VERSION = 13;
const PRIVATE_ROWS_MIGRATION = 'private-rows-v1';

export class LocalDatabaseLockedError extends Error {
  constructor(message = 'La base de datos local está bloqueada. Desbloquea o inicia sesión para continuar.') {
    super(message);
    this.name = 'LocalDatabaseLockedError';
  }
}

export class FarmBoviLocalDB extends Dexie {
  ranches!: Table<LocalRanch, string>;
  cattle!: Table<LocalCattle, string>;
  cattleScopeExits!: Table<LocalCattleScopeExit, string>;
  weighings!: Table<LocalWeighing, string>;
  healthRecords!: Table<LocalHealthRecord, string>;
  treatments!: Table<LocalTreatment, string>;
  feedingRecords!: Table<LocalFeedingRecord, string>;
  reproductionRecords!: Table<LocalReproductionRecord, string>;
  lots!: Table<LocalLot, string>;
  pastures!: Table<LocalPasture, string>;
  movements!: Table<LocalMovement, string>;
  genealogy!: Table<LocalGenealogy, string>;
  alerts!: Table<LocalAlert, string>;
  media!: Table<LocalMedia, string>;
  weighingAnalysisJobs!: Table<LocalWeighingAnalysisJob, string>;
  outbox!: Table<LocalOutboxQueue, string>;
  syncConflicts!: Table<LocalSyncConflict, string>;
  syncCheckpoints!: Table<LocalSyncCheckpoint, string>;
  syncMetadata!: Table<LocalSyncMetadata, string>;
  localMigrations!: Table<{ id: string }, string>;
  historicalArchive!: Table<ArchivedAccountHistory, string>;
  private dataKey: CryptoKey | null = null;
  private readingLegacyRows = true;

  constructor(dbName: string = DEFAULT_LOCAL_DB_NAME, protection?: { userId: string; key: CryptoKey }) {
    super(dbName, protection ? { cache: 'disabled' } : undefined);
    configureMigrations(this);
    this.version(9).stores({ localMigrations: 'id' });
    this.version(12).stores({ historicalArchive: 'id' });
    this.version(13).stores({ cattleScopeExits: 'id, idEntidad, localNumericId' }).upgrade(async (tx) => {
      // Volver a leer los retiros consumidos por versiones que todavía no los guardaban.
      await tx.table('syncCheckpoints').delete('cattle');
    });
    if (protection) {
      this.dataKey = protection.key;
      installPrivateRows(this, protection.userId, () => {
        if (!this.dataKey) throw new LocalDatabaseLockedError();
        return this.dataKey;
      }, () => this.readingLegacyRows);
    }
  }

  hasDataKey(): boolean {
    return this.dataKey !== null;
  }

  getDataKey(): CryptoKey | null {
    return this.dataKey;
  }

  clearDataKey(): void {
    this.dataKey = null;
  }

  async protectExistingRows(): Promise<void> {
    if (!this.dataKey || !this.readingLegacyRows) return;
    if (!await this.localMigrations.get(PRIVATE_ROWS_MIGRATION)) {
      await this.transaction('rw', this.tables, async () => {
        if (await this.localMigrations.get(PRIVATE_ROWS_MIGRATION)) return;
        for (const table of this.tables) {
          if (table.name === 'localMigrations') continue;
          let cursor: string | undefined;
          while (true) {
            const page = cursor === undefined ? table.toCollection() : table.where(':id').above(cursor);
            const keys: string[] = await page.limit(['media', 'historicalArchive'].includes(table.name) ? 4 : 128).primaryKeys();
            if (!keys.length) break;
            const records = await table.bulkGet(keys);
            await table.bulkPut(records);
            cursor = keys.at(-1);
          }
        }
        await this.localMigrations.add({ id: PRIVATE_ROWS_MIGRATION });
      });
    }
    this.readingLegacyRows = false;
  }
}

function sanitizeUserIdForDbName(userId: string): string {
  const clean = userId.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!clean) {
    throw new Error('Identificador de usuario inválido para aislar la base de datos local.');
  }
  return clean;
}

let defaultDbInstance = new FarmBoviLocalDB(DEFAULT_LOCAL_DB_NAME);

let activeDbInstance: FarmBoviLocalDB = defaultDbInstance;
let activeUserId: string | null = null;
let databaseLocked = import.meta.env.MODE !== 'test';
let accountRequests = new AbortController();

function cancelAccountRequests(): void {
  accountRequests.abort();
  accountRequests = new AbortController();
}

function getActiveDbOrThrow(): FarmBoviLocalDB {
  const transaction = Dexie.currentTransaction;
  if (databaseLocked || (transaction && transaction.db !== activeDbInstance)) {
    throw new LocalDatabaseLockedError();
  }
  return activeDbInstance;
}

/**
 * Administrador de aislamiento físico de IndexedDB por cuenta.
 * Al habilitar acceso local offline en la PWA, cada cuenta opera sobre su propia
 * base de datos `FarmBoviLocalDB_<userId>`, evitando cualquier fuga de datos
 * entre cuentas y preservando intactas las operaciones pendientes en Outbox
 * de cuentas anteriores al cambiar de usuario o bloquear la sesión.
 */
export const DatabaseManager = {
  getDatabaseNameForUser(userId: string): string {
    return `${DEFAULT_LOCAL_DB_NAME}_${sanitizeUserIdForDbName(userId)}`;
  },

  getActiveDatabaseName(): string {
    return activeDbInstance.name;
  },

  getActiveUserId(): string | null {
    return activeUserId;
  },

  getDataKey(userId: string): CryptoKey | null {
    return !databaseLocked && activeUserId === sanitizeUserIdForDbName(userId) ? activeDbInstance.getDataKey() : null;
  },

  async hasProtectedAccountData(userId: string): Promise<boolean> {
    const name = this.getDatabaseNameForUser(userId);
    if (!await Dexie.exists(name)) return false;
    const source = await new Dexie(name).open();
    try {
      const migration = source.tables.find(({ name: table }) => table === 'localMigrations');
      if (!migration || !await migration.get(PRIVATE_ROWS_MIGRATION)) return false;
      return (await Promise.all(source.tables
        .filter(({ name: table }) => table !== 'localMigrations')
        .map((table) => table.count()))).some((count) => count > 0);
    } finally {
      source.close();
    }
  },

  isLocked(): boolean {
    return databaseLocked;
  },

  captureContext(): () => boolean {
    const database = activeDbInstance;
    return () => !databaseLocked && activeDbInstance === database;
  },

  getAccountRequestContext(): { userId: string; signal: AbortSignal } | null {
    return !databaseLocked && activeUserId ? { userId: activeUserId, signal: accountRequests.signal } : null;
  },

  /**
   * Activa la base de datos aislada `FarmBoviLocalDB_<userId>` sin eliminar
   * los datos ni el Outbox pendiente de ninguna otra cuenta previa.
   */
  activateForUser(userId: string, key?: CryptoKey): FarmBoviLocalDB {
    if (!key && import.meta.env.MODE !== 'test') throw new LocalDatabaseLockedError();
    const cleanId = sanitizeUserIdForDbName(userId);
    const targetName = `${DEFAULT_LOCAL_DB_NAME}_${cleanId}`;

    if (
      !databaseLocked &&
      activeUserId === cleanId &&
      activeDbInstance.name === targetName &&
      activeDbInstance.hasDataKey() === Boolean(key) &&
      !activeDbInstance.hasFailed()
    ) {
      return activeDbInstance;
    }

    cancelAccountRequests();
    if (activeDbInstance) {
      activeDbInstance.clearDataKey();
      try {
        activeDbInstance.close();
      } catch {
        // Ignorar si ya estaba cerrada
      }
    }

    // Crear una instancia Dexie fresca apuntando al mismo almacén IndexedDB `targetName`
    // (Dexie 4 marca una instancia cerrada como no auto-abrible si se reutiliza tras close()).
    const instance = new FarmBoviLocalDB(targetName, key ? { userId, key } : undefined);
    activeDbInstance = instance;
    activeUserId = cleanId;
    databaseLocked = false;
    return instance;
  },

  /**
   * Cierra el handle activo y bloquea cualquier acceso posterior a la base
   * de datos local hasta que el usuario se desbloquee o inicie sesión.
   * Nunca borra operaciones pendientes del Outbox.
   */
  lockActiveDatabase(): void {
    cancelAccountRequests();
    activeDbInstance.clearDataKey();
    try {
      activeDbInstance.close();
    } catch {
      // Ignorar si ya estaba cerrada
    }
    databaseLocked = true;
  },

  /** Activa la base compartida exclusivamente para pruebas aisladas. */
  resetToDefaultDatabase(): FarmBoviLocalDB {
    if (import.meta.env.MODE !== 'test') throw new LocalDatabaseLockedError();
    cancelAccountRequests();
    if (activeDbInstance !== defaultDbInstance) {
      activeDbInstance.clearDataKey();
      try {
        activeDbInstance.close();
      } catch {
        // Ignorar
      }
    }
    if (!defaultDbInstance.isOpen()) {
      defaultDbInstance = new FarmBoviLocalDB(DEFAULT_LOCAL_DB_NAME);
    }
    activeDbInstance = defaultDbInstance;
    activeUserId = null;
    databaseLocked = false;
    return defaultDbInstance;
  }
};

/**
 * Proxy transparente sobre la instancia activa de `FarmBoviLocalDB`.
 * Todos los repositorios existentes operan automáticamente sobre la base
 * aislada del usuario activo y respetan el bloqueo de sesión local.
 */
export const db: FarmBoviLocalDB = new Proxy(defaultDbInstance, {
  get(_target, prop) {
    const current = getActiveDbOrThrow();
    const value = Reflect.get(current, prop, current) as unknown;
    return typeof value === 'function' ? value.bind(current) : value;
  },
  set(_target, prop, value) {
    const current = getActiveDbOrThrow();
    return Reflect.set(current, prop, value, current);
  }
});

export const StorageManager = {
  async getStorageEstimate(): Promise<{ usage?: number; quota?: number; percentage?: number }> {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
      try {
        const estimate = await navigator.storage.estimate();
        const usage = estimate.usage;
        const quota = estimate.quota;
        const percentage = usage && quota ? Math.round((usage / quota) * 100) : undefined;
        return { usage, quota, percentage };
      } catch (error) {
        console.warn('Error al calcular la estimación de almacenamiento:', error);
      }
    }
    return {};
  },

  async requestPersistentStorage(): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
      try {
        return await navigator.storage.persist();
      } catch (error) {
        console.warn('No se pudo conceder almacenamiento persistente:', error);
      }
    }
    return false;
  },

  async checkIsPersisted(): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persisted) {
      try {
        return await navigator.storage.persisted();
      } catch (error) {
        console.warn('Error al verificar el estado de persistencia:', error);
      }
    }
    return false;
  }
};
