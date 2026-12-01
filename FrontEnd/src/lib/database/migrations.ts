import type Dexie from 'dexie';
import { generateUuid } from '../uuid';
import { classifyStoredWeighing } from './weighing-origin';
import type {
  LocalCattle,
  LocalMedia,
  LocalOutboxQueue,
  LocalSyncCheckpoint,
  LocalSyncMetadata,
  LocalWeighing,
  OutboxOperationState,
  OutboxOperationType,
  SyncEntityName,
  WeighingJobState
} from './schema';

export function computeStableNegativeId(uuid: string): number {
  let hash = 0;
  for (let i = 0; i < uuid.length; i++) {
    const char = uuid.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0;
  }
  const positive = Math.abs(hash) || 1;
  return -positive;
}

export function migrateLegacyOutboxStateV7(
  rawState: unknown,
  context?: {
    ultimoError?: string | null;
    proximoIntento?: string | null;
    intentos?: number;
  }
): OutboxOperationState {
  const current = typeof rawState === 'string' ? rawState : 'pending';
  const lastErr = typeof context?.ultimoError === 'string' ? context.ultimoError : '';
  const hasRetrySchedule =
    typeof context?.proximoIntento === 'string' && context.proximoIntento.trim().length > 0;
  const attempts =
    typeof context?.intentos === 'number' && Number.isFinite(context.intentos)
      ? context.intentos
      : 0;

  switch (current) {
    case 'pendiente':
    case 'pending':
      return 'pending';
    case 'en_proceso':
      // Si quedó en proceso tras cierre inesperado antes de v7, el servidor pudo haberla aplicado: reconciliar primero
      return 'unknown_result';
    case 'processing':
      return 'processing';
    case 'confirmado':
    case 'confirmed':
    case 'synced':
      return 'confirmed';
    case 'conflicto':
    case 'conflict':
      return 'conflict';
    case 'retryable':
      return 'retryable';
    case 'unknown_result':
      return 'unknown_result';
    case 'failed':
      return 'failed';
    case 'fallido': {
      const isExplicitValidationError = /^Validaci[oó]n rechazada:/i.test(lastErr);
      if (isExplicitValidationError) {
        return 'failed';
      }
      if (hasRetrySchedule && attempts < 8) {
        return 'retryable';
      }
      if (attempts > 0) {
        // Fallo de transporte/servidor agotado antes de existir reconciliación: verificar contra servidor primero
        return 'unknown_result';
      }
      return 'failed';
    }
    default:
      return 'pending';
  }
}

function normalizeLegacyOperationType(rawOp: unknown): OutboxOperationType {
  if (rawOp === 'CREATE' || rawOp === 'UPDATE' || rawOp === 'DELETE') {
    return rawOp;
  }
  return 'UPDATE';
}

function normalizeLegacyWeighingJobState(rawState: unknown): WeighingJobState {
  switch (rawState) {
    case 'pendiente_de_analisis':
    case 'pendiente_envio':
      return 'pendiente_de_analisis';
    case 'enviando_analisis':
    case 'enviado_procesando':
      return 'enviando_analisis';
    case 'pendiente_de_revision':
      return 'pendiente_de_revision';
    case 'confirmado':
    case 'completado':
      return 'confirmado';
    case 'cuota_excedida':
      return 'cuota_excedida';
    case 'error_analisis':
    case 'fallido':
      return 'error_analisis';
    case 'cancelado':
      return 'cancelado';
    default:
      return 'pendiente_de_analisis';
  }
}

export function configureMigrations(db: Dexie): void {
  db.version(1).stores({
    cattle: 'id, remoteId, ranchId, areteSiniiga, loteId, syncStatus, updatedAt, createdAt',
    weighings: 'id, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
    healthRecords: 'id, remoteId, ranchId, cattleId, tipo, fecha, syncStatus, updatedAt',
    feedingRecords: 'id, remoteId, ranchId, lotId, fecha, syncStatus, updatedAt',
    reproductionRecords: 'id, remoteId, ranchId, cattleId, evento, fecha, syncStatus, updatedAt',
    lots: 'id, remoteId, ranchId, nombre, syncStatus, updatedAt',
    movements: 'id, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
    genealogy: 'id, remoteId, ranchId, cattleId, padreId, madreId, syncStatus, updatedAt',
    alerts: 'id, remoteId, ranchId, tipo, prioridad, leida, fecha, syncStatus',
    media: 'id, remoteId, ranchId, cattleId, tipo, syncStatus, updatedAt',
    outbox: 'id, entity, entityId, operation, status, createdAt',
    syncMetadata: 'entityName'
  });

  db.version(2)
    .stores({
      cattle: 'id, localNumericId, remoteId, ranchId, areteSiniiga, loteId, syncStatus, updatedAt, createdAt',
      weighings: 'id, localNumericId, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
      healthRecords: 'id, localNumericId, remoteId, ranchId, cattleId, tipo, fecha, syncStatus, updatedAt',
      feedingRecords: 'id, localNumericId, remoteId, ranchId, lotId, fecha, syncStatus, updatedAt',
      reproductionRecords: 'id, localNumericId, remoteId, ranchId, cattleId, evento, fecha, syncStatus, updatedAt',
      lots: 'id, localNumericId, remoteId, ranchId, nombre, syncStatus, updatedAt',
      movements: 'id, localNumericId, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
      genealogy: 'id, localNumericId, remoteId, ranchId, cattleId, padreId, madreId, syncStatus, updatedAt',
      alerts: 'id, localNumericId, remoteId, ranchId, tipo, prioridad, leida, fecha, syncStatus',
      media: 'id, remoteId, ranchId, cattleId, idEntidadRelacionada, tipo, estadoArchivo, idOperacionSubida, fechaCaptura, syncStatus, updatedAt',
      weighingAnalysisJobs: 'idTrabajo, idMedia, idBovino, ranchId, idOperacion, estado, fechaCreacion, actualizadoEn',
      outbox: 'id, &idOperacion, entidad, idEntidad, tipoOperacion, estado, fechaCreacion, proximoIntento',
      syncConflicts: 'idConflicto, idOperacion, entidad, idEntidad, tipoConflicto, estadoResolucion, fechaDeteccion',
      syncCheckpoints: 'entidad, cursorOpaco, actualizadoEn',
      syncMetadata: 'entityName'
    })
    .upgrade(async (tx) => {
      const now = new Date().toISOString();

      const cattleTable = tx.table<LocalCattle, string>('cattle');
      await cattleTable.toCollection().modify((record) => {
        if (typeof record.localNumericId !== 'number') {
          record.localNumericId = computeStableNegativeId(record.id);
        }
        if (record.serverVersion === undefined) {
          record.serverVersion = null;
        }
      });

      const outboxTable = tx.table<Record<string, unknown>, string>('outbox');
      await outboxTable.toCollection().modify((raw) => {
        const legacyId = typeof raw.id === 'string' && raw.id.length > 0
          ? raw.id
          : generateUuid();
        const permanentUuid = typeof raw.idOperacion === 'string' && raw.idOperacion.length > 0
          ? raw.idOperacion
          : legacyId;

        const normalized: LocalOutboxQueue = {
          id: permanentUuid,
          idOperacion: permanentUuid,
          entidad: ((raw.entidad || raw.entity || 'cattle') as SyncEntityName),
          idEntidad: String(raw.idEntidad || raw.entityId || ''),
          tipoOperacion: normalizeLegacyOperationType(raw.tipoOperacion || raw.operation),
          versionBase: (raw.versionBase as number | string | null | undefined) ?? null,
          payload: raw.payload ?? null,
          estado: migrateLegacyOutboxStateV7(raw.estado || raw.status),
          fechaCreacion: String(raw.fechaCreacion || raw.createdAt || now),
          intentos: typeof raw.intentos === 'number'
            ? raw.intentos
            : (typeof raw.attempts === 'number' ? raw.attempts : 0),
          ultimoError: (raw.ultimoError ?? raw.lastError ?? null) as string | null,
          proximoIntento: (raw.proximoIntento ?? null) as string | null
        };

        Object.assign(raw, normalized);
      });

      const mediaTable = tx.table<Record<string, unknown>, string>('media');
      await mediaTable.toCollection().modify((raw) => {
        const blob = raw.blobData instanceof Blob ? raw.blobData : undefined;
        const created = String(raw.createdAt || now);

        const updates: Partial<LocalMedia> = {
          entidadRelacionada: (raw.entidadRelacionada as LocalMedia['entidadRelacionada']) || 'cattle',
          idEntidadRelacionada: (raw.idEntidadRelacionada as string | undefined) || (raw.cattleId as string | undefined),
          nombreArchivo: String(raw.nombreArchivo || `captura-${String(raw.id || generateUuid())}.jpg`),
          mimeType: String(raw.mimeType || blob?.type || 'application/octet-stream'),
          tamanoBytes: typeof raw.tamanoBytes === 'number' ? raw.tamanoBytes : (blob?.size ?? 0),
          estadoArchivo: (raw.estadoArchivo as LocalMedia['estadoArchivo']) || (raw.syncStatus === 'synced' ? 'subido' : 'pendiente_subida'),
          intentosSubida: typeof raw.intentosSubida === 'number' ? raw.intentosSubida : 0,
          ultimoErrorSubida: (raw.ultimoErrorSubida as string | null | undefined) ?? null,
          fechaCaptura: String(raw.fechaCaptura || created)
        };

        Object.assign(raw, updates);
      });

      const metaTable = tx.table<LocalSyncMetadata, string>('syncMetadata');
      const checkpointTable = tx.table<LocalSyncCheckpoint, SyncEntityName>('syncCheckpoints');
      const existingMetas = await metaTable.toArray();

      for (const meta of existingMetas) {
        const entity = meta.entityName as SyncEntityName;
        const alreadyExists = await checkpointTable.get(entity);
        if (!alreadyExists) {
          await checkpointTable.put({
            entidad: entity,
            cursorOpaco: null,
            ultimaFechaServidor: meta.lastSyncedAt ?? null,
            actualizadoEn: now
          });
        }
      }
    });

  // Versión 3: Estados explícitos de análisis diferido BoviScale y vínculo idempotente con pesajes
  db.version(3)
    .stores({
      cattle: 'id, localNumericId, remoteId, ranchId, areteSiniiga, loteId, syncStatus, updatedAt, createdAt',
      weighings: 'id, localNumericId, remoteId, ranchId, cattleId, sourceAnalysisJobId, fecha, syncStatus, updatedAt',
      healthRecords: 'id, localNumericId, remoteId, ranchId, cattleId, tipo, fecha, syncStatus, updatedAt',
      feedingRecords: 'id, localNumericId, remoteId, ranchId, lotId, fecha, syncStatus, updatedAt',
      reproductionRecords: 'id, localNumericId, remoteId, ranchId, cattleId, evento, fecha, syncStatus, updatedAt',
      lots: 'id, localNumericId, remoteId, ranchId, nombre, syncStatus, updatedAt',
      movements: 'id, localNumericId, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
      genealogy: 'id, localNumericId, remoteId, ranchId, cattleId, padreId, madreId, syncStatus, updatedAt',
      alerts: 'id, localNumericId, remoteId, ranchId, tipo, prioridad, leida, fecha, syncStatus',
      media: 'id, remoteId, ranchId, cattleId, idEntidadRelacionada, tipo, estadoArchivo, idOperacionSubida, fechaCaptura, syncStatus, updatedAt',
      weighingAnalysisJobs: 'idTrabajo, idMedia, idBovino, ranchId, idPesajeConfirmado, estado, proximoIntento, fechaCreacion, actualizadoEn',
      outbox: 'id, &idOperacion, entidad, idEntidad, tipoOperacion, estado, fechaCreacion, proximoIntento',
      syncConflicts: 'idConflicto, idOperacion, entidad, idEntidad, tipoConflicto, estadoResolucion, fechaDeteccion',
      syncCheckpoints: 'entidad, cursorOpaco, actualizadoEn',
      syncMetadata: 'entityName'
    })
    .upgrade(async (tx) => {
      const jobsTable = tx.table<Record<string, unknown>, string>('weighingAnalysisJobs');
      await jobsTable.toCollection().modify((raw) => {
        raw.estado = normalizeLegacyWeighingJobState(raw.estado);
        if (raw.proximoIntento === undefined) raw.proximoIntento = null;
        if (raw.codigoErrorHttp === undefined) raw.codigoErrorHttp = null;
        if (raw.pesoConfirmadoKg === undefined) raw.pesoConfirmadoKg = null;
        if (raw.idPesajeConfirmado === undefined) raw.idPesajeConfirmado = null;
      });
    });

  // Versión 4: Tabla local de ranchos y campos reales del contrato Backend para Animal y Lote
  db.version(4)
    .stores({
      ranches: 'id, localNumericId, remoteId, nombre, estado, syncStatus, updatedAt',
      cattle:
        'id, localNumericId, remoteId, ranchId, arete, areteSiniiga, loteId, estado, syncStatus, updatedAt, createdAt',
      weighings:
        'id, localNumericId, remoteId, ranchId, cattleId, sourceAnalysisJobId, fecha, syncStatus, updatedAt',
      healthRecords: 'id, localNumericId, remoteId, ranchId, cattleId, tipo, fecha, syncStatus, updatedAt',
      feedingRecords: 'id, localNumericId, remoteId, ranchId, lotId, fecha, syncStatus, updatedAt',
      reproductionRecords: 'id, localNumericId, remoteId, ranchId, cattleId, evento, fecha, syncStatus, updatedAt',
      lots: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
      movements: 'id, localNumericId, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
      genealogy: 'id, localNumericId, remoteId, ranchId, cattleId, padreId, madreId, syncStatus, updatedAt',
      alerts: 'id, localNumericId, remoteId, ranchId, tipo, prioridad, leida, fecha, syncStatus',
      media:
        'id, remoteId, ranchId, cattleId, idEntidadRelacionada, tipo, estadoArchivo, idOperacionSubida, fechaCaptura, syncStatus, updatedAt',
      weighingAnalysisJobs:
        'idTrabajo, idMedia, idBovino, ranchId, idPesajeConfirmado, estado, proximoIntento, fechaCreacion, actualizadoEn',
      outbox: 'id, &idOperacion, entidad, idEntidad, tipoOperacion, estado, fechaCreacion, proximoIntento',
      syncConflicts: 'idConflicto, idOperacion, entidad, idEntidad, tipoConflicto, estadoResolucion, fechaDeteccion',
      syncCheckpoints: 'entidad, cursorOpaco, actualizadoEn',
      syncMetadata: 'entityName'
    })
    .upgrade(async (tx) => {
      const todayIso = new Date().toISOString().slice(0, 10);
      const cattleTable = tx.table<Record<string, unknown>, string>('cattle');
      await cattleTable.toCollection().modify((raw) => {
        const arete =
          typeof raw.arete === 'string' && raw.arete.trim().length > 0
            ? raw.arete.trim()
            : typeof raw.areteSiniiga === 'string'
              ? raw.areteSiniiga.trim()
              : '';
        const sexo =
          typeof raw.sexo === 'string' && raw.sexo.trim().length > 0
            ? raw.sexo.trim()
            : typeof raw.gender === 'string' && raw.gender.trim().length > 0
              ? raw.gender.trim()
              : 'Hembra';

        raw.arete = arete;
        raw.areteSiniiga = arete;
        raw.sexo = sexo;
        raw.gender = sexo;
        if (typeof raw.fechaIngreso !== 'string' || raw.fechaIngreso.trim().length === 0) {
          const created = typeof raw.createdAt === 'string' ? raw.createdAt.slice(0, 10) : todayIso;
          raw.fechaIngreso = created;
        }
        if (typeof raw.procedencia !== 'string' || raw.procedencia.trim().length === 0) {
          raw.procedencia = 'Propio';
        }
        if (typeof raw.estado !== 'string' || raw.estado.trim().length === 0) {
          raw.estado = 'Activo';
        }
        if (raw.fechaSalida === undefined) {
          raw.fechaSalida = null;
        }
        if (raw.observaciones === undefined) {
          raw.observaciones = null;
        }
      });

      const lotsTable = tx.table<Record<string, unknown>, string>('lots');
      await lotsTable.toCollection().modify((raw) => {
        if (typeof raw.estado !== 'string' || raw.estado.trim().length === 0) {
          raw.estado = 'Activo';
        }
      });
    });

  // v5: Incorpora almacén dedicado `treatments` alineado al contrato real `Tratamiento` (1:N con EventoSanitario)
  db.version(5).stores({
    ranches: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
    cattle:
      'id, localNumericId, remoteId, ranchId, arete, areteSiniiga, loteId, estado, syncStatus, updatedAt, createdAt',
    weighings:
      'id, localNumericId, remoteId, ranchId, cattleId, sourceAnalysisJobId, fecha, syncStatus, updatedAt',
    healthRecords: 'id, localNumericId, remoteId, ranchId, cattleId, tipo, fecha, syncStatus, updatedAt',
    treatments:
      'id, localNumericId, remoteId, ranchId, eventoSanitarioId, cattleId, estado, fechaInicio, syncStatus, updatedAt',
    feedingRecords: 'id, localNumericId, remoteId, ranchId, lotId, fecha, syncStatus, updatedAt',
    reproductionRecords: 'id, localNumericId, remoteId, ranchId, cattleId, evento, fecha, syncStatus, updatedAt',
    lots: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
    movements: 'id, localNumericId, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
    genealogy: 'id, localNumericId, remoteId, ranchId, cattleId, padreId, madreId, syncStatus, updatedAt',
    alerts: 'id, localNumericId, remoteId, ranchId, tipo, prioridad, leida, fecha, syncStatus',
    media:
      'id, remoteId, ranchId, cattleId, idEntidadRelacionada, tipo, estadoArchivo, idOperacionSubida, fechaCaptura, syncStatus, updatedAt',
    weighingAnalysisJobs:
      'idTrabajo, idMedia, idBovino, ranchId, idPesajeConfirmado, estado, proximoIntento, fechaCreacion, actualizadoEn',
    outbox: 'id, &idOperacion, entidad, idEntidad, tipoOperacion, estado, fechaCreacion, proximoIntento',
    syncConflicts: 'idConflicto, idOperacion, entidad, idEntidad, tipoConflicto, estadoResolucion, fechaDeteccion',
    syncCheckpoints: 'entidad, cursorOpaco, actualizadoEn',
    syncMetadata: 'entityName'
  });

  // v6 (FE-03): Índices relacionales completos (`feedingRecords.cattleId`, `alerts` FK/estado,
  // índice compuesto `[entidad+idEntidad]` en `outbox`), deduplicación por `remoteId` y
  // recuperación de operaciones interrumpidas (`en_proceso` -> `pendiente`).
  db.version(6)
    .stores({
      ranches: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
      cattle:
        'id, localNumericId, remoteId, ranchId, arete, areteSiniiga, loteId, estado, syncStatus, updatedAt, createdAt',
      weighings:
        'id, localNumericId, remoteId, ranchId, cattleId, sourceAnalysisJobId, fecha, syncStatus, updatedAt',
      healthRecords:
        'id, localNumericId, remoteId, ranchId, cattleId, tipo, fecha, syncStatus, updatedAt',
      treatments:
        'id, localNumericId, remoteId, ranchId, eventoSanitarioId, cattleId, estado, fechaInicio, syncStatus, updatedAt',
      feedingRecords:
        'id, localNumericId, remoteId, ranchId, lotId, cattleId, fecha, syncStatus, updatedAt',
      reproductionRecords:
        'id, localNumericId, remoteId, ranchId, cattleId, evento, fecha, syncStatus, updatedAt',
      lots: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
      movements: 'id, localNumericId, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
      genealogy:
        'id, localNumericId, remoteId, ranchId, cattleId, padreId, madreId, syncStatus, updatedAt',
      alerts:
        'id, localNumericId, remoteId, ranchId, cattleId, lotId, treatmentId, tipo, prioridad, estado, leida, fecha, syncStatus, updatedAt',
      media:
        'id, remoteId, ranchId, cattleId, idEntidadRelacionada, tipo, estadoArchivo, idOperacionSubida, fechaCaptura, syncStatus, updatedAt',
      weighingAnalysisJobs:
        'idTrabajo, idMedia, idBovino, ranchId, idPesajeConfirmado, estado, proximoIntento, fechaCreacion, actualizadoEn',
      outbox:
        'id, &idOperacion, entidad, idEntidad, [entidad+idEntidad], tipoOperacion, estado, fechaCreacion, proximoIntento',
      syncConflicts:
        'idConflicto, idOperacion, entidad, idEntidad, tipoConflicto, estadoResolucion, fechaDeteccion',
      syncCheckpoints: 'entidad, cursorOpaco, actualizadoEn',
      syncMetadata: 'entityName'
    })
    .upgrade(async (tx) => {
      // 1. Recuperar operaciones que pudieran haber quedado atascadas en 'en_proceso'
      const outboxTable = tx.table<Record<string, unknown>, string>('outbox');
      await outboxTable.toCollection().modify((raw) => {
        if (raw.estado === 'en_proceso') {
          raw.estado = 'pendiente';
        }
      });

      // 2. Normalizar estado en alertas heredadas
      const alertsTable = tx.table<Record<string, unknown>, string>('alerts');
      await alertsTable.toCollection().modify((raw) => {
        if (typeof raw.estado !== 'string' || raw.estado.trim().length === 0) {
          raw.estado = raw.leida === true ? 'Completado' : 'Pendiente';
        }
      });

      // 3. Deduplicar registros por remoteId (conservando pendientes/conflictos o la versión más reciente)
      const dedupeTables = [
        'ranches',
        'cattle',
        'lots',
        'weighings',
        'healthRecords',
        'treatments',
        'feedingRecords',
        'reproductionRecords',
        'movements',
        'genealogy',
        'alerts'
      ];

      for (const tableName of dedupeTables) {
        const table = tx.table<Record<string, unknown>, string>(tableName);
        const rows = await table.toArray();
        const byRemoteId = new Map<string, Record<string, unknown>[]>();

        for (const row of rows) {
          const remote = row.remoteId;
          if (typeof remote !== 'string' && typeof remote !== 'number') continue;
          const key = String(remote);
          const group = byRemoteId.get(key);
          if (group) {
            group.push(row);
          } else {
            byRemoteId.set(key, [row]);
          }
        }

        for (const group of byRemoteId.values()) {
          if (group.length <= 1) continue;
          group.sort((a, b) => {
            const aPriority = a.syncStatus === 'pending' || a.syncStatus === 'conflict' ? 1 : 0;
            const bPriority = b.syncStatus === 'pending' || b.syncStatus === 'conflict' ? 1 : 0;
            if (aPriority !== bPriority) return bPriority - aPriority;
            const aUpd = typeof a.updatedAt === 'string' ? a.updatedAt : '';
            const bUpd = typeof b.updatedAt === 'string' ? b.updatedAt : '';
            return bUpd.localeCompare(aUpd);
          });
          for (let i = 1; i < group.length; i++) {
            const dupId = group[i].id;
            if (typeof dupId === 'string') {
              await table.delete(dupId);
            }
          }
        }
      }
    });

  // v7 (Reconciliación Transaccional de Operaciones):
  // Migra de forma segura los estados legados en español del Outbox al ciclo de vida canónico
  // de 7 estados (`pending`, `processing`, `confirmed`, `retryable`, `failed`, `conflict`, `unknown_result`)
  // e inicializa campos de trazabilidad de envío y reconciliación sin perder operaciones.
  db.version(7)
    .stores({
      ranches: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
      cattle:
        'id, localNumericId, remoteId, ranchId, arete, areteSiniiga, loteId, estado, syncStatus, updatedAt, createdAt',
      weighings:
        'id, localNumericId, remoteId, ranchId, cattleId, sourceAnalysisJobId, fecha, syncStatus, updatedAt',
      healthRecords:
        'id, localNumericId, remoteId, ranchId, cattleId, tipo, fecha, syncStatus, updatedAt',
      treatments:
        'id, localNumericId, remoteId, ranchId, eventoSanitarioId, cattleId, estado, fechaInicio, syncStatus, updatedAt',
      feedingRecords:
        'id, localNumericId, remoteId, ranchId, lotId, cattleId, fecha, syncStatus, updatedAt',
      reproductionRecords:
        'id, localNumericId, remoteId, ranchId, cattleId, evento, fecha, syncStatus, updatedAt',
      lots: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
      movements: 'id, localNumericId, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
      genealogy:
        'id, localNumericId, remoteId, ranchId, cattleId, padreId, madreId, syncStatus, updatedAt',
      alerts:
        'id, localNumericId, remoteId, ranchId, cattleId, lotId, treatmentId, tipo, prioridad, estado, leida, fecha, syncStatus, updatedAt',
      media:
        'id, remoteId, ranchId, cattleId, idEntidadRelacionada, tipo, estadoArchivo, idOperacionSubida, fechaCaptura, syncStatus, updatedAt',
      weighingAnalysisJobs:
        'idTrabajo, idMedia, idBovino, ranchId, idPesajeConfirmado, estado, proximoIntento, fechaCreacion, actualizadoEn',
      outbox:
        'id, &idOperacion, entidad, idEntidad, [entidad+idEntidad], tipoOperacion, estado, fechaCreacion, proximoIntento',
      syncConflicts:
        'idConflicto, idOperacion, entidad, idEntidad, tipoConflicto, estadoResolucion, fechaDeteccion',
      syncCheckpoints: 'entidad, cursorOpaco, actualizadoEn',
      syncMetadata: 'entityName'
    })
    .upgrade(async (tx) => {
      const outboxTable = tx.table<Record<string, unknown>, string>('outbox');
      await outboxTable.toCollection().modify((raw) => {
        const current = typeof raw.estado === 'string' ? raw.estado : 'pending';
        const lastErr = typeof raw.ultimoError === 'string' ? raw.ultimoError : '';
        const proximoIntento =
          typeof raw.proximoIntento === 'string' ? raw.proximoIntento : null;
        const attempts = typeof raw.intentos === 'number' && Number.isFinite(raw.intentos) ? raw.intentos : 0;

        const nextState = migrateLegacyOutboxStateV7(current, {
          ultimoError: lastErr,
          proximoIntento,
          intentos: attempts
        });
        raw.estado = nextState;

        if (nextState === 'unknown_result' || nextState === 'failed') {
          raw.proximoIntento = null;
        }

        if (raw.ultimoEnvioEn === undefined) {
          raw.ultimoEnvioEn = attempts > 0 || raw.estado === 'unknown_result' ? (raw.fechaCreacion ?? null) : null;
        }
        if (raw.ultimaReconciliacionEn === undefined) {
          raw.ultimaReconciliacionEn = null;
        }
        if (raw.intentosReconciliacion === undefined) {
          raw.intentosReconciliacion = 0;
        }
      });
    });

  // v8 (Integridad de Almacenamiento Local):
  // - Agrega índice compuesto `[entidad+estado]` e `idRancho` en `outbox` para consultas y aislamiento.
  // - Agrega unicidad `&idOperacion` e índice compuesto `[entidad+idEntidad]` en `syncConflicts`
  //   (deduplicando previamente registros repetidos sin destruir conflictos pendientes).
  // - Agrega índice `checksumSha256` en `media` para deduplicación binaria O(log n).
  // - Repara de forma no destructiva `localNumericId`, `idRancho` y coherencia entidad <-> Outbox.
  db.version(8)
    .stores({
      ranches: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
      cattle:
        'id, localNumericId, remoteId, ranchId, arete, areteSiniiga, loteId, estado, syncStatus, updatedAt, createdAt',
      weighings:
        'id, localNumericId, remoteId, ranchId, cattleId, sourceAnalysisJobId, fecha, syncStatus, updatedAt',
      healthRecords:
        'id, localNumericId, remoteId, ranchId, cattleId, tipo, fecha, syncStatus, updatedAt',
      treatments:
        'id, localNumericId, remoteId, ranchId, eventoSanitarioId, cattleId, estado, fechaInicio, syncStatus, updatedAt',
      feedingRecords:
        'id, localNumericId, remoteId, ranchId, lotId, cattleId, fecha, syncStatus, updatedAt',
      reproductionRecords:
        'id, localNumericId, remoteId, ranchId, cattleId, evento, fecha, syncStatus, updatedAt',
      lots: 'id, localNumericId, remoteId, ranchId, nombre, estado, syncStatus, updatedAt',
      movements: 'id, localNumericId, remoteId, ranchId, cattleId, fecha, syncStatus, updatedAt',
      genealogy:
        'id, localNumericId, remoteId, ranchId, cattleId, padreId, madreId, syncStatus, updatedAt',
      alerts:
        'id, localNumericId, remoteId, ranchId, cattleId, lotId, treatmentId, tipo, prioridad, estado, leida, fecha, syncStatus, updatedAt',
      media:
        'id, remoteId, ranchId, cattleId, idEntidadRelacionada, tipo, estadoArchivo, idOperacionSubida, checksumSha256, fechaCaptura, syncStatus, updatedAt',
      weighingAnalysisJobs:
        'idTrabajo, idMedia, idBovino, ranchId, idPesajeConfirmado, estado, proximoIntento, fechaCreacion, actualizadoEn',
      outbox:
        'id, &idOperacion, entidad, idEntidad, [entidad+idEntidad], [entidad+estado], idRancho, tipoOperacion, estado, fechaCreacion, proximoIntento',
      syncConflicts:
        'idConflicto, idOperacion, entidad, idEntidad, [entidad+idEntidad], tipoConflicto, estadoResolucion, fechaDeteccion',
      syncCheckpoints: 'entidad, cursorOpaco, actualizadoEn',
      syncMetadata: 'entityName'
    })
    .upgrade(async (tx) => {
      // 1. Deduplicar `syncConflicts` por `idOperacion` antes de aplicar índice único `&idOperacion`
      const conflictsTable = tx.table<Record<string, unknown>, string>('syncConflicts');
      const allConflicts = await conflictsTable.toArray();
      const conflictsByOp = new Map<string, Record<string, unknown>[]>();
      for (const c of allConflicts) {
        const opId = typeof c.idOperacion === 'string' ? c.idOperacion : '';
        if (!opId) continue;
        const list = conflictsByOp.get(opId);
        if (list) list.push(c);
        else conflictsByOp.set(opId, [c]);
      }
      for (const group of conflictsByOp.values()) {
        if (group.length <= 1) continue;
        group.sort((a, b) => {
          const aPend = a.estadoResolucion === 'pendiente' ? 1 : 0;
          const bPend = b.estadoResolucion === 'pendiente' ? 1 : 0;
          if (aPend !== bPend) return bPend - aPend;
          const aDate = typeof a.fechaDeteccion === 'string' ? a.fechaDeteccion : '';
          const bDate = typeof b.fechaDeteccion === 'string' ? b.fechaDeteccion : '';
          return bDate.localeCompare(aDate);
        });
        for (let i = 1; i < group.length; i++) {
          const dupKey = group[i].idConflicto;
          if (typeof dupKey === 'string') {
            await conflictsTable.delete(dupKey);
          }
        }
      }

      // 2. Garantizar `localNumericId` estable en todas las tablas de entidades de negocio
      const entityTables = [
        'ranches',
        'cattle',
        'weighings',
        'healthRecords',
        'treatments',
        'feedingRecords',
        'reproductionRecords',
        'lots',
        'movements',
        'genealogy',
        'alerts'
      ];
      for (const tableName of entityTables) {
        const table = tx.table<Record<string, unknown>, string>(tableName);
        await table.toCollection().modify((row) => {
          if (
            typeof row.id === 'string' &&
            (typeof row.localNumericId !== 'number' || !Number.isFinite(row.localNumericId))
          ) {
            row.localNumericId = computeStableNegativeId(row.id);
          }
        });
      }

      // 3. Normalizar metadatos faltantes en `outbox` sin eliminar jamás operaciones no confirmadas
      const outboxTable = tx.table<Record<string, unknown>, string>('outbox');
      await outboxTable.toCollection().modify((raw) => {
        if (raw.idRancho === undefined) {
          const payload =
            raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
              ? (raw.payload as Record<string, unknown>)
              : null;
          const candidateRanch = payload?.idRancho ?? payload?.ranchId;
          raw.idRancho = typeof candidateRanch === 'string' && candidateRanch.trim() ? candidateRanch.trim() : null;
        }
        if (raw.requiereIntervencion === undefined) {
          raw.requiereIntervencion = raw.estado === 'conflict' || raw.estado === 'failed';
        }
        if (raw.reintentosAgotados === undefined) {
          raw.reintentosAgotados = false;
        }
      });
    });

  db.version(10).stores({}).upgrade(async (tx) => {
    await tx.table<LocalWeighing, string>('weighings').toCollection().modify((row) => {
      const amount = classifyStoredWeighing(row, row.origenPesaje, row.fuenteBascula, row.observaciones);
      delete row.peso;
      delete row.pesoEstimadoKg;
      delete row.pesoOrigenNoConfirmadoKg;
      Object.assign(row, amount);
    });
  });

  db.version(11).stores({
    pastures: 'id, localNumericId, remoteId, ranchId, estado, syncStatus, updatedAt',
    cattle: 'id, localNumericId, remoteId, ranchId, arete, areteSiniiga, loteId, potreroId, estado, syncStatus, updatedAt, createdAt'
  });
}
