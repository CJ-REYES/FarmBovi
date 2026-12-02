import {
  ApiError,
  hasActiveAuthSession,
  mediaApi
} from '../../lib/api';
import { findCattleScopeExit } from '../../lib/database/cattle-scope';
import { DatabaseManager, db } from '../../lib/database/db';
import { OutboxRepository } from '../../lib/database/repositories/outbox.repository';
import { SyncMetadataRepository } from '../../lib/database/repositories/sync-metadata.repository';
import type { LocalCattle, LocalMedia } from '../../lib/database/schema';
import { latestProfileSelection, PHOTO_CAPTURE_LIMITS, type BackendArchivoMultimediaDto } from '../../types/media';
import { isValidGuid } from '../cattle.validation';
import { hasUnconfirmedCreate } from './sync-dependencies';
import { readSyncSession } from './sync-session';

export const MAX_MEDIA_UPLOAD_RETRIES = 5;
export const MEDIA_RETRY_BACKOFF_MS = [5_000, 15_000, 45_000, 120_000, 300_000] as const;
const WITHDRAWN_MEDIA_MESSAGE =
  'El bovino se trasladó fuera de este rancho. La foto y su operación se conservaron en el dispositivo para revisión.';
const MISSING_MEDIA_SCOPE = 'Debes indicar el animal o rancho al que pertenece la fotografía.';

export interface MediaSyncSummary {
  uploadedCount: number;
  deletedCount: number;
  pulledCount: number;
  profileSelections?: number;
  errorCount: number;
  skippedDuplicateCount?: number;
  skippedForeignRanchCount?: number;
  skippedBackoffCount?: number;
  deferredDependencyCount?: number;
  authRequired?: boolean;
  offlineInterrupted?: boolean;
}

export interface MediaSyncOptions {
  ranchIds?: readonly string[];
  skipPull?: boolean;
}

const inFlightMediaIds = new Set<string>();
const pendingMediaUploads = new Map<string, Promise<UploadOutcome>>();
let activeMediaSync: { isCurrent: () => boolean; task: Promise<MediaSyncSummary> } | null = null;

function mediaFlightKey(id: string): string {
  return `${DatabaseManager.getActiveDatabaseName()}:${id}`;
}

function mediaCattleId(item: LocalMedia): string | undefined {
  if (item.cattleId && isValidGuid(item.cattleId)) return item.cattleId;
  // Algunas capturas históricas tenían únicamente el UUID de la relación.
  if ((!item.entidadRelacionada || item.entidadRelacionada === 'cattle') &&
      item.idEntidadRelacionada && isValidGuid(item.idEntidadRelacionada)) {
    return item.idEntidadRelacionada;
  }
  return undefined;
}

function remoteCattleId(animal: LocalCattle | undefined, fallback?: string): string | undefined {
  return typeof animal?.remoteId === 'string' && isValidGuid(animal.remoteId) ? animal.remoteId : fallback;
}

function appendMediaIdentity(form: FormData, item: LocalMedia, scope: MediaScope): void {
  form.append('idArchivo', item.id);
  if (scope.ranchId) form.append('idRancho', scope.ranchId);
  const cattleId = remoteCattleId(scope.animal, mediaCattleId(item));
  if (cattleId) form.append('idAnimal', cattleId);
  const entity = item.entidadRelacionada || 'cattle';
  form.append('entidadRelacionada', entity);
  const relatedId = entity === 'cattle' ? cattleId ?? item.idEntidadRelacionada : item.idEntidadRelacionada;
  if (relatedId) form.append('idEntidadRelacionada', relatedId);
  form.append('tipo', item.tipo);
  if (item.checksumSha256) form.append('checksumSha256', item.checksumSha256);
}

function normalizeMediaType(raw: string): LocalMedia['tipo'] {
  const norm = raw.trim().toLowerCase();
  if (norm === 'boviscalevision') return 'BoviScaleVision';
  if (norm === 'documento') return 'Documento';
  return 'FotoPerfil';
}

function normalizeRelatedEntity(raw: string): LocalMedia['entidadRelacionada'] {
  if (raw === 'weighings' || raw === 'healthRecords') return raw;
  return 'cattle';
}

function resolveRemoteContentUrl(dto: BackendArchivoMultimediaDto): string {
  return dto.urlContenido || dto.urlPublica || `/api/media/archivos/${dto.idArchivo}/contenido`;
}

function computeNextRetryIso(attemptNumber: number, retryAfterMs?: number | null): string {
  const backoffIndex = Math.min(
    Math.max(0, attemptNumber - 1),
    MEDIA_RETRY_BACKOFF_MS.length - 1
  );
  const delayMs =
    typeof retryAfterMs === 'number' && retryAfterMs > 0
      ? Math.min(retryAfterMs, 10 * 60 * 1000)
      : MEDIA_RETRY_BACKOFF_MS[backoffIndex];
  return new Date(Date.now() + delayMs).toISOString();
}

function resolveAuthorizedRanchSet(explicitRanchIds?: readonly string[]): ReadonlySet<string> | null {
  if (explicitRanchIds !== undefined) {
    return new Set(explicitRanchIds.filter((id) => isValidGuid(id)));
  }
  const sessionInfo = readSyncSession();
  if (sessionInfo) {
    return new Set(sessionInfo.ranchIds);
  }
  return null;
}

function isRanchAllowed(
  ranchId: string | null | undefined,
  allowedSet: ReadonlySet<string> | null
): boolean {
  if (allowedSet === null) return true;
  if (!ranchId || !isValidGuid(ranchId)) return false;
  return allowedSet.has(ranchId);
}

async function findMediaAnimal(id: string): Promise<LocalCattle | undefined> {
  return await db.cattle.get(id) ?? await db.cattle.where('remoteId').equals(id).first();
}

interface MediaScope {
  cattleId?: string;
  animal?: LocalCattle;
  ranchId: string | null;
  withdrawn: boolean;
}

async function readMediaScope(item: LocalMedia, operationRanchId?: string | null): Promise<MediaScope> {
  const id = mediaCattleId(item);
  const animal = id ? await findMediaAnimal(id) : undefined;
  const target = operationRanchId || item.ranchId;
  const ranchId = target && isValidGuid(target)
    ? target : animal?.ranchId && isValidGuid(animal.ranchId) ? animal.ranchId : null;
  const exit = id && !animal ? await findCattleScopeExit(id) : undefined;
  return {
    cattleId: animal?.id ?? id,
    animal,
    ranchId,
    withdrawn: Boolean(item.scopeRemoved || animal?.scopeRemoved || exit ||
      (animal?.ranchId && ranchId && animal.ranchId !== ranchId))
  };
}

async function hasUnconfirmedMediaDependency(item: LocalMedia, scope: MediaScope): Promise<boolean> {
  const { cattleId, animal, ranchId } = scope;
  if (ranchId && await hasUnconfirmedCreate('ranches', ranchId)) return true;
  if (cattleId && await hasUnconfirmedCreate('cattle', cattleId, ranchId)) return true;
  if (animal?.deletedAt || (animal?.syncStatus === 'pending' && !animal.remoteId && !animal.serverVersion)) return true;
  const relatedId = item.idEntidadRelacionada;
  return Boolean(relatedId && item.entidadRelacionada !== 'cattle' &&
    await hasUnconfirmedCreate(item.entidadRelacionada, relatedId));
}

async function holdWithdrawnMedia(mediaId: string): Promise<void> {
  await db.transaction('rw', [db.media, db.outbox], async () => {
    const current = await db.media.get(mediaId);
    if (!current) return;
    const operations = (await OutboxRepository.getByEntity('media', mediaId))
      .filter((op) => op.estado !== 'confirmed' && !op.retiroDeRancho);
    if (operations.length === 0) return;
    await db.outbox.bulkUpdate(operations.map((op) => ({
      key: op.idOperacion,
      changes: {
        estado: 'failed', categoriaError: 'FORBIDDEN', requiereIntervencion: true, retiroDeRancho: true,
        ultimoError: WITHDRAWN_MEDIA_MESSAGE, ultimoCodigoHttp: null, proximoIntento: null, reintentosAgotados: false
      }
    })));
    await db.media.update(mediaId, {
      scopeRemoved: true,
      estadoArchivo: current.estadoArchivo === 'subido' ? 'subido' : 'error_subida',
      errorSubidaPermanente: true,
      ultimoErrorSubida: WITHDRAWN_MEDIA_MESSAGE,
      proximoIntentoSubida: null,
      updatedAt: new Date().toISOString(),
      syncStatus: 'error'
    });
  });
}

async function markMediaOutboxConfirmed(
  mediaId: string,
  operationType: 'CREATE' | 'DELETE'
): Promise<void> {
  const ops = await OutboxRepository.getByEntity('media', mediaId);
  const targetOps = ops.filter(
    (op) => op.estado !== 'confirmed' && !op.retiroDeRancho && op.tipoOperacion === operationType
  );
  for (const op of targetOps) {
    await db.outbox.update(op.idOperacion, {
      estado: 'confirmed',
      ultimoError: null,
      proximoIntento: null
    });
  }
}

async function ensureUploadableBlob(raw: Blob, fallbackMime: string): Promise<Blob> {
  if (typeof Blob !== 'undefined' && raw instanceof Blob) {
    return raw;
  }
  if (typeof raw.arrayBuffer === 'function') {
    const buf = await raw.arrayBuffer();
    return new Blob([buf], { type: raw.type || fallbackMime || 'image/jpeg' });
  }
  return new Blob([raw as unknown as BlobPart], { type: fallbackMime || 'image/jpeg' });
}

type UploadOutcome =
  | 'uploaded'
  | 'duplicate_skipped'
  | 'foreign_ranch'
  | 'deferred_parent_pending'
  | 'auth_required'
  | 'offline'
  | 'error';

async function uploadLocalMediaItem(
  item: LocalMedia,
  allowedRanchSet: ReadonlySet<string> | null
): Promise<UploadOutcome> {
  const isCurrent = DatabaseManager.captureContext();
  const flightKey = mediaFlightKey(item.id);
  if (!isCurrent() || item.deletedAt) {
    return 'duplicate_skipped';
  }
  if (inFlightMediaIds.has(flightKey)) {
    return 'duplicate_skipped';
  }

  // Respetar estrictamente los permisos del usuario por rancho
  const scope = await readMediaScope(item);
  const resolvedRanchId = scope.ranchId;
  if (!isCurrent()) return 'duplicate_skipped';
  if (scope.withdrawn) {
    await holdWithdrawnMedia(item.id);
    return 'error';
  }
  const waiting = await hasUnconfirmedMediaDependency(item, scope);
  if (!isCurrent()) return 'duplicate_skipped';
  if (waiting) return 'deferred_parent_pending';
  if (!isRanchAllowed(resolvedRanchId, allowedRanchSet)) {
    return 'foreign_ranch';
  }

  // Evitar subir dos veces un archivo ya confirmado en el servidor
  if (item.estadoArchivo === 'subido' && (item.remoteId || item.urlRemota)) {
    await markMediaOutboxConfirmed(item.id, 'CREATE');
    return 'duplicate_skipped';
  }

  // Reutilizar una foto confirmada únicamente cuando coincida su documentación.
  if (item.cattleId && item.checksumSha256 && !item.fechaSeleccionPerfil) {
    const alreadySyncedSibling = await db.media
      .where('cattleId')
      .equals(item.cattleId)
      .filter(
        (m) =>
          m.id !== item.id &&
          !m.deletedAt &&
          m.checksumSha256 === item.checksumSha256 &&
          m.tipo === item.tipo &&
          m.ranchId === resolvedRanchId &&
          (m.vistaCaptura ?? null) === (item.vistaCaptura ?? null) &&
          (m.condicionesCaptura ?? null) === (item.condicionesCaptura ?? null) &&
          (m.origenFechaCaptura ?? 'registro') === (item.origenFechaCaptura ?? 'registro') &&
          (item.origenFechaCaptura !== 'captura' ||
            Date.parse(m.fechaCaptura ?? '') === Date.parse(item.fechaCaptura ?? '')) &&
          m.entidadRelacionada === item.entidadRelacionada &&
          m.idEntidadRelacionada === item.idEntidadRelacionada &&
          m.estadoArchivo === 'subido' &&
          Boolean(m.remoteId || m.urlRemota)
      )
      .first();

    if (alreadySyncedSibling) {
      const now = new Date().toISOString();
      if (!isCurrent()) return 'duplicate_skipped';
      await db.transaction('rw', [db.media, db.outbox], async () => {
        const current = await db.media.get(item.id);
        if (!current || current.deletedAt) return;
        await db.media.update(item.id, {
          remoteId: alreadySyncedSibling.remoteId ?? alreadySyncedSibling.id,
          ranchId: alreadySyncedSibling.ranchId ?? resolvedRanchId ?? item.ranchId,
          urlRemota: alreadySyncedSibling.urlRemota ?? null,
          rutaArchivoRemota: alreadySyncedSibling.rutaArchivoRemota ?? null,
          proveedorAlmacenamiento: alreadySyncedSibling.proveedorAlmacenamiento ?? null,
          estadoRemoto: alreadySyncedSibling.estadoRemoto ?? 'Disponible',
          fechaCarga: alreadySyncedSibling.fechaCarga ?? now,
          estadoArchivo: 'subido',
          syncStatus: 'synced',
          serverVersion: alreadySyncedSibling.serverVersion ?? 1,
          ultimoErrorSubida: null,
          proximoIntentoSubida: null,
          errorSubidaPermanente: false,
          updatedAt: now
        });
        await markMediaOutboxConfirmed(item.id, 'CREATE');
      });
      return 'duplicate_skipped';
    }
  }

  if (!item.blobData) {
    const now = new Date().toISOString();
    const missingMsg = 'El binario local de la fotografía no está disponible en el dispositivo.';
    if (!isCurrent()) return 'duplicate_skipped';
    await db.transaction('rw', [db.media, db.outbox], async () => {
      await db.media.update(item.id, {
        estadoArchivo: 'error_subida',
        syncStatus: 'error',
        errorSubidaPermanente: true,
        proximoIntentoSubida: null,
        ultimoErrorSubida: missingMsg,
        updatedAt: now
      });
      const ops = await OutboxRepository.getByEntity('media', item.id);
      for (const op of ops) {
        if (op.tipoOperacion === 'CREATE' && op.estado !== 'confirmed') {
          await db.outbox.update(op.idOperacion, {
            estado: 'failed',
            ultimoError: missingMsg,
            proximoIntento: null
          });
        }
      }
    });
    return 'error';
  }

  // Manejar archivos demasiado grandes antes de transmitir (sin eliminar el Blob local ni bloquear otras fotos)
  const effectiveSize = item.blobData.size || item.tamanoBytes;
  if (effectiveSize > PHOTO_CAPTURE_LIMITS.maxSizeBytes) {
    const maxMb = Math.round(PHOTO_CAPTURE_LIMITS.maxSizeBytes / (1024 * 1024));
    const sizeMsg = `El archivo supera el tamaño máximo permitido de ${maxMb} MB. Comprime o reemplaza la fotografía.`;
    const now = new Date().toISOString();
    if (!isCurrent()) return 'duplicate_skipped';
    await db.transaction('rw', [db.media, db.outbox], async () => {
      await db.media.update(item.id, {
        estadoArchivo: 'error_subida',
        syncStatus: 'error',
        errorSubidaPermanente: true,
        proximoIntentoSubida: null,
        ultimoErrorSubida: sizeMsg,
        updatedAt: now
      });
      const ops = await OutboxRepository.getByEntity('media', item.id);
      for (const op of ops) {
        if (op.tipoOperacion === 'CREATE' && op.estado !== 'confirmed') {
          await db.outbox.update(op.idOperacion, {
            estado: 'failed',
            ultimoError: sizeMsg,
            proximoIntento: null
          });
        }
      }
    });
    await SyncMetadataRepository.recordError('media', {
      phase: 'media',
      message: sizeMsg,
      code: 413,
      ranchId: resolvedRanchId ?? null
    });
    return 'error';
  }

  if (!isCurrent() || inFlightMediaIds.has(flightKey)) return 'duplicate_skipped';
  inFlightMediaIds.add(flightKey);

  try {
    const now = new Date().toISOString();
    if (!isCurrent()) return 'duplicate_skipped';
    const claimed = await db.transaction('rw', [db.media, db.outbox, db.cattle, db.cattleScopeExits], async () => {
      const current = await db.media.get(item.id);
      if (!current || current.deletedAt || current.scopeRemoved || current.estadoArchivo === 'subido') return null;
      const currentScope = await readMediaScope(current, resolvedRanchId);
      if (currentScope.withdrawn) {
        await holdWithdrawnMedia(item.id);
        return null;
      }
      await db.media.update(item.id, {
        // Persistir la relación recuperada al reclamar el envío. Si el servidor la rechaza,
        // este registro queda disponible para revisión manual y no se reenvía en cada ciclo.
        cattleId: currentScope.cattleId ?? item.cattleId,
        idEntidadRelacionada: item.entidadRelacionada === 'cattle'
          ? currentScope.cattleId ?? item.idEntidadRelacionada : item.idEntidadRelacionada,
        estadoArchivo: 'subiendo',
        updatedAt: now
      });
      const ops = await OutboxRepository.getByEntity('media', item.id);
      for (const op of ops) {
        if (
          op.tipoOperacion === 'CREATE' &&
          ['pending', 'retryable', 'unknown_result'].includes(op.estado)
        ) {
          await db.outbox.update(op.idOperacion, {
            estado: 'processing',
            ultimoEnvioEn: now
          });
        }
      }
      return currentScope;
    });
    if (!claimed) return 'duplicate_skipped';

    const fileExtension = (item.mimeType.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
    const fileName = item.nombreArchivo || `${item.tipo.toLowerCase()}_${item.id}.${fileExtension}`;
    const uploadBlob = await ensureUploadableBlob(item.blobData, item.mimeType);
    const formData = new FormData();
    formData.append('archivo', uploadBlob, fileName);
    appendMediaIdentity(formData, item, claimed);
    formData.append('nombreArchivo', fileName);
    if (item.fechaCaptura) formData.append('fechaCaptura', item.fechaCaptura);
    if (item.fechaSeleccionPerfil) formData.append('fechaSeleccionPerfil', item.fechaSeleccionPerfil);
    if (item.origenFechaCaptura) formData.append('origenFechaCaptura', item.origenFechaCaptura);
    if (item.vistaCaptura) formData.append('vistaCaptura', item.vistaCaptura);
    if (item.condicionesCaptura) formData.append('condicionesCaptura', item.condicionesCaptura);

    if (!isCurrent()) return 'duplicate_skipped';
    try {
      const uploaded: BackendArchivoMultimediaDto = await mediaApi.upload(formData);
      if (!isCurrent()) return 'duplicate_skipped';
      const confirmedUrl = resolveRemoteContentUrl(uploaded);

      if (uploaded?.idArchivo !== item.id || !confirmedUrl) {
        throw new ApiError(
          'El servidor no devolvió confirmación completa de metadatos multimedia.',
          502
        );
      }

      const confirmedAt = new Date().toISOString();
      // Nunca se elimina el Blob local antes ni durante la confirmación remota;
      // solo tras recibir confirmación válida se asocian los metadatos remotos y se confirma el outbox.
      if (!isCurrent()) return 'duplicate_skipped';
      const accepted = await db.transaction('rw', [db.media, db.outbox, db.cattle, db.cattleScopeExits], async () => {
        const current = await db.media.get(item.id);
        if (!current || (current.deletedAt && current.estadoRemoto === 'Eliminado')) return false;
        const currentScope = await readMediaScope(current, resolvedRanchId);
        if (currentScope.withdrawn) {
          await holdWithdrawnMedia(current.id);
          return false;
        }
        const cattleId = currentScope.cattleId ?? uploaded.idAnimal ?? undefined;
        await db.media.update(item.id, {
          remoteId: uploaded.idArchivo,
          ranchId: uploaded.idRancho || resolvedRanchId || item.ranchId,
          cattleId,
          idEntidadRelacionada: current.entidadRelacionada === 'cattle'
            ? cattleId ?? current.idEntidadRelacionada : current.idEntidadRelacionada,
          urlRemota: confirmedUrl,
          rutaArchivoRemota: uploaded.rutaArchivo ?? null,
          proveedorAlmacenamiento: uploaded.proveedorAlmacenamiento ?? 'LocalFileSystem',
          extension: uploaded.extension ?? item.extension ?? null,
          estadoRemoto: uploaded.estado ?? 'Disponible',
          fechaCarga: uploaded.fechaCarga ?? uploaded.creadoEn ?? confirmedAt,
          fechaCaptura: uploaded.fechaCaptura || item.fechaCaptura,
          fechaSeleccionPerfil: latestProfileSelection(current.fechaSeleccionPerfil, uploaded.fechaSeleccionPerfil),
          fechaSeleccionPerfilRemota: latestProfileSelection(current.fechaSeleccionPerfilRemota, uploaded.fechaSeleccionPerfil),
          origenFechaCaptura: uploaded.origenFechaCaptura ?? item.origenFechaCaptura,
          vistaCaptura: uploaded.vistaCaptura ?? item.vistaCaptura,
          condicionesCaptura: uploaded.condicionesCaptura ?? item.condicionesCaptura,
          checksumSha256: uploaded.checksumSha256 ?? item.checksumSha256 ?? null,
          tamanoBytes: uploaded.tamanoBytes || item.tamanoBytes,
          estadoArchivo: 'subido',
          syncStatus: current.deletedAt ? 'pending' : 'synced',
          serverVersion: uploaded.versionRegistro ?? 1,
          ultimoErrorSubida: null,
          proximoIntentoSubida: null,
          errorSubidaPermanente: false,
          updatedAt: confirmedAt
        });
        await markMediaOutboxConfirmed(item.id, 'CREATE');
        return true;
      });

      if (!isCurrent()) return 'duplicate_skipped';
      if (!accepted) return 'error';
      await SyncMetadataRepository.recordSuccess('media', 'media', uploaded.idRancho);
      return 'uploaded';
    } catch (err) {
      if (!isCurrent()) return 'duplicate_skipped';
      const latestScope = await readMediaScope(item, resolvedRanchId);
      if (!isCurrent()) return 'duplicate_skipped';
      if (latestScope.withdrawn) {
        await holdWithdrawnMedia(item.id);
        return 'error';
      }
      const status = err instanceof ApiError ? err.status : null;
      const rawMessage =
        err instanceof Error ? err.message : 'Error al subir la fotografía al servidor.';

      // Sesión expirada (401) o pérdida de red durante la subida:
      // restaurar a pendiente_subida conservando Blob local y sin quemar intentos
      const isAuthError = status === 401;
      const isOfflineDrop =
        (typeof navigator !== 'undefined' && !navigator.onLine) || status === 0;

      if (isAuthError || isOfflineDrop) {
        const revertMessage = isAuthError
          ? 'Sesión expirada (401). Inicia sesión nuevamente para subir fotografías.'
          : 'Conexión perdida durante la subida. El archivo permanece seguro y se reintentará al reconectar.';
        const nowRevert = new Date().toISOString();
        if (!isCurrent()) return 'duplicate_skipped';
        await db.transaction('rw', [db.media, db.outbox], async () => {
          const current = await db.media.get(item.id);
          if (!current || (current.deletedAt && current.estadoRemoto === 'Eliminado')) return;
          await db.media.update(item.id, {
            estadoArchivo: 'pendiente_subida',
            ultimoErrorSubida: revertMessage,
            proximoIntentoSubida: null,
            errorSubidaPermanente: false,
            syncStatus: 'pending',
            updatedAt: nowRevert
          });
          const ops = await OutboxRepository.getByEntity('media', item.id);
          for (const op of ops) {
            if (op.tipoOperacion === 'CREATE' && op.estado !== 'confirmed') {
              await db.outbox.update(op.idOperacion, {
                estado: isOfflineDrop ? 'unknown_result' : 'pending',
                ultimoError: revertMessage,
                proximoIntento: null
              });
            }
          }
        });
        await SyncMetadataRepository.recordError('media', {
          phase: 'media',
          message: revertMessage,
          code: isAuthError ? 401 : 0,
          ranchId: resolvedRanchId ?? null
        });
        return isAuthError ? 'auth_required' : 'offline';
      }

      const isPermanent =
        status === 400 || status === 403 || status === 409 || status === 413;
      const nextAttempt = (item.intentosSubida ?? 0) + 1;
      const exhaustedRetries = !isPermanent && nextAttempt >= MAX_MEDIA_UPLOAD_RETRIES;

      const userFriendlyMessage =
        status === 413
          ? 'La fotografía excede el tamaño máximo permitido por el servidor (10 MB).'
          : status === 403
            ? 'No tienes permisos en el rancho para subir esta fotografía.'
            : exhaustedRetries
              ? `Error tras ${nextAttempt} intentos: ${rawMessage}. Puedes reintentar manualmente.`
              : rawMessage;

      const nextRetryIso =
        isPermanent || exhaustedRetries
          ? null
          : computeNextRetryIso(nextAttempt, err instanceof ApiError ? err.retryAfterMs : null);
      const nowErr = new Date().toISOString();

      if (!isCurrent()) return 'duplicate_skipped';
      await db.transaction('rw', [db.media, db.outbox], async () => {
        const current = await db.media.get(item.id);
        if (!current || (current.deletedAt && current.estadoRemoto === 'Eliminado')) return;
        await db.media.update(item.id, {
          estadoArchivo: 'error_subida',
          intentosSubida: nextAttempt,
          ultimoErrorSubida: userFriendlyMessage,
          proximoIntentoSubida: nextRetryIso,
          errorSubidaPermanente: isPermanent,
          syncStatus: isPermanent || exhaustedRetries ? 'error' : 'pending',
          updatedAt: nowErr
        });

        const ops = await OutboxRepository.getByEntity('media', item.id);
        for (const op of ops) {
          if (op.tipoOperacion === 'CREATE' && op.estado !== 'confirmed') {
            await db.outbox.update(op.idOperacion, {
              estado: isPermanent || exhaustedRetries ? 'failed' : 'retryable',
              intentos: op.intentos + 1,
              ultimoError: userFriendlyMessage,
              proximoIntento: nextRetryIso
            });
          }
        }
      });

      await SyncMetadataRepository.recordError('media', {
        phase: 'media',
        message: userFriendlyMessage,
        code: status,
        ranchId: resolvedRanchId ?? null
      });
      return 'error';
    }
  } finally {
    inFlightMediaIds.delete(flightKey);
  }
}

async function startMediaUpload(
  item: LocalMedia,
  allowedRanchSet: ReadonlySet<string> | null,
  awaitExisting = false
): Promise<UploadOutcome> {
  const key = mediaFlightKey(item.id);
  const existing = pendingMediaUploads.get(key);
  if (existing) return awaitExisting ? await existing : 'duplicate_skipped';

  const upload = uploadLocalMediaItem(item, allowedRanchSet).finally(() => {
    pendingMediaUploads.delete(key);
  });
  pendingMediaUploads.set(key, upload);
  return await upload;
}

export const MediaSyncEngine = {
  isUploadInFlight(mediaId: string): boolean {
    return inFlightMediaIds.has(mediaFlightKey(mediaId));
  },
  /**
   * Recupera fotografías y operaciones en outbox que quedaron en curso tras un cierre
   * o reinicio inesperado de la aplicación/navegador, conservando intacto el Blob local.
   */
  async recoverInterruptedUploads(): Promise<number> {
    return await db.transaction('rw', [db.media, db.outbox], async () => {
      const recovered = await db.media.where('estadoArchivo').equals('subiendo')
        .filter((item) => !item.deletedAt && !inFlightMediaIds.has(mediaFlightKey(item.id)))
        .modify({ estadoArchivo: 'pendiente_subida', proximoIntentoSubida: null, updatedAt: new Date().toISOString() });
      await db.outbox.where('[entidad+estado]').equals(['media', 'processing'])
        .filter((op) => !inFlightMediaIds.has(mediaFlightKey(op.idEntidad)))
        .modify((op) => { op.estado = op.ultimoEnvioEn ? 'unknown_result' : 'pending'; });
      return recovered;
    });
  },

  async syncSingleMedia(mediaId: string): Promise<{ synced: boolean; error?: string }> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return { synced: false };
    }
    if (!hasActiveAuthSession()) {
      return { synced: false };
    }

    const isCurrent = DatabaseManager.captureContext();
    const item = await db.media.get(mediaId);
    if (!isCurrent() || !item || item.deletedAt) {
      return { synced: false };
    }
    const allowedRanchSet = resolveAuthorizedRanchSet();
    // Si Sync ya inició la subida, la estimación debe esperar el recibo
    // de esa foto antes de consultar al proveedor.
    const outcome = await startMediaUpload(item, allowedRanchSet, true);
    if (!isCurrent()) return { synced: false };
    const refreshed = await db.media.get(mediaId);
    return {
      synced: isCurrent() && !refreshed?.deletedAt && refreshed?.estadoArchivo === 'subido' &&
        (outcome === 'uploaded' || outcome === 'duplicate_skipped'),
      error: refreshed?.ultimoErrorSubida ?? undefined
    };
  },

  /**
   * Permite reintentar manualmente una fotografía específica o todas las fotografías con
   * errores recuperables en cola local.
   */
  async retryFailedMedia(mediaId?: string): Promise<MediaSyncSummary> {
    const now = new Date().toISOString();

    if (mediaId) {
      const item = await db.media.get(mediaId);
      if (item && !item.deletedAt && !item.scopeRemoved && item.estadoArchivo !== 'subido') {
        await db.transaction('rw', [db.media, db.outbox], async () => {
          await db.media.update(item.id, {
            estadoArchivo: 'pendiente_subida',
            intentosSubida: 0,
            proximoIntentoSubida: null,
            errorSubidaPermanente: false,
            ultimoErrorSubida: null,
            syncStatus: 'pending',
            updatedAt: now
          });
          const ops = await OutboxRepository.getByEntity('media', item.id);
          for (const op of ops) {
            if (op.tipoOperacion === 'CREATE' && op.estado !== 'confirmed') {
              await db.outbox.update(op.idOperacion, {
                estado: 'pending',
                intentos: 0,
                proximoIntento: null,
                ultimoError: null
              });
            }
          }
        });
      }

      const res = await this.syncSingleMedia(mediaId);
      return {
        uploadedCount: res.synced ? 1 : 0,
        deletedCount: 0,
        pulledCount: 0,
        errorCount: res.synced ? 0 : 1
      };
    }

    const failedItems = await db.media
      .where('estadoArchivo')
      .equals('error_subida')
      .filter((m) => !m.deletedAt && !m.errorSubidaPermanente && Boolean(m.blobData))
      .toArray();

    for (const item of failedItems) {
      await db.transaction('rw', [db.media, db.outbox], async () => {
        await db.media.update(item.id, {
          estadoArchivo: 'pendiente_subida',
          intentosSubida: 0,
          proximoIntentoSubida: null,
          ultimoErrorSubida: null,
          syncStatus: 'pending',
          updatedAt: now
        });
        const ops = await OutboxRepository.getByEntity('media', item.id);
        for (const op of ops) {
          if (op.tipoOperacion === 'CREATE' && op.estado !== 'confirmed') {
            await db.outbox.update(op.idOperacion, {
              estado: 'pending',
              intentos: 0,
              proximoIntento: null,
              ultimoError: null
            });
          }
        }
      });
    }

    return await this.syncPendingMedia({ skipPull: true });
  },

  /**
   * Descarga únicamente METADATOS remotos (`GET /api/media/archivos`) respetando permisos
   * por rancho y propagando bajas remotas. Nunca descarga los binarios de las imágenes automáticamente.
   */
  async pullRemoteMedia(options?: {
    cattleId?: string;
    ranchId?: string;
    ranchIds?: readonly string[];
  }): Promise<number> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return 0;
    if (!hasActiveAuthSession()) return 0;

    const isCurrent = DatabaseManager.captureContext();

    const allowedRanchSet = resolveAuthorizedRanchSet(options?.ranchIds);

    // Determinar los ranchos objetivo para evitar descargar metadatos de ranchos ajenos
    const ranchQueries: Array<string | undefined> = [];
    if (options?.ranchId && isValidGuid(options.ranchId)) {
      if (!isRanchAllowed(options.ranchId, allowedRanchSet)) {
        return 0;
      }
      ranchQueries.push(options.ranchId);
    } else if (options?.ranchIds && options.ranchIds.length > 0) {
      const validTargets = options.ranchIds.filter((id) => isRanchAllowed(id, allowedRanchSet));
      if (validTargets.length === 0) return 0;
      ranchQueries.push(...validTargets);
    } else if (allowedRanchSet !== null) {
      if (allowedRanchSet.size === 0) return 0;
      ranchQueries.push(undefined);
    } else {
      ranchQueries.push(undefined);
    }

    try {
      const animal = options?.cattleId ? await findMediaAnimal(options.cattleId) : undefined;
      if (!isCurrent() || (options?.cattleId && await hasUnconfirmedCreate(
        'cattle', animal?.id ?? options.cattleId, options.ranchId
      ))) return 0;
      const idAnimal = remoteCattleId(animal, options?.cattleId);
      const remoteList: BackendArchivoMultimediaDto[] = [];
      for (const targetRanchId of ranchQueries) {
        if (!isCurrent()) return 0;
        const page = await mediaApi.list({
          idRancho: targetRanchId,
          idAnimal,
          incluirEliminados: true
        });
        remoteList.push(...page);
      }

      if (!isCurrent() || remoteList.length === 0) return 0;

      const now = new Date().toISOString();
      let applied = 0;

      await db.transaction('rw', [db.media, db.cattle, db.cattleScopeExits], async () => {
        for (const remote of remoteList) {
          if (!isRanchAllowed(remote.idRancho, allowedRanchSet)) {
            continue;
          }

          const existing =
            (await db.media.where('remoteId').equals(remote.idArchivo).first()) ??
            (await db.media.get(remote.idArchivo));

          if (existing?.scopeRemoved) continue;

          const entidadRelacionada = normalizeRelatedEntity(remote.entidadRelacionada);
          const remoteAnimalId = remote.idAnimal ?? (entidadRelacionada === 'cattle' ? remote.idEntidadRelacionada : null);
          const localAnimal = remoteAnimalId
            ? await db.cattle.where('remoteId').equals(remoteAnimalId).first() ?? await db.cattle.get(remoteAnimalId)
            : undefined;
          if (remoteAnimalId && (localAnimal
            ? localAnimal.scopeRemoved || (localAnimal.ranchId && localAnimal.ranchId !== remote.idRancho)
            : await findCattleScopeExit(remoteAnimalId))) continue;
          const cattleId = localAnimal?.id ?? remoteAnimalId ?? existing?.cattleId;

          const isDeletedRemotely =
            Boolean(remote.eliminadoEn) ||
            (remote.estado ?? '').trim().toLowerCase() === 'eliminado';

          if (existing?.serverVersion != null && remote.versionRegistro < Number(existing.serverVersion)) continue;

          if (isDeletedRemotely) {
            if (existing && !existing.deletedAt && existing.syncStatus !== 'pending') {
              await db.media.update(existing.id, {
                deletedAt: remote.eliminadoEn ?? now,
                estadoRemoto: 'Eliminado',
                blobData: undefined,
                syncStatus: 'synced',
                serverVersion: remote.versionRegistro ?? existing.serverVersion ?? 1,
                updatedAt: now
              });
              applied++;
            }
            continue;
          }

          if (existing && (existing.syncStatus === 'pending' || existing.deletedAt)) {
            continue;
          }

          const record: LocalMedia = {
            id: existing?.id || remote.idArchivo,
            remoteId: remote.idArchivo,
            ranchId: remote.idRancho,
            cattleId,
            entidadRelacionada,
            idEntidadRelacionada: entidadRelacionada === 'cattle'
              ? cattleId ?? existing?.idEntidadRelacionada
              : remote.idEntidadRelacionada ?? existing?.idEntidadRelacionada,
            tipo: normalizeMediaType(remote.tipo),
            nombreArchivo: remote.nombreArchivo,
            mimeType: remote.mimeType,
            extension: remote.extension ?? existing?.extension ?? null,
            tamanoBytes: remote.tamanoBytes,
            checksumSha256: remote.checksumSha256 ?? existing?.checksumSha256 ?? null,
            // Conservar Blob si ya existe localmente en este dispositivo; en un nuevo dispositivo
            // queda undefined para cargarse bajo demanda solo cuando el usuario visualice la foto.
            blobData: existing?.blobData,
            fechaSeleccionPerfil: latestProfileSelection(existing?.fechaSeleccionPerfil, remote.fechaSeleccionPerfil),
            fechaSeleccionPerfilRemota: latestProfileSelection(existing?.fechaSeleccionPerfilRemota, remote.fechaSeleccionPerfil),
            urlRemota: resolveRemoteContentUrl(remote),
            rutaArchivoRemota: remote.rutaArchivo ?? existing?.rutaArchivoRemota ?? null,
            proveedorAlmacenamiento:
              remote.proveedorAlmacenamiento ?? existing?.proveedorAlmacenamiento ?? 'LocalFileSystem',
            estadoRemoto: remote.estado ?? 'Disponible',
            fechaCarga: remote.fechaCarga ?? remote.creadoEn ?? existing?.fechaCarga ?? now,
            idOperacionSubida: existing?.idOperacionSubida ?? null,
            estadoArchivo: 'subido',
            intentosSubida: existing?.intentosSubida ?? 0,
            ultimoErrorSubida: null,
            proximoIntentoSubida: null,
            errorSubidaPermanente: false,
            fechaCaptura: remote.fechaCaptura || existing?.fechaCaptura || now,
            origenFechaCaptura: remote.origenFechaCaptura ?? existing?.origenFechaCaptura,
            vistaCaptura: remote.vistaCaptura ?? existing?.vistaCaptura,
            condicionesCaptura: remote.condicionesCaptura ?? existing?.condicionesCaptura,
            createdAt: remote.creadoEn || existing?.createdAt || now,
            updatedAt: now,
            syncStatus: 'synced',
            serverVersion: remote.versionRegistro ?? 1,
            deletedAt: null
          };

          await db.media.put(record);
          applied++;
        }
      });

      return applied;
    } catch {
      return 0;
    }
  },

  async syncPendingMedia(options?: MediaSyncOptions): Promise<MediaSyncSummary> {
    if (activeMediaSync?.isCurrent()) {
      return await activeMediaSync.task;
    }

    const isCurrent = DatabaseManager.captureContext();
    const task = (async (): Promise<MediaSyncSummary> => {
      const summary: MediaSyncSummary = {
        uploadedCount: 0,
        deletedCount: 0,
        pulledCount: 0,
        errorCount: 0,
        skippedDuplicateCount: 0,
        skippedForeignRanchCount: 0,
        skippedBackoffCount: 0
      };

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        return summary;
      }
      if (!hasActiveAuthSession()) {
        return summary;
      }

      const allowedRanchSet = resolveAuthorizedRanchSet(options?.ranchIds);

      // 1. Recuperar subidas interrumpidas por cierre o reinicio previo de la aplicación
      await this.recoverInterruptedUploads();
      if (!isCurrent()) return summary;

      // 2. Subir fotografías elegibles en cola local (pendientes o errores recuperables con backoff cumplido)
      const nowIso = new Date().toISOString();
      const candidates = await db.media
        .where('estadoArchivo')
        .anyOf('pendiente_subida', 'error_subida')
        .filter((m) => !m.deletedAt)
        .toArray();

      // Orden FIFO por fecha de captura
      candidates.sort((a, b) => a.fechaCaptura.localeCompare(b.fechaCaptura));

      for (const item of candidates) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          summary.offlineInterrupted = true;
          return summary;
        }

        if (item.estadoArchivo === 'error_subida') {
          const recoverableLegacyScope = Boolean(item.ultimoErrorSubida?.includes(MISSING_MEDIA_SCOPE) &&
            mediaCattleId(item) && mediaCattleId(item) !== item.cattleId);
          if (item.errorSubidaPermanente && !recoverableLegacyScope) {
            continue;
          }
          if ((item.intentosSubida ?? 0) >= MAX_MEDIA_UPLOAD_RETRIES) {
            continue;
          }
          if (item.proximoIntentoSubida && item.proximoIntentoSubida > nowIso) {
            summary.skippedBackoffCount = (summary.skippedBackoffCount ?? 0) + 1;
            continue;
          }
        }

        if (!isCurrent()) return summary;
        const outcome = await startMediaUpload(item, allowedRanchSet);
        if (outcome === 'uploaded') {
          summary.uploadedCount++;
        } else if (outcome === 'duplicate_skipped') {
          summary.skippedDuplicateCount = (summary.skippedDuplicateCount ?? 0) + 1;
        } else if (outcome === 'foreign_ranch') {
          summary.skippedForeignRanchCount = (summary.skippedForeignRanchCount ?? 0) + 1;
        } else if (outcome === 'deferred_parent_pending') {
          summary.deferredDependencyCount = (summary.deferredDependencyCount ?? 0) + 1;
        } else if (outcome === 'auth_required') {
          summary.authRequired = true;
          return summary;
        } else if (outcome === 'offline') {
          summary.offlineInterrupted = true;
          return summary;
        } else {
          // Error aislado en esta fotografía: registrar y continuar sin bloquear las demás
          summary.errorCount++;
        }
      }

      // 3. Sincronizar bajas autorizadas de archivos multimedia en cola
      if (!isCurrent()) return summary;
      const mediaDeleteOps = await db.outbox
        .where('entidad')
        .equals('media')
        .filter((op) => op.tipoOperacion === 'DELETE' && op.estado !== 'confirmed' && op.estado !== 'failed' &&
          (!op.proximoIntento || op.proximoIntento <= nowIso))
        .toArray();

      for (const op of mediaDeleteOps) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          summary.offlineInterrupted = true;
          return summary;
        }

        if (!isCurrent()) return summary;
        if (inFlightMediaIds.has(mediaFlightKey(op.idEntidad))) continue;
        const local = await db.media.get(op.idEntidad);
        if (!isCurrent()) return summary;
        const scope = local ? await readMediaScope(local, op.idRancho) : undefined;
        const targetRanchId = scope?.ranchId ?? op.idRancho;
        if (!isCurrent()) return summary;
        if (local && scope?.withdrawn) {
          await holdWithdrawnMedia(local.id);
          summary.errorCount++;
          continue;
        }
        const waiting = local && scope && !local.remoteId && await hasUnconfirmedMediaDependency(local, scope);
        if (!isCurrent()) return summary;
        if (waiting) {
          summary.deferredDependencyCount = (summary.deferredDependencyCount ?? 0) + 1;
          continue;
        }
        if (!isRanchAllowed(targetRanchId, allowedRanchSet)) {
          summary.skippedForeignRanchCount = (summary.skippedForeignRanchCount ?? 0) + 1;
          continue;
        }

        const remoteId =
          typeof local?.remoteId === 'string'
            ? local.remoteId
            : typeof (op.payload as { id?: unknown } | null)?.id === 'string'
              ? String((op.payload as { id: string }).id)
              : null;

        if (!remoteId) {
          await OutboxRepository.discardOperation(op.idOperacion);
          continue;
        }

        try {
          const pendingCreate = local && !local.remoteId;
          let deletedVersion: number | undefined;
          if (pendingCreate && scope) {
            const form = new FormData();
            appendMediaIdentity(form, local, scope);
            form.append('confirmarBaja', 'true');
            const deleted = await mediaApi.upload(form);
            if (deleted?.idArchivo !== local.id || deleted.estado !== 'Eliminado' || !deleted.eliminadoEn) {
              throw new ApiError('El servidor no confirmó la baja de la fotografía.', 502);
            }
            deletedVersion = deleted.versionRegistro;
          } else {
            await mediaApi.remove(remoteId);
          }
          if (!isCurrent()) return summary;
          await db.transaction('rw', [db.media, db.outbox], async () => {
            await markMediaOutboxConfirmed(op.idEntidad, 'DELETE');
            const creates = await OutboxRepository.getByEntity('media', op.idEntidad);
            await db.outbox.bulkDelete(creates.filter((candidate) =>
              candidate.tipoOperacion === 'CREATE' && candidate.estado !== 'confirmed'
            ).map((candidate) => candidate.idOperacion));
            if (local) {
              await db.media.update(local.id, {
                estadoRemoto: 'Eliminado',
                blobData: undefined,
                serverVersion: deletedVersion ?? local.serverVersion,
                ultimoErrorSubida: null,
                proximoIntentoSubida: null,
                syncStatus: 'synced',
                updatedAt: new Date().toISOString()
              });
            }
          });
          summary.deletedCount++;
        } catch (err) {
          if (!isCurrent()) return summary;
          const status = err instanceof ApiError ? err.status : null;

          if (status === 401) {
            summary.authRequired = true;
            return summary;
          } else if (status === 0 || (typeof navigator !== 'undefined' && !navigator.onLine)) {
            summary.offlineInterrupted = true;
            return summary;
          } else if (status === 403 || status === 404 || status === 409 || status === 400) {
            const msg = 'El servidor rechazó la baja o la fotografía no está disponible para esta cuenta.';
            await db.outbox.update(op.idOperacion, {
              estado: 'failed',
              intentos: op.intentos + 1,
              ultimoError: msg,
              proximoIntento: null
            });
            await SyncMetadataRepository.recordError('media', {
              phase: 'media',
              message: msg,
              code: status,
              ranchId: targetRanchId
            });
            summary.errorCount++;
          } else {
            const msg = err instanceof Error ? err.message : 'Error al eliminar la fotografía remota.';
            const nextAttempt = op.intentos + 1;
            const nextRetry = computeNextRetryIso(
              nextAttempt,
              err instanceof ApiError ? err.retryAfterMs : null
            );
            await db.outbox.update(op.idOperacion, {
              estado: nextAttempt >= MAX_MEDIA_UPLOAD_RETRIES ? 'failed' : 'retryable',
              intentos: nextAttempt,
              ultimoError: msg,
              proximoIntento: nextAttempt >= MAX_MEDIA_UPLOAD_RETRIES ? null : nextRetry
            });
            summary.errorCount++;
          }
        }
      }

      // Las selecciones de archivos ya cargados son independientes de la carga binaria.
      if (!isCurrent() || !hasActiveAuthSession()) return summary;
      const selections = await db.outbox.where('entidad').equals('media').filter((op) =>
        op.tipoOperacion === 'UPDATE' && !op.requiereIntervencion &&
        (op.estado === 'pending' || op.estado === 'retryable') &&
        (!op.proximoIntento || op.proximoIntento <= nowIso)
      ).toArray();
      for (const op of selections) {
        if (!isCurrent() || !hasActiveAuthSession()) return summary;
        const local = await db.media.get(op.idEntidad);
        if (!isCurrent()) return summary;
        const selectedAt = (op.payload as { fechaSeleccionPerfil?: string } | null)?.fechaSeleccionPerfil;
        if (!local || local.deletedAt) {
          await db.outbox.update(op.idOperacion, {
            estado: 'failed', requiereIntervencion: true, ultimoError: 'La foto seleccionada ya no está disponible.',
            proximoIntento: null
          });
          continue;
        }
        const scope = await readMediaScope(local, op.idRancho);
        if (!isCurrent()) return summary;
        if (scope.withdrawn) {
          await holdWithdrawnMedia(local.id);
          summary.errorCount++;
          continue;
        }
        if (typeof local.remoteId !== 'string' || !selectedAt ||
            !isRanchAllowed(scope.ranchId, allowedRanchSet) ||
            await hasUnconfirmedMediaDependency(local, scope)) continue;
        if (!isCurrent() || !hasActiveAuthSession()) return summary;

        try {
          const confirmed = await mediaApi.selectProfilePhoto(local.remoteId, selectedAt);
          if (!isCurrent()) return summary;
          if (confirmed?.idArchivo !== local.remoteId || confirmed.idRancho !== op.idRancho ||
              !(Date.parse(confirmed.fechaSeleccionPerfil ?? '') >= Date.parse(selectedAt))) {
            throw new ApiError('El servidor no confirmó la selección de la foto de perfil.', 502);
          }
          await db.transaction('rw', [db.media, db.outbox], async () => {
            const current = await db.media.get(local.id);
            if (!current || current.deletedAt) return;
            await db.media.update(local.id, {
              fechaSeleccionPerfil: latestProfileSelection(current.fechaSeleccionPerfil, confirmed.fechaSeleccionPerfil),
              fechaSeleccionPerfilRemota: latestProfileSelection(current.fechaSeleccionPerfilRemota, confirmed.fechaSeleccionPerfil),
              serverVersion: Math.max(Number(current.serverVersion ?? 0), confirmed.versionRegistro)
            });
            await db.outbox.update(op.idOperacion, { estado: 'confirmed', ultimoError: null, proximoIntento: null });
          });
          summary.profileSelections = (summary.profileSelections ?? 0) + 1;
        } catch (error) {
          if (!isCurrent()) return summary;
          const status = error instanceof ApiError ? error.status : 0;
          if (status === 401) {
            summary.authRequired = true;
            return summary;
          }
          const permanent = status === 400 || status === 403 || status === 404;
          const attempts = op.intentos + 1;
          const failed = permanent || attempts >= MAX_MEDIA_UPLOAD_RETRIES;
          await db.outbox.update(op.idOperacion, {
            estado: failed ? 'failed' : 'retryable',
            intentos: attempts, requiereIntervencion: failed,
            categoriaError: status === 403 ? 'FORBIDDEN' : undefined,
            ultimoError: error instanceof Error ? error.message : 'No se pudo sincronizar la selección.',
            proximoIntento: failed ? null : computeNextRetryIso(attempts, error instanceof ApiError ? error.retryAfterMs : null)
          });
          summary.errorCount++;
        }
      }

      // 4. Descargar únicamente metadatos remotos (sin bajar binarios innecesarios)
      if (isCurrent() && !options?.skipPull) {
        summary.pulledCount = await this.pullRemoteMedia({
          ranchIds: options?.ranchIds
        });
      }

      return summary;
    })().finally(() => {
      if (activeMediaSync?.task === task) activeMediaSync = null;
    });

    activeMediaSync = { isCurrent, task };
    return await task;
  }
};
