import type { Table, UpdateSpec } from 'dexie';
import { generateUuid, isValidUuid } from '../../uuid';
import { DatabaseManager, db } from '../db';
import type {
  BaseLocalEntity,
  LocalOutboxQueue,
  LocalSyncConflict,
  OutboxOperationState,
  OutboxOperationType,
  SyncEntityName,
  SyncErrorCategory
} from '../schema';

export interface CreateOutboxOperationInput {
  idOperacion?: string;
  entidad: SyncEntityName;
  idEntidad: string;
  tipoOperacion: OutboxOperationType;
  versionBase?: number | string | null;
  payload: unknown;
  idUsuario?: string | null;
  idRancho?: string | null;
  idDispositivo?: string | null;
}

export interface MarkConflictInput {
  idOperacion: string;
  remoteId?: string | number | null;
  versionServidor?: number | string | null;
  estadoServidor?: Record<string, unknown> | null;
  mensaje?: string;
}

export const MAX_TRANSIENT_PUSH_RETRIES = 8;
export const MAX_PUSH_RETRY_ATTEMPTS = MAX_TRANSIENT_PUSH_RETRIES;
export const MAX_RECONCILE_POLL_ATTEMPTS = 8;

const OUTBOX_DEVICE_KEY = 'farmbovi_device_id';
let fallbackOutboxDeviceId: string | null = null;

function resolveOutboxDeviceId(): string {
  if (typeof window !== 'undefined') {
    try {
      const existing = window.localStorage.getItem(OUTBOX_DEVICE_KEY);
      if (existing && /^[A-Za-z0-9._:@-]{3,120}$/.test(existing)) {
        return existing;
      }
      const generated = `pwa-web-${generateUuid()}`;
      window.localStorage.setItem(OUTBOX_DEVICE_KEY, generated);
      return generated;
    } catch {
      // Fallback en memoria si localStorage no está disponible
    }
  }
  if (!fallbackOutboxDeviceId) {
    fallbackOutboxDeviceId = `pwa-web-${generateUuid()}`;
  }
  return fallbackOutboxDeviceId;
}

function resolveOutboxOwnerUserId(): string | null {
  const activeDbUser = DatabaseManager.getActiveUserId();
  if (activeDbUser) return activeDbUser;
  if (typeof window === 'undefined') return null;
  const candidates: Array<string | null> = [];
  try {
    if (window.sessionStorage) {
      candidates.push(window.sessionStorage.getItem('farmbovi_session_user'));
    }
  } catch {
    // Ignorar si sessionStorage no es accesible
  }
  try {
    if (window.localStorage) {
      candidates.push(window.localStorage.getItem('farmbovi_session_meta'));
    }
  } catch {
    // Ignorar si localStorage no es accesible
  }
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { idUsuario?: unknown };
      if (typeof parsed.idUsuario === 'string' && parsed.idUsuario.trim().length > 0) {
        return parsed.idUsuario.trim();
      }
    } catch {
      // Ignorar JSON malformado
    }
  }
  return null;
}

function extractRanchIdFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const rec = payload as Record<string, unknown>;
  const candidate = rec.idRancho ?? rec.ranchId;
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;
}

function getEntityTable(entidad: SyncEntityName): Table<BaseLocalEntity, string> | null {
  switch (entidad) {
    case 'ranches':
      return db.ranches;
    case 'cattle':
      return db.cattle;
    case 'weighings':
      return db.weighings;
    case 'healthRecords':
      return db.healthRecords;
    case 'treatments':
      return db.treatments;
    case 'feedingRecords':
      return db.feedingRecords;
    case 'reproductionRecords':
      return db.reproductionRecords;
    case 'lots':
      return db.lots;
    case 'movements':
      return db.movements;
    case 'genealogy':
      return db.genealogy;
    case 'alerts':
      return db.alerts;
    case 'media':
      return db.media;
    default:
      return null;
  }
}

function toRecordObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { valor: value };
}

export function isActivePendingOutboxState(estado: OutboxOperationState): boolean {
  return (
    estado === 'pending' ||
    estado === 'processing' ||
    estado === 'retryable' ||
    estado === 'unknown_result'
  );
}

export function resolveEntitySyncStatusFromRemainingOps(
  remainingOps: readonly LocalOutboxQueue[]
): BaseLocalEntity['syncStatus'] {
  if (remainingOps.some((s) => s.estado === 'conflict')) {
    return 'conflict';
  }
  if (remainingOps.some((s) => s.estado === 'failed')) {
    return 'error';
  }
  if (remainingOps.some((s) => isActivePendingOutboxState(s.estado))) {
    return 'pending';
  }
  return 'synced';
}

export const OutboxRepository = {
  createOperationRecord(input: CreateOutboxOperationInput): LocalOutboxQueue {
    const permanentOperationId =
      input.idOperacion && isValidUuid(input.idOperacion) ? input.idOperacion : generateUuid();
    return {
      id: permanentOperationId,
      idOperacion: permanentOperationId,
      entidad: input.entidad,
      idEntidad: input.idEntidad,
      tipoOperacion: input.tipoOperacion,
      versionBase: input.versionBase ?? null,
      payload: input.payload,
      idDispositivo: input.idDispositivo ?? resolveOutboxDeviceId(),
      idUsuario: input.idUsuario !== undefined ? input.idUsuario : resolveOutboxOwnerUserId(),
      idRancho: input.idRancho ?? extractRanchIdFromPayload(input.payload),
      estado: 'pending',
      fechaCreacion: new Date().toISOString(),
      intentos: 0,
      ultimoError: null,
      proximoIntento: null,
      ultimoEnvioEn: null,
      ultimaReconciliacionEn: null,
      intentosReconciliacion: 0
    };
  },

  async enqueue(input: CreateOutboxOperationInput): Promise<LocalOutboxQueue> {
    const operation = this.createOperationRecord(input);
    await db.outbox.put(operation);
    return operation;
  },

  async getByOperationId(idOperacion: string): Promise<LocalOutboxQueue | undefined> {
    return await db.outbox.get(idOperacion);
  },

  async getAll(): Promise<LocalOutboxQueue[]> {
    return await db.outbox.orderBy('fechaCreacion').toArray();
  },

  async getUnconfirmedOrdered(): Promise<LocalOutboxQueue[]> {
    const all = await db.outbox.orderBy('fechaCreacion').toArray();
    return all.filter((op) => op.estado !== 'confirmed');
  },

  async getAllNonConfirmed(): Promise<LocalOutboxQueue[]> {
    return await this.getUnconfirmedOrdered();
  },

  async getReconcilableOperations(
    nowIso: string = new Date().toISOString(),
    ignoreBackoff = false
  ): Promise<LocalOutboxQueue[]> {
    const unconfirmed = await this.getUnconfirmedOrdered();
    return unconfirmed.filter((op) => {
      if (op.estado !== 'unknown_result') return false;
      if (ignoreBackoff) return true;
      // Si agotó el sondeo automático de fondo, no hacer polling infinito;
      // se reconcilia al reconectar (`ignoreBackoff: true`) o por acción explícita.
      if (op.reintentosAgotados) return false;
      if (op.proximoIntento === null) return true;
      return op.proximoIntento <= nowIso;
    });
  },

  async getDispatchableOperations(
    nowIso: string = new Date().toISOString()
  ): Promise<LocalOutboxQueue[]> {
    const unconfirmed = await this.getUnconfirmedOrdered();
    return unconfirmed.filter((op) => {
      if (op.estado === 'pending') {
        return true;
      }
      if (
        op.estado === 'retryable' &&
        (op.proximoIntento === null || op.proximoIntento <= nowIso) &&
        op.intentos < MAX_PUSH_RETRY_ATTEMPTS
      ) {
        return true;
      }
      return false;
    });
  },

  async getByEntity(entidad: SyncEntityName, idEntidad: string): Promise<LocalOutboxQueue[]> {
    const ops = await db.outbox
      .where('[entidad+idEntidad]')
      .equals([entidad, idEntidad])
      .toArray();
    return ops.sort((a, b) => a.fechaCreacion.localeCompare(b.fechaCreacion));
  },

  async getPendingByEntity(entidad: SyncEntityName, idEntidad: string): Promise<LocalOutboxQueue[]> {
    const ops = await db.outbox
      .where('[entidad+idEntidad]')
      .equals([entidad, idEntidad])
      .filter((op) => op.estado !== 'confirmed')
      .toArray();
    return ops.sort((a, b) => a.fechaCreacion.localeCompare(b.fechaCreacion));
  },

  /**
   * Recupera operaciones atascadas en `processing` tras un cierre abrupto o recarga.
   * Si la operación ya tenía `ultimoEnvioEn` (o `intentos > 0`), pasa a `unknown_result`
   * para consultar primero al servidor (`GET /api/sync/operaciones/{idOperacion}`) antes de reenviar.
   */
  async recoverInterruptedOperations(activeInFlightIds: ReadonlySet<string>): Promise<number> {
    const stuckOps = await db.outbox.where('estado').equals('processing').toArray();
    let recovered = 0;

    for (const op of stuckOps) {
      if (!activeInFlightIds.has(op.idOperacion)) {
        const mayHaveBeenSent = Boolean(op.ultimoEnvioEn) || op.intentos > 0;
        await db.outbox.update(op.idOperacion, {
          estado: mayHaveBeenSent ? 'unknown_result' : 'pending',
          proximoIntento: null,
          ultimoError: mayHaveBeenSent
            ? op.ultimoError ||
              'La aplicación se cerró tras iniciar el envío. Pendiente de verificación idempotente con el servidor.'
            : op.ultimoError
        });
        recovered++;
      }
    }

    return recovered;
  },

  async markInProgress(idOperacion: string): Promise<LocalOutboxQueue | null> {
    return await db.transaction('rw', [db.outbox], async () => {
      const current = await db.outbox.get(idOperacion);
      if (!current) return null;
      if (
        current.estado === 'confirmed' ||
        current.estado === 'processing' ||
        current.estado === 'conflict' ||
        current.estado === 'failed' ||
        current.estado === 'unknown_result'
      ) {
        return null;
      }

      const now = new Date().toISOString();
      const updated: LocalOutboxQueue = {
        ...current,
        estado: 'processing',
        ultimoEnvioEn: now
      };
      await db.outbox.put(updated);
      return updated;
    });
  },

  /**
   * Confirma atómicamente una operación (vía Push, Reconciliación GET o Pull correlacionado),
   * actualiza la entidad local (`remoteId`, `serverVersion`, `syncStatus`, `deletedAt` si aplica),
   * resuelve conflictos obsoletos vinculados y encadena `versionBase` en operaciones locales posteriores.
   */
  async markConfirmed(params: {
    idOperacion: string;
    remoteId?: string | number | null;
    versionServidor?: number | string | null;
    eliminado?: boolean;
    aplicadoEn?: string | null;
  }): Promise<void> {
    const existingOp = await db.outbox.get(params.idOperacion);
    if (!existingOp) return;

    const targetTable = getEntityTable(existingOp.entidad);
    const tables = targetTable
      ? [db.outbox, db.syncConflicts, targetTable]
      : [db.outbox, db.syncConflicts];

    await db.transaction('rw', tables, async () => {
      const currentOp = await db.outbox.get(params.idOperacion);
      if (!currentOp) return;

      const confirmedAt = params.aplicadoEn ?? new Date().toISOString();

      await db.outbox.update(params.idOperacion, {
        estado: 'confirmed',
        ultimoError: null,
        proximoIntento: null,
        ultimaReconciliacionEn: confirmedAt,
        categoriaError: null,
        ultimoCodigoHttp: null,
        erroresValidacion: null,
        requiereIntervencion: false,
        reintentosAgotados: false
      });

      // Cerrar cualquier conflicto obsoleto ligado al mismo idOperacion
      const linkedConflicts = await db.syncConflicts
        .where('idOperacion')
        .equals(params.idOperacion)
        .toArray();
      for (const c of linkedConflicts) {
        if (c.estadoResolucion === 'pendiente') {
          await db.syncConflicts.update(c.idConflicto, {
            estadoResolucion: 'resuelto_servidor',
            fechaResolucion: confirmedAt,
            notasResolucion: 'Reconciliado automáticamente: el servidor confirmó esta operación.'
          });
        }
      }

      if (!targetTable) return;

      const entity = await targetTable.get(currentOp.idEntidad);

      const siblingOps = await db.outbox
        .where('[entidad+idEntidad]')
        .equals([currentOp.entidad, currentOp.idEntidad])
        .filter((s) => s.idOperacion !== params.idOperacion && s.estado !== 'confirmed')
        .toArray();

      // Encadenar versionBase en operaciones locales posteriores sobre la misma entidad
      // cuando dependían de la misma versión base de la operación recién confirmada
      if (params.versionServidor !== undefined && params.versionServidor !== null) {
        const previousBase = currentOp.versionBase;
        for (const sibling of siblingOps) {
          const matchesPreviousChain =
            (previousBase === null && sibling.versionBase === null) ||
            (previousBase !== null &&
              sibling.versionBase !== null &&
              String(sibling.versionBase) === String(previousBase));
          if (
            matchesPreviousChain &&
            (sibling.estado === 'pending' ||
              sibling.estado === 'retryable' ||
              sibling.estado === 'unknown_result')
          ) {
            await db.outbox.update(sibling.idOperacion, {
              versionBase: params.versionServidor
            });
          }
        }
      }

      if (!entity) return;

      const nextSyncStatus = resolveEntitySyncStatusFromRemainingOps(siblingOps);

      const nextRemoteId =
        params.remoteId !== undefined && params.remoteId !== null
          ? params.remoteId
          : entity.remoteId;

      const nextServerVersion =
        params.versionServidor !== undefined && params.versionServidor !== null
          ? params.versionServidor
          : entity.serverVersion;

      const entityPatch: Partial<BaseLocalEntity> = {
        remoteId: nextRemoteId,
        serverVersion: nextServerVersion,
        syncStatus: nextSyncStatus
      };

      if (params.eliminado === true || currentOp.tipoOperacion === 'DELETE') {
        entityPatch.deletedAt = entity.deletedAt ?? confirmedAt;
      }

      await targetTable.update(entity.id, entityPatch as unknown as UpdateSpec<BaseLocalEntity>);
    });
  },

  async markUnknownResult(params: {
    idOperacion: string;
    mensaje: string;
    nextRetryIso: string | null;
    incrementReconcileAttempt?: boolean;
    categoriaError?: SyncErrorCategory | null;
    codigoHttp?: number | null;
  }): Promise<void> {
    await db.transaction('rw', [db.outbox], async () => {
      const currentOp = await db.outbox.get(params.idOperacion);
      if (!currentOp || currentOp.estado === 'confirmed') return;

      const now = new Date().toISOString();
      const nextReconcileAttempts = params.incrementReconcileAttempt
        ? (currentOp.intentosReconciliacion ?? 0) + 1
        : (currentOp.intentosReconciliacion ?? 0);
      const exhausted =
        params.incrementReconcileAttempt === true &&
        nextReconcileAttempts >= MAX_RECONCILE_POLL_ATTEMPTS;

      await db.outbox.update(params.idOperacion, {
        estado: 'unknown_result',
        ultimoEnvioEn: currentOp.ultimoEnvioEn ?? now,
        ultimaReconciliacionEn: params.incrementReconcileAttempt
          ? now
          : (currentOp.ultimaReconciliacionEn ?? null),
        intentosReconciliacion: nextReconcileAttempts,
        categoriaError:
          params.categoriaError !== undefined
            ? params.categoriaError
            : (currentOp.categoriaError ?? 'UNKNOWN'),
        ultimoCodigoHttp:
          params.codigoHttp !== undefined ? params.codigoHttp : (currentOp.ultimoCodigoHttp ?? null),
        ultimoError: exhausted
          ? `${params.mensaje} (Sondeos automáticos agotados: ${nextReconcileAttempts}/${MAX_RECONCILE_POLL_ATTEMPTS}. Puedes reconciliar manualmente sin perder tus datos.)`
          : params.mensaje,
        proximoIntento: exhausted ? null : params.nextRetryIso,
        reintentosAgotados: exhausted,
        requiereIntervencion: exhausted
      });
    });
  },

  async markReconciledNotFound(params: {
    idOperacion: string;
    mensaje?: string;
  }): Promise<void> {
    await db.transaction('rw', [db.outbox], async () => {
      const currentOp = await db.outbox.get(params.idOperacion);
      if (!currentOp || currentOp.estado === 'confirmed') return;

      const now = new Date().toISOString();
      await db.outbox.update(params.idOperacion, {
        estado: 'retryable',
        ultimaReconciliacionEn: now,
        ultimoError:
          params.mensaje ??
          'El servidor confirmó que la operación no fue aplicada; programada para reintento seguro con el mismo idOperacion.',
        proximoIntento: null,
        reintentosAgotados: false,
        requiereIntervencion: false
      });
    });
  },

  async markConflict(
    paramsOrId: MarkConflictInput | string,
    mensaje?: string
  ): Promise<LocalSyncConflict | null> {
    const params: MarkConflictInput =
      typeof paramsOrId === 'string'
        ? { idOperacion: paramsOrId, mensaje }
        : paramsOrId;

    const existingOp = await db.outbox.get(params.idOperacion);
    if (!existingOp) return null;

    const targetTable = getEntityTable(existingOp.entidad);
    const tables = targetTable
      ? [db.outbox, db.syncConflicts, targetTable]
      : [db.outbox, db.syncConflicts];

    return await db.transaction('rw', tables, async () => {
      const currentOp = await db.outbox.get(params.idOperacion);
      if (!currentOp) return null;

      const now = new Date().toISOString();
      const updatedOp: LocalOutboxQueue = {
        ...currentOp,
        estado: 'conflict',
        ultimoError: params.mensaje || 'Conflicto de versión con el servidor.',
        proximoIntento: null
      };
      await db.outbox.put(updatedOp);

      let entity: BaseLocalEntity | undefined;
      if (targetTable) {
        entity = await targetTable.get(currentOp.idEntidad);
        if (entity) {
          const patch: Partial<BaseLocalEntity> = { syncStatus: 'conflict' };
          await targetTable.update(entity.id, patch as unknown as UpdateSpec<BaseLocalEntity>);
        }
      }

      const existingConflict = await db.syncConflicts
        .where('idOperacion')
        .equals(params.idOperacion)
        .first();

      const conflictRecord: LocalSyncConflict = {
        idConflicto: existingConflict?.idConflicto ?? generateUuid(),
        idOperacion: currentOp.idOperacion,
        entidad: currentOp.entidad,
        idEntidad: currentOp.idEntidad,
        remoteId: params.remoteId ?? entity?.remoteId ?? null,
        operacionLocal: updatedOp,
        datosLocales: toRecordObject(currentOp.payload ?? entity),
        versionBase: currentOp.versionBase,
        estadoServidor: params.estadoServidor ?? null,
        versionServidor: params.versionServidor ?? null,
        tipoConflicto:
          params.estadoServidor && params.estadoServidor.eliminado === true
            ? 'DELETED_ON_SERVER'
            : 'VERSION_MISMATCH',
        estadoResolucion: 'pendiente',
        fechaDeteccion: existingConflict?.fechaDeteccion ?? now,
        fechaResolucion: null,
        notasResolucion: null
      };

      await db.syncConflicts.put(conflictRecord);
      return conflictRecord;
    });
  },

  /**
   * Marca una operación que requiere intervención explícita (HTTP 403, 404, 422/400)
   * SIN consumir el presupuesto de reintentos de red y SIN eliminar datos locales.
   */
  async markInterventionRequired(params: {
    idOperacion: string;
    categoriaError: SyncErrorCategory;
    codigoHttp: number | null;
    mensaje: string;
    erroresValidacion?: Record<string, string[]> | null;
  }): Promise<void> {
    const existingOp = await db.outbox.get(params.idOperacion);
    if (!existingOp) return;

    const targetTable = getEntityTable(existingOp.entidad);
    const tables = targetTable ? [db.outbox, targetTable] : [db.outbox];

    await db.transaction('rw', tables, async () => {
      const currentOp = await db.outbox.get(params.idOperacion);
      if (!currentOp || currentOp.estado === 'confirmed') return;

      await db.outbox.update(params.idOperacion, {
        estado: 'failed',
        categoriaError: params.categoriaError,
        ultimoCodigoHttp: params.codigoHttp,
        erroresValidacion: params.erroresValidacion ?? null,
        ultimoError: params.mensaje,
        proximoIntento: null,
        requiereIntervencion: true,
        reintentosAgotados: false
      });

      if (targetTable) {
        const entity = await targetTable.get(currentOp.idEntidad);
        if (entity && entity.syncStatus !== 'conflict') {
          const siblingOps = await db.outbox
            .where('[entidad+idEntidad]')
            .equals([currentOp.entidad, currentOp.idEntidad])
            .filter((item) => item.estado !== 'confirmed')
            .toArray();
          const patch: Partial<BaseLocalEntity> = {
            syncStatus: resolveEntitySyncStatusFromRemainingOps(siblingOps)
          };
          await targetTable.update(entity.id, patch as unknown as UpdateSpec<BaseLocalEntity>);
        }
      }
    });
  },

  async markValidationError(params: {
    idOperacion: string;
    mensaje: string;
    codigoHttp?: number | null;
    erroresCampos?: Record<string, string[]>;
  }): Promise<void> {
    const fieldSummary = params.erroresCampos
      ? Object.entries(params.erroresCampos)
          .map(([field, msgs]) => `${field}: ${msgs.join(', ')}`)
          .join(' | ')
      : '';

    const fullMessage = fieldSummary
      ? `Validación rechazada: ${params.mensaje} (${fieldSummary})`
      : `Validación rechazada: ${params.mensaje}`;

    await this.markInterventionRequired({
      idOperacion: params.idOperacion,
      categoriaError: 'VALIDATION_ERROR',
      codigoHttp: params.codigoHttp ?? 422,
      mensaje: fullMessage,
      erroresValidacion: params.erroresCampos ?? null
    });
  },

  async markRetryable(params: {
    idOperacion: string;
    mensaje: string;
    nextRetryIso: string | null;
    categoriaError?: SyncErrorCategory | null;
    codigoHttp?: number | null;
  }): Promise<void> {
    const existingOp = await db.outbox.get(params.idOperacion);
    if (!existingOp) return;

    const targetTable = getEntityTable(existingOp.entidad);
    const tables = targetTable ? [db.outbox, targetTable] : [db.outbox];

    await db.transaction('rw', tables, async () => {
      const currentOp = await db.outbox.get(params.idOperacion);
      if (!currentOp || currentOp.estado === 'confirmed') return;

      const nextAttempts = currentOp.intentos + 1;
      const exhausted = nextAttempts >= MAX_TRANSIENT_PUSH_RETRIES || params.nextRetryIso === null;

      await db.outbox.update(params.idOperacion, {
        estado: exhausted ? 'failed' : 'retryable',
        intentos: nextAttempts,
        categoriaError:
          params.categoriaError !== undefined
            ? params.categoriaError
            : (currentOp.categoriaError ?? 'SERVER_ERROR'),
        ultimoCodigoHttp:
          params.codigoHttp !== undefined ? params.codigoHttp : (currentOp.ultimoCodigoHttp ?? null),
        ultimoError: exhausted
          ? `${params.mensaje} (Reintentos automáticos agotados: ${nextAttempts}/${MAX_TRANSIENT_PUSH_RETRIES}. Puedes reconciliar y reintentar sin perder la operación.)`
          : params.mensaje,
        proximoIntento: exhausted ? null : params.nextRetryIso,
        reintentosAgotados: exhausted,
        requiereIntervencion: exhausted
      });

      if (exhausted && targetTable) {
        const entity = await targetTable.get(currentOp.idEntidad);
        if (entity && entity.syncStatus !== 'conflict') {
          await targetTable.update(
            entity.id,
            { syncStatus: 'error' } as unknown as UpdateSpec<BaseLocalEntity>
          );
        }
      }
    });
  },

  async markTransientError(params: {
    idOperacion: string;
    mensaje: string;
    nextRetryIso: string | null;
    categoriaError?: SyncErrorCategory | null;
    codigoHttp?: number | null;
  }): Promise<void> {
    await this.markRetryable(params);
  },

  /**
   * Prepara operaciones que agotaron sus reintentos automáticos para reconciliación segura
   * contra `GET /api/sync/operaciones/{idOperacion}` conservando intacto su `idOperacion`.
   * Nunca descarta ni elimina operaciones locales.
   */
  async reconcileExhaustedOperations(): Promise<number> {
    const exhaustedOps = await db.outbox
      .filter(
        (op) =>
          op.estado !== 'confirmed' &&
          op.estado !== 'processing' &&
          (op.reintentosAgotados === true ||
            (op.estado === 'failed' &&
              op.categoriaError !== 'VALIDATION_ERROR' &&
              op.categoriaError !== 'FORBIDDEN' &&
              op.categoriaError !== 'NOT_FOUND' &&
              !/^Validaci[oó]n rechazada:/i.test(op.ultimoError ?? '') &&
              op.intentos >= MAX_TRANSIENT_PUSH_RETRIES))
      )
      .toArray();
    if (exhaustedOps.length === 0) return 0;

    await db.transaction('rw', [db.outbox], async () => {
      for (const op of exhaustedOps) {
        const wasSent = Boolean(op.ultimoEnvioEn) || op.intentos > 0 || op.estado === 'unknown_result';
        await db.outbox.update(op.idOperacion, {
          estado: wasSent ? 'unknown_result' : 'pending',
          intentos: 0,
          intentosReconciliacion: 0,
          proximoIntento: null,
          reintentosAgotados: false,
          requiereIntervencion: false
        });
      }
    });

    return exhaustedOps.length;
  },

  async resetForManualRetry(idOperacion: string): Promise<void> {
    const current = await db.outbox.get(idOperacion);
    if (!current || current.estado === 'confirmed' || current.estado === 'processing') {
      return;
    }

    const isNonSentPermanent =
      current.categoriaError === 'VALIDATION_ERROR' ||
      current.categoriaError === 'FORBIDDEN' ||
      current.categoriaError === 'NOT_FOUND' ||
      /^Validaci[oó]n rechazada:/i.test(current.ultimoError ?? '');

    const wasPreviouslySent =
      !isNonSentPermanent &&
      (Boolean(current.ultimoEnvioEn) ||
        current.estado === 'unknown_result' ||
        current.reintentosAgotados === true ||
        current.estado === 'failed');

    await db.outbox.update(idOperacion, {
      estado: wasPreviouslySent ? 'unknown_result' : 'pending',
      intentos: 0,
      intentosReconciliacion: 0,
      ultimoError: null,
      proximoIntento: null,
      categoriaError: null,
      ultimoCodigoHttp: null,
      erroresValidacion: null,
      requiereIntervencion: false,
      reintentosAgotados: false
    });
  },

  async resetAllFailedForRetry(): Promise<number> {
    const ops = await db.outbox
      .filter(
        (op) =>
          op.estado === 'failed' ||
          op.estado === 'retryable' ||
          op.estado === 'unknown_result'
      )
      .toArray();
    if (ops.length === 0) return 0;

    await db.transaction('rw', [db.outbox], async () => {
      for (const op of ops) {
        const isNonSentPermanent =
          op.categoriaError === 'VALIDATION_ERROR' ||
          op.categoriaError === 'FORBIDDEN' ||
          op.categoriaError === 'NOT_FOUND' ||
          /^Validaci[oó]n rechazada:/i.test(op.ultimoError ?? '');

        const wasPreviouslySent =
          !isNonSentPermanent &&
          (Boolean(op.ultimoEnvioEn) ||
            op.estado === 'unknown_result' ||
            op.reintentosAgotados === true ||
            op.estado === 'failed');

        await db.outbox.update(op.idOperacion, {
          estado: wasPreviouslySent ? 'unknown_result' : 'pending',
          intentos: 0,
          intentosReconciliacion: 0,
          ultimoError: null,
          proximoIntento: null,
          categoriaError: null,
          ultimoCodigoHttp: null,
          erroresValidacion: null,
          requiereIntervencion: false,
          reintentosAgotados: false
        });
      }
    });

    return ops.length;
  },

  async scheduleManualRetry(idOperacion: string): Promise<void> {
    await this.resetForManualRetry(idOperacion);
  },

  /**
   * Descarta explícitamente una operación fallida (solo por resolución manual del usuario)
   * y recalcula el estado de sincronización del registro padre en IndexedDB.
   */
  async discardOperation(
    idOperacion: string,
    options?: { allowInProgress?: boolean }
  ): Promise<boolean> {
    const existing = await db.outbox.get(idOperacion);
    if (
      !existing ||
      existing.estado === 'confirmed' ||
      (!options?.allowInProgress && existing.estado === 'processing')
    ) {
      return false;
    }

    const targetTable = getEntityTable(existing.entidad);
    const tables = targetTable
      ? [db.outbox, db.syncConflicts, targetTable]
      : [db.outbox, db.syncConflicts];

    await db.transaction('rw', tables, async () => {
      const entity = targetTable ? await targetTable.get(existing.idEntidad) : undefined;
      const entityOps = await db.outbox
        .where('[entidad+idEntidad]')
        .equals([existing.entidad, existing.idEntidad])
        .toArray();

      const idsToDelete = new Set<string>([idOperacion]);

      if (existing.tipoOperacion === 'CREATE') {
        const hasConfirmedServerSync =
          Boolean(entity?.remoteId) ||
          (entity?.serverVersion !== null && entity?.serverVersion !== undefined) ||
          entityOps.some((op) => op.estado === 'confirmed');

        if (!hasConfirmedServerSync) {
          for (const op of entityOps) {
            if (op.estado !== 'confirmed') {
              idsToDelete.add(op.idOperacion);
            }
          }
        }
      }

      const deleteList = Array.from(idsToDelete);
      await db.outbox.bulkDelete(deleteList);

      const linkedConflicts = await db.syncConflicts
        .where('idOperacion')
        .anyOf(deleteList)
        .toArray();
      if (linkedConflicts.length > 0) {
        await db.syncConflicts.bulkDelete(linkedConflicts.map((c) => c.idConflicto));
      }

      if (!targetTable || !entity) return;

      const remainingOps = entityOps.filter(
        (op) => !idsToDelete.has(op.idOperacion) && op.estado !== 'confirmed'
      );

      const nextSyncStatus = resolveEntitySyncStatusFromRemainingOps(remainingOps);

      await targetTable.update(existing.idEntidad, {
        syncStatus: nextSyncStatus
      } as unknown as UpdateSpec<BaseLocalEntity>);
    });

    return true;
  },

  async discardAllFailedOperations(): Promise<number> {
    const failedOps = await db.outbox.where('estado').equals('failed').toArray();
    if (failedOps.length === 0) return 0;

    let discarded = 0;
    for (const op of failedOps) {
      const removed = await this.discardOperation(op.idOperacion);
      if (removed) discarded++;
    }
    return discarded;
  },

  async getEntityMetadata(
    entidad: SyncEntityName,
    idEntidad: string
  ): Promise<{ remoteId?: string | number; serverVersion?: number | string | null } | null> {
    const table = getEntityTable(entidad);
    if (!table) return null;
    const entity = await table.get(idEntidad);
    if (!entity) return null;
    return {
      remoteId: entity.remoteId,
      serverVersion: entity.serverVersion
    };
  },

  async updateState(idOperacion: string, estado: OutboxOperationState, errorMsg?: string): Promise<void> {
    const existing = await db.outbox.get(idOperacion);
    if (!existing) return;

    await db.outbox.update(idOperacion, {
      estado,
      intentos: estado === 'failed' || estado === 'retryable' ? existing.intentos + 1 : existing.intentos,
      ultimoError: errorMsg ?? existing.ultimoError
    });
  }
};
