import { readAuthSessionContext, sessionCanWriteRanch } from '../../auth-session-context';
import { generateUuid } from '../../uuid';
import { DatabaseManager, LocalDatabaseLockedError, StorageManager, db } from '../db';
import { StorageQuotaExceededError, isQuotaExceededError } from '../storage-monitor';
import { OutboxRepository } from './outbox.repository';
import { compareProfilePhotos, PHOTO_CAPTURE_LIMITS, type PhotoDocumentation } from '../../../types/media';
import type {
  LocalMedia,
  LocalWeighingAnalysisJob,
  WeighingJobState
} from '../schema';

export interface SaveMediaCaptureOptions extends PhotoDocumentation {
  fileOrBlob: Blob;
  tipo: 'FotoPerfil' | 'BoviScaleVision' | 'Documento';
  entidadRelacionada?: 'cattle' | 'weighings' | 'healthRecords';
  idEntidadRelacionada?: string;
  cattleId?: string;
  nombreArchivo?: string;
  ranchId?: string;
  requireActiveCattle?: boolean;
  crearTrabajoPesaje?: boolean;
  analysisRequest?: {
    idTrabajo: string;
    observaciones?: string;
    replaceMediaId?: string;
  };
  metadatosCaptura?: LocalWeighingAnalysisJob['metadatosCaptura'];
  fechaCaptura?: string;
}

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp'
]);

function requireMediaWritePermission(ranchId?: string): void {
  const session = readAuthSessionContext();
  const account = DatabaseManager.getActiveUserId();
  if ((account || session) && (!ranchId || (account && session?.idUsuario !== account) ||
      !sessionCanWriteRanch(session, ranchId))) {
    throw new Error('Tu rol no tiene permiso para guardar fotografías en el rancho del bovino.');
  }
}

async function stampProfileSelection(media: LocalMedia, previous: LocalMedia | undefined, now: string, created = false): Promise<LocalMedia> {
  if (previous?.id === media.id) return media;

  const previousTime = Date.parse(previous?.fechaSeleccionPerfil ?? '') || 0;
  const fechaSeleccionPerfil = new Date(Math.max(Date.parse(now), previousTime + 1)).toISOString();
  if (!created) await db.outbox.add(OutboxRepository.createOperationRecord({
    entidad: 'media',
    idEntidad: media.id,
    tipoOperacion: 'UPDATE',
    versionBase: media.serverVersion ?? null,
    idRancho: media.ranchId ?? null,
    payload: { fechaSeleccionPerfil }
  }));
  return { ...media, fechaSeleccionPerfil };
}

async function computeBlobSha256(blob: Blob): Promise<string | null> {
  try {
    if (
      typeof crypto === 'undefined' ||
      !crypto.subtle ||
      typeof crypto.subtle.digest !== 'function' ||
      typeof blob.arrayBuffer !== 'function'
    ) {
      return null;
    }
    const buffer = await blob.arrayBuffer();
    const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(hashBuffer);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

// La lectura del bovino y las fotos comparte la transacción de su llamador.
async function readMediaForCattle(
  cattleIds: string[],
  tipo?: LocalMedia['tipo'],
  ranchByCattleId?: ReadonlyMap<string, string>
): Promise<LocalMedia[]> {
  const requestedIds = new Set(cattleIds);
  const ids = [...requestedIds];
  if (ids.length === 0) return [];

  const animals = await db.cattle.bulkGet(ids);
  const scopes = new Map<string, { id: string; ranchId?: string; remoteId?: string }>();
  for (const [index, id] of ids.entries()) {
    const animal = animals[index];
    const requestedRanch = ranchByCattleId?.get(id);
    if (animal?.deletedAt || animal?.scopeRemoved || (requestedRanch && animal?.ranchId && requestedRanch !== animal.ranchId)) continue;
    scopes.set(id, { id, ranchId: animal?.ranchId ?? requestedRanch });
  }

  // Las versiones anteriores podían indexar la foto con el UUID remoto.
  for (const animal of animals) {
    if (!animal || typeof animal.remoteId !== 'string') continue;
    const scope = scopes.get(animal.id);
    if (scope?.ranchId && !scopes.has(animal.remoteId) && !requestedIds.has(animal.remoteId)) {
      scope.remoteId = animal.remoteId;
      scopes.set(animal.remoteId, scope);
    }
  }
  if (scopes.size === 0) return [];

  const rows = await db.media.where('cattleId').anyOf([...scopes.keys()])
    .filter((row) => !row.deletedAt && !row.scopeRemoved && (!tipo || row.tipo === tipo)).toArray();

  return rows.flatMap((row) => {
    const scope = row.cattleId && scopes.get(row.cattleId);
    if (!scope || (scope.ranchId && row.ranchId && row.ranchId !== scope.ranchId)) return [];
    // Un alias remoto solo acredita la relación si el archivo pertenece al rancho del bovino.
    const verifiedAlias = row.ranchId === scope.ranchId ? scope.remoteId : undefined;
    if (row.cattleId !== scope.id && row.cattleId !== verifiedAlias) return [];
    const relatedId = row.entidadRelacionada === 'cattle' ? row.idEntidadRelacionada : undefined;
    if (row.tipo === 'FotoPerfil' && relatedId && relatedId !== scope.id && relatedId !== verifiedAlias) return [];
    const normalizeRelation = verifiedAlias && relatedId === verifiedAlias;
    if (row.cattleId === scope.id && !normalizeRelation) return [row];
    return [{
      ...row,
      cattleId: scope.id,
      idEntidadRelacionada: normalizeRelation ? scope.id : row.idEntidadRelacionada
    }];
  });
}

export const MediaRepository = {
  async saveCapture(options: SaveMediaCaptureOptions): Promise<{
    media: LocalMedia;
    weighingJob?: LocalWeighingAnalysisJob;
    duplicated?: boolean;
  }> {
    const isCurrent = DatabaseManager.captureContext();
    requireMediaWritePermission(options.ranchId);
    const isProfile = options.tipo === 'FotoPerfil';
    const checkCattleScope = options.requireActiveCattle || (
      Boolean(DatabaseManager.getActiveUserId() || readAuthSessionContext()) && isProfile &&
      Boolean(options.cattleId || options.idEntidadRelacionada)
    );
    const MAX_SIZE_BYTES = PHOTO_CAPTURE_LIMITS.maxSizeBytes;
    const maxSizeMb = Math.round(MAX_SIZE_BYTES / (1024 * 1024));
    if (options.fileOrBlob.size === 0) {
      throw new Error('El archivo seleccionado está vacío.');
    }
    if (options.fileOrBlob.size > MAX_SIZE_BYTES) {
      throw new Error(`El archivo excede el límite máximo permitido de ${maxSizeMb} MB.`);
    }

    const mimeType = (options.fileOrBlob.type || '').trim().toLowerCase();
    const isImageCapture =
      options.tipo === 'BoviScaleVision' ||
      options.tipo === 'FotoPerfil' ||
      Boolean(options.crearTrabajoPesaje);

    if (isImageCapture && !ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) {
      throw new Error('Formato de imagen no compatible. Utiliza JPEG, PNG o WebP.');
    }

    const vistaCaptura = options.vistaCaptura?.trim() || null;
    const condicionesCaptura = options.condicionesCaptura?.trim() || null;
    if ((vistaCaptura?.length ?? 0) > 100 || (condicionesCaptura?.length ?? 0) > 500) {
      throw new Error('La vista admite hasta 100 caracteres y las condiciones hasta 500.');
    }
    const captureInstant = options.fechaCaptura ? new Date(options.fechaCaptura) : null;
    const origenFechaCaptura = options.origenFechaCaptura ?? 'registro';
    if ((captureInstant && !Number.isFinite(captureInstant.getTime())) || (origenFechaCaptura === 'captura' && !captureInstant)) {
      throw new Error('La fecha de captura no es válida.');
    }

    const normalizedMime = mimeType === 'image/jpg' ? 'image/jpeg' : mimeType || 'image/jpeg';
    const checksumSha256 = await computeBlobSha256(options.fileOrBlob);
    if (!isCurrent()) throw new LocalDatabaseLockedError();
    const preparedMediaId = generateUuid();
    const preparedUploadOpId = !options.crearTrabajoPesaje ? generateUuid() : null;
    const preparedJobId = options.analysisRequest?.idTrabajo ?? (options.crearTrabajoPesaje ? generateUuid() : null);

    try {
      return await db.transaction(
        'rw',
        checkCattleScope || isProfile
          ? [db.media, db.weighingAnalysisJobs, db.outbox, db.cattle]
          : [db.media, db.weighingAnalysisJobs, db.outbox],
        async () => {
          const now = new Date().toISOString();
          const extension = (normalizedMime.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
          const cattleUuid = options.cattleId || options.idEntidadRelacionada;
          const relatedId = options.idEntidadRelacionada ?? cattleUuid;
          if (checkCattleScope) {
            const animal = cattleUuid ? await db.cattle.get(cattleUuid) : undefined;
            if (!animal || animal.deletedAt || animal.scopeRemoved || animal.ranchId !== options.ranchId) {
              throw new Error('El animal ya no está disponible en este rancho.');
            }
          }
          requireMediaWritePermission(options.ranchId);
          const priorJob = options.analysisRequest ? await db.weighingAnalysisJobs.get(options.analysisRequest.idTrabajo) : undefined;
          const replaceMediaId = options.analysisRequest?.replaceMediaId;
          if (priorJob && (!replaceMediaId || priorJob.idMedia !== replaceMediaId || priorJob.idBovino !== cattleUuid ||
              (priorJob.ranchId && priorJob.ranchId !== options.ranchId) ||
              priorJob.estado === 'confirmado' || priorJob.estado === 'cancelado')) {
            throw new Error('La solicitud de análisis ya está vinculada a otra captura.');
          }
          if (replaceMediaId && !priorJob) throw new Error('La solicitud anterior ya no está disponible.');
          const selectProfile = isProfile && options.requireActiveCattle;
          const profiles = isProfile && cattleUuid
            ? (await readMediaForCattle([cattleUuid], 'FotoPerfil'))
              .filter((item) => item.ranchId === options.ranchId).sort(compareProfilePhotos)
            : undefined;
          const document = {
            fechaCaptura: captureInstant?.toISOString() ?? now,
            origenFechaCaptura,
            vistaCaptura,
            condicionesCaptura
          };

          if (preparedJobId && !cattleUuid) {
            throw new Error('Debe seleccionar un bovino antes de capturar evidencia para pesaje.');
          }

          // Deduplicación: evitar guardar y encolar dos veces exactamente la misma fotografía para el mismo animal
          if (!preparedJobId && cattleUuid && checksumSha256) {
            const matchesCapture = (m: LocalMedia) =>
              !m.deletedAt &&
              m.checksumSha256 === checksumSha256 &&
              m.tipo === options.tipo &&
              m.ranchId === options.ranchId &&
              m.entidadRelacionada === (options.entidadRelacionada || 'cattle') &&
              m.idEntidadRelacionada === relatedId &&
              (m.vistaCaptura ?? null) === vistaCaptura &&
              (m.condicionesCaptura ?? null) === condicionesCaptura &&
              (selectProfile || !captureInstant || (m.fechaCaptura === document.fechaCaptura && m.origenFechaCaptura === origenFechaCaptura));
            const existingForCattle = profiles
              ? profiles.find(matchesCapture)
              : await db.media.where('cattleId').equals(cattleUuid).filter(matchesCapture).first();

            if (existingForCattle) {
              const restored = existingForCattle.blobData ? existingForCattle : {
                ...existingForCattle, blobData: options.fileOrBlob
              };
              const selected = selectProfile ? await stampProfileSelection(restored, profiles?.[0], now) : restored;
              if (selected !== existingForCattle) await db.media.put({ ...selected, updatedAt: now });
              return { media: selected, duplicated: true };
            }
          }

          const mediaId = preparedMediaId;
          let uploadOperationId: string | null = null;
          if (!options.crearTrabajoPesaje) {
            const uploadOperation = OutboxRepository.createOperationRecord({
              idOperacion: preparedUploadOpId ?? undefined,
              entidad: 'media',
              idEntidad: mediaId,
              tipoOperacion: 'CREATE',
              versionBase: null,
              idRancho: options.ranchId ?? null,
              payload: {
                idMedia: mediaId,
                idRancho: options.ranchId ?? null,
                idAnimal: cattleUuid ?? null,
                entidadRelacionada: options.entidadRelacionada || 'cattle',
                idRegistro: relatedId ?? null,
                tipo: options.tipo,
                nombreArchivo:
                  options.nombreArchivo || `${options.tipo.toLowerCase()}-${mediaId}.${extension}`,
                mimeType: normalizedMime,
                tamanoBytes: options.fileOrBlob.size,
                checksumSha256,
                ...document
              }
            });
            await db.outbox.add(uploadOperation);
            uploadOperationId = uploadOperation.idOperacion;
          }

          const mediaRecord: LocalMedia = {
            id: mediaId,
            ranchId: options.ranchId,
            cattleId: cattleUuid,
            entidadRelacionada: options.entidadRelacionada || 'cattle',
            idEntidadRelacionada: relatedId,
            tipo: options.tipo,
            nombreArchivo:
              options.nombreArchivo || `${options.tipo.toLowerCase()}-${mediaId}.${extension}`,
            mimeType: normalizedMime,
            extension: `.${extension}`,
            tamanoBytes: options.fileOrBlob.size,
            checksumSha256,
            blobData: options.fileOrBlob,
            urlRemota: null,
            rutaArchivoRemota: null,
            proveedorAlmacenamiento: null,
            estadoRemoto: null,
            fechaCarga: null,
            idOperacionSubida: uploadOperationId,
            estadoArchivo: 'pendiente_subida',
            intentosSubida: 0,
            ultimoErrorSubida: null,
            proximoIntentoSubida: null,
            errorSubidaPermanente: false,
            ...document,
            createdAt: now,
            updatedAt: now,
            syncStatus: 'pending',
            serverVersion: null,
            deletedAt: null
          };

          const selected = selectProfile ? await stampProfileSelection(mediaRecord, profiles?.[0], now, true) : mediaRecord;
          await db.media.put(selected);

          let weighingJob: LocalWeighingAnalysisJob | undefined;

          if (preparedJobId && cattleUuid) {
            weighingJob = {
              idTrabajo: preparedJobId,
              idMediaAnterior: priorJob?.idMedia,
              idMedia: mediaId,
              idBovino: cattleUuid,
              ranchId: options.ranchId,
              idOperacion: null,
              estado: 'pendiente_de_analisis',
              pesoEstimadoKg: null,
              pesoConfirmadoKg: null,
              idPesajeConfirmado: null,
              confianzaModelo: null,
              versionModelo: null,
              observacionesModelo: null,
              metadatosCaptura: options.metadatosCaptura,
              observacionesSolicitud: options.analysisRequest?.observaciones,
              intentos: 0,
              ultimoError: null,
              codigoErrorHttp: null,
              proximoIntento: null,
              fechaCreacion: priorJob?.fechaCreacion ?? now,
              actualizadoEn: now,
              analizadoEn: null,
              completadoEn: null
            };

            await db.weighingAnalysisJobs.put(weighingJob);
          }

          return { media: selected, weighingJob };
        }
      );
    } catch (err) {
      if (isQuotaExceededError(err)) {
        throw new StorageQuotaExceededError(undefined, {
          cause: err,
          entityName: 'media'
        });
      }
      console.error('Error al persistir evidencia en IndexedDB:', err);
      throw new Error(
        err instanceof Error ? err.message : 'No se pudo guardar la evidencia localmente.',
        { cause: err }
      );
    }
  },

  async storeDownloadedPhoto(remoteId: string, blob: Blob): Promise<void> {
    const isCurrent = DatabaseManager.captureContext();
    if (!blob.size || blob.size > PHOTO_CAPTURE_LIMITS.maxSizeBytes ||
        !ALLOWED_IMAGE_MIME_TYPES.has(blob.type.toLowerCase())) return;
    const { usage, quota, percentage } = await StorageManager.getStorageEstimate();
    // La descarga bajo demanda es opcional. Deja espacio para cambios y archivos pendientes.
    if (!isCurrent() || (percentage ?? 0) >= 85 ||
        (usage !== undefined && quota !== undefined && usage + blob.size > quota * 0.85)) return;
    await db.transaction('rw', [db.media, db.cattle], async () => {
      const media = await db.media.where('remoteId').equals(remoteId).first() ?? await db.media.get(remoteId);
      if (!media || media.deletedAt || media.blobData || media.tipo === 'Documento' ||
          media.estadoArchivo !== 'subido' || media.tamanoBytes !== blob.size ||
          (media.remoteId ?? media.id) !== remoteId) return;
      const account = DatabaseManager.getActiveUserId();
      const session = readAuthSessionContext();
      if (account && (session?.idUsuario !== account ||
          !session.ranchos.some((ranch) => ranch.idRancho === media.ranchId))) return;
      const cattleId = media.cattleId || media.idEntidadRelacionada;
      const animal = cattleId ? await db.cattle.get(cattleId) ??
        await db.cattle.where('remoteId').equals(cattleId).first() : undefined;
      if (!isCurrent() || (cattleId && (!animal || animal.deletedAt || animal.scopeRemoved ||
          animal.ranchId !== media.ranchId))) return;
      await db.media.update(media.id, { blobData: blob });
    });
  },

  async getById(id: string): Promise<LocalMedia | undefined> {
    const record = await db.media.get(id);
    return record && !record.deletedAt ? record : undefined;
  },

  async getAllActive(options?: { cattleId?: string; tipo?: LocalMedia['tipo'] }): Promise<LocalMedia[]> {
    const { cattleId, tipo } = options ?? {};
    const rows = cattleId
      ? await db.transaction('r', [db.cattle, db.media], () => readMediaForCattle([cattleId], tipo))
      : await (tipo ? db.media.where('tipo').equals(tipo) : db.media.toCollection())
        .filter((row) => !row.deletedAt).toArray();

    return rows.sort((a, b) => b.fechaCaptura.localeCompare(a.fechaCaptura));
  },

  async getByCattleId(cattleId: string): Promise<LocalMedia[]> {
    return await this.getAllActive({ cattleId });
  },

  /**
   * Obtiene únicamente la foto de perfil más reciente para un conjunto acotado de bovinos
   * usando el índice `cattleId` (o `tipo`), evitando cargar en memoria los Blobs pesados
   * de `BoviScaleVision` o `Documento` ni animales fuera de la página visible.
   */
  async getProfilePhotosByCattleIds(
    cattleIds?: string[], ranchByCattleId?: ReadonlyMap<string, string>
  ): Promise<Map<string, LocalMedia>> {
    const map = new Map<string, LocalMedia>();
    if (cattleIds !== undefined && cattleIds.length === 0) {
      return map;
    }

    const rows = cattleIds
      ? await db.transaction('r', [db.cattle, db.media], () => readMediaForCattle(cattleIds, 'FotoPerfil', ranchByCattleId))
      : await db.media
          .where('tipo')
          .equals('FotoPerfil')
          .filter((m) => !m.deletedAt)
          .toArray();

    rows.sort(compareProfilePhotos);
    for (const item of rows) {
      const cid = item.cattleId || item.idEntidadRelacionada;
      if (cid && !map.has(cid) && (!ranchByCattleId || !item.ranchId || item.ranchId === ranchByCattleId.get(cid))) {
        map.set(cid, item);
      }
    }
    return map;
  },

  async getAllAnalysisJobs(): Promise<LocalWeighingAnalysisJob[]> {
    const jobs = await db.weighingAnalysisJobs
      .filter((j) => j.estado !== 'cancelado')
      .toArray();
    return jobs.sort((a, b) => b.fechaCreacion.localeCompare(a.fechaCreacion));
  },

  async getPendingAnalysisJobs(nowIso: string = new Date().toISOString()): Promise<LocalWeighingAnalysisJob[]> {
    const candidates = await db.weighingAnalysisJobs
      .where('estado')
      .anyOf('pendiente_de_analisis', 'error_analisis', 'cuota_excedida')
      .sortBy('fechaCreacion');

    return candidates.filter((job) => job.estado === 'pendiente_de_analisis' ||
      (job.proximoIntento != null && job.proximoIntento <= nowIso));
  },

  async recoverInterruptedJobs(activeInFlightIds: ReadonlySet<string>): Promise<number> {
    const now = new Date().toISOString();
    return await db.weighingAnalysisJobs.where('estado').equals('enviando_analisis')
      .filter((job) => !activeInFlightIds.has(job.idTrabajo))
      .modify({ estado: 'pendiente_de_analisis', actualizadoEn: now });
  },

  async markJobAnalyzing(idTrabajo: string): Promise<void> {
    await db.weighingAnalysisJobs.where(':id').equals(idTrabajo)
      .filter((job) => job.estado !== 'confirmado' && job.estado !== 'cancelado')
      .modify({
        estado: 'enviando_analisis',
        actualizadoEn: new Date().toISOString()
      });
  },

  async saveJobAnalysisResult(
    idTrabajo: string,
    result: {
      pesoEstimadoKg: number;
      confianzaModelo?: number | null;
      versionModelo?: string | null;
      observacionesModelo?: string | null;
      urlRemotaMedia?: string | null;
    }
  ): Promise<void> {
    await db.transaction('rw', [db.weighingAnalysisJobs, db.media], async () => {
      const job = await db.weighingAnalysisJobs.get(idTrabajo);
      if (!job || job.estado === 'confirmado' || job.estado === 'cancelado') return;

      const now = new Date().toISOString();
      await db.weighingAnalysisJobs.update(idTrabajo, {
        estado: 'pendiente_de_revision',
        pesoEstimadoKg: result.pesoEstimadoKg,
        confianzaModelo: result.confianzaModelo ?? null,
        versionModelo: result.versionModelo ?? null,
        observacionesModelo: result.observacionesModelo ?? null,
        ultimoError: null,
        codigoErrorHttp: null,
        proximoIntento: null,
        analizadoEn: now,
        actualizadoEn: now
      });

      await db.media.update(job.idMedia, {
        estadoArchivo: 'subido',
        urlRemota: result.urlRemotaMedia ?? null,
        ultimoErrorSubida: null,
        updatedAt: now
      });
    });
  },

  async markJobAnalysisError(
    idTrabajo: string,
    params: {
      errorMsg: string;
      httpStatus?: number | null;
      isQuotaExceeded?: boolean;
      nextRetryIso: string | null;
    }
  ): Promise<void> {
    await db.transaction('rw', db.weighingAnalysisJobs, async () => {
      const job = await db.weighingAnalysisJobs.get(idTrabajo);
      if (!job || job.estado === 'confirmado' || job.estado === 'cancelado') return;

      const now = new Date().toISOString();
      const nextState: WeighingJobState = params.isQuotaExceeded
        ? 'cuota_excedida'
        : 'error_analisis';

      await db.weighingAnalysisJobs.update(idTrabajo, {
        estado: nextState,
        intentos: job.intentos + 1,
        ultimoError: params.errorMsg,
        codigoErrorHttp: params.httpStatus ?? null,
        proximoIntento: params.nextRetryIso,
        actualizadoEn: now
      });
    });
  },

  async scheduleImmediateRetry(idTrabajo: string): Promise<void> {
    await db.weighingAnalysisJobs.where(':id').equals(idTrabajo)
      .filter((job) => !['confirmado', 'cancelado', 'enviando_analisis'].includes(job.estado))
      .modify({ estado: 'pendiente_de_analisis', proximoIntento: null, actualizadoEn: new Date().toISOString() });
  },

  async cancelAnalysisJob(idTrabajo: string): Promise<void> {
    await db.weighingAnalysisJobs.where(':id').equals(idTrabajo)
      .filter((job) => job.estado !== 'cancelado' && job.estado !== 'confirmado')
      .modify({
        estado: 'cancelado',
        proximoIntento: null,
        actualizadoEn: new Date().toISOString()
      });
  },
  async getPendingUploads(): Promise<LocalMedia[]> {
    return await db.media
      .where('estadoArchivo')
      .anyOf('pendiente_subida', 'error_subida')
      .filter((m) => !m.deletedAt)
      .toArray();
  },

  async getWeighingJobsByCattle(idBovino: string): Promise<LocalWeighingAnalysisJob[]> {
    const jobs = await db.weighingAnalysisJobs
      .where('idBovino')
      .equals(idBovino)
      .filter((j) => j.estado !== 'cancelado')
      .toArray();
    return jobs.sort((a, b) => b.fechaCreacion.localeCompare(a.fechaCreacion));
  },

  async getWeighingJobsByState(estado: WeighingJobState): Promise<LocalWeighingAnalysisJob[]> {
    return await db.weighingAnalysisJobs.where('estado').equals(estado).sortBy('fechaCreacion');
  },

  async softDeleteMedia(mediaId: string): Promise<void> {
    await db.transaction('rw', [db.media, db.outbox], async () => {
      const existing = await db.media.get(mediaId);
      if (!existing || existing.deletedAt) return;
      requireMediaWritePermission(existing.ranchId);

      const now = new Date().toISOString();
      const existingOps = await db.outbox
        .where('[entidad+idEntidad]')
        .equals(['media', mediaId])
        .toArray();
      const mayHaveUploaded =
        Boolean(existing.remoteId) ||
        existing.estadoArchivo === 'subido' || existing.estadoArchivo === 'subiendo' ||
        existingOps.some((op) => op.tipoOperacion === 'CREATE' &&
          (op.ultimoEnvioEn || ['confirmed', 'processing', 'unknown_result'].includes(op.estado)));

      if (!mayHaveUploaded) {
        const unconfirmedIds = existingOps
          .filter((op) => op.estado !== 'confirmed')
          .map((op) => op.idOperacion);
        if (unconfirmedIds.length > 0) {
          await db.outbox.bulkDelete(unconfirmedIds);
        }
        await db.media.update(mediaId, {
          deletedAt: now,
          updatedAt: now,
          syncStatus: 'synced'
        });
        return;
      }

      await db.media.update(mediaId, {
        deletedAt: now,
        updatedAt: now,
        syncStatus: 'pending'
      });

      const deleteOp = OutboxRepository.createOperationRecord({
        entidad: 'media',
        idEntidad: mediaId,
        tipoOperacion: 'DELETE',
        versionBase: existing.serverVersion ?? null,
        idRancho: existing.ranchId ?? null,
        payload: { id: existing.remoteId ?? existing.id }
      });

      await db.outbox.put(deleteOp);
    });
  }

};
