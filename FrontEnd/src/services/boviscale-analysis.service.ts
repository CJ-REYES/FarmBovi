import { ApiError, boviScaleApi, hasActiveAuthSession } from '../lib/api';
import { readAuthSessionContext, sessionCanWriteRanch } from '../lib/auth-session-context';
import { generateUuid } from '../lib/uuid';
import { DatabaseManager, LocalDatabaseLockedError, db } from '../lib/database/db';
import { CattleRepository } from '../lib/database/repositories/cattle.repository';
import { MediaRepository } from '../lib/database/repositories/media.repository';
import type { LocalCattle, LocalWeighing, LocalWeighingAnalysisJob } from '../lib/database/schema';
import type { AnimalPhotoType, PhotoDocumentation, StoredAnimalPhoto } from '../types/media';
import type {
  BoviScaleEstimationStep,
  EstimacionPesoBoviScaleDto,
  SolicitarEstimacionPesoPayload,
  Weighing
} from '../types/weighing';
import { isValidGuid } from './cattle.validation';
import { PhotoCaptureService, validatePhotoBlob } from './photo-capture.service';
import { MediaSyncEngine } from './sync/media-sync.engine';
import { WeighingService } from './weighing.service';

export interface RequestBoviScaleEstimationInput extends PhotoDocumentation {
  cattleId: string;
  /** Fotografía recién capturada/seleccionada (opcional si se pasa `existingMediaId`). */
  blob?: Blob;
  /** Identificador de una fotografía ya almacenada en IndexedDB. */
  existingMediaId?: string;
  tipo?: AnimalPhotoType;
  nombreArchivo?: string;
  fechaCaptura?: string;
  /** Reutilizar el mismo UUID al reintentar garantiza idempotencia en el backend .NET. */
  idSolicitud?: string;
  replaceLegacyEvidence?: boolean;
  anguloCaptura?: string;
  distanciaEstimadaCm?: number;
  observaciones?: string;
}

export interface RequestBoviScaleEstimationResult {
  ok: boolean;
  step: BoviScaleEstimationStep;
  idSolicitud: string;
  mediaId?: string;
  photo?: StoredAnimalPhoto;
  estimation?: EstimacionPesoBoviScaleDto;
  weighing?: LocalWeighing;
  domainWeighing?: Weighing;
  queuedOffline?: boolean;
  error?: string;
  httpStatus?: number | null;
  retryAfterMs?: number | null;
  retryable?: boolean;
}

export type PendingBoviScaleRequest = LocalWeighingAnalysisJob & { requiereNuevaEvidencia: boolean };

export interface BoviScaleQueueSummary {
  processedCount: number;
  errorCount: number;
  quotaExceeded: boolean;
}

const inFlightJobIds = new Set<string>();
const inFlightRequestIds = new Set<string>();
const MAX_ANALYSIS_ATTEMPTS = 12;
let queueProcessingLock = false;

function isValidBackendEstimationResponse(
  raw: unknown,
  expected: SolicitarEstimacionPesoPayload
): raw is EstimacionPesoBoviScaleDto {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.idPesaje === 'string' &&
    isValidGuid(r.idPesaje) &&
    sameIdentifier(r.idSolicitud, expected.idSolicitud) &&
    sameIdentifier(r.idAnimal, expected.idAnimal) &&
    sameIdentifier(r.idArchivoMultimedia, expected.idArchivo) &&
    typeof r.idRancho === 'string' &&
    isValidGuid(r.idRancho) &&
    (!expected.idRancho || sameIdentifier(r.idRancho, expected.idRancho)) &&
    r.origenPesaje === 'boviscale_ia' &&
    typeof r.pesoEstimadoKg === 'number' &&
    Number.isFinite(r.pesoEstimadoKg) &&
    r.pesoEstimadoKg > 0 &&
    typeof r.unidadPeso === 'string' &&
    r.unidadPeso.trim().toLowerCase() === 'kg'
  );
}

function sameIdentifier(actual: unknown, expected: string): boolean {
  return typeof actual === 'string' && actual.toLowerCase() === expected.toLowerCase();
}

function mapEstimationApiError(err: unknown): {
  message: string;
  httpStatus: number | null;
  retryAfterMs?: number | null;
  retryable: boolean;
} {
  if (err instanceof ApiError) {
    const status = err.status;
    if (err.errorCode === 'BOVISCALE_PROVIDER_NOT_CONFIGURED') {
      return {
        message: 'El administrador debe revisar la configuración del proveedor BoviScale antes de reintentar.',
        httpStatus: status,
        retryable: false
      };
    }
    if (err.errorCode === 'BOVISCALE_UPSTREAM_AUTH_FAILED') {
      return {
        message: 'La credencial del servicio BoviScale fue rechazada. El administrador debe corregir la configuración antes de volver a solicitar el análisis.',
        httpStatus: status,
        retryable: false
      };
    }
    if (status === 401) {
      return {
        message: 'Tu sesión JWT expiró. Inicia sesión nuevamente para solicitar la estimación.',
        httpStatus: 401,
        retryable: false
      };
    }
    if (status === 403) {
      return {
        message:
          err.message ||
          'No tienes permisos sobre el rancho del bovino para solicitar esta estimación.',
        httpStatus: 403,
        retryable: false
      };
    }
    if (status === 404) {
      return {
        message:
          err.message ||
          'El bovino o la fotografía no se encontraron sincronizados en el servidor.',
        httpStatus: 404,
        retryable: false
      };
    }
    if (status === 422) {
      return {
        message:
          err.message ||
          'El modelo de estimación no pudo procesar la fotografía. Captura una imagen más clara del bovino.',
        httpStatus: 422,
        retryable: false
      };
    }
    if (status === 413) {
      return {
        message:
          err.message ||
          'La fotografía supera el límite de tamaño del proveedor configurado. Selecciona una imagen JPEG, PNG o WebP más pequeña.',
        httpStatus: 413,
        retryable: false
      };
    }
    if (status === 429) {
      return {
        message:
          err.message ||
          'El servicio de estimación alcanzó su límite temporal de solicitudes. Intenta nuevamente más tarde.',
        httpStatus: 429,
        retryAfterMs: err.retryAfterMs,
        retryable: true
      };
    }
    if (status === 502 || status === 503 || status === 504 || status === 0) {
      return {
        message:
          status === 504
            ? 'El análisis no pudo completarse porque el servicio de estimación excedió el tiempo de espera.'
            : status === 0
              ? 'No fue posible establecer conexión con el servidor para completar el análisis.'
              : `El análisis no pudo completarse. ${err.message || 'El servicio de estimación de peso no está disponible.'}`,
        httpStatus: status,
        retryable: true
      };
    }
    return {
      message: err.message || `El servidor devolvió un error (HTTP ${status}) al procesar la estimación.`,
      httpStatus: status,
      retryable: status >= 500
    };
  }

  return {
    message:
      err instanceof Error && err.message
        ? err.message
        : 'No se pudo completar la estimación de peso.',
    httpStatus: null,
    retryable: true
  };
}

/**
 * Conserva la identidad y el contenido de la solicitud antes de iniciar el envío.
 */
async function saveAnalysisRequest(params: {
  idSolicitud: string;
  idMedia: string;
  idBovino: string;
  ranchId?: string;
  angulo?: string;
  distanciaEstimadaCm?: number;
  observaciones?: string;
}): Promise<LocalWeighingAnalysisJob> {
  const now = new Date().toISOString();
  const jobs = db.weighingAnalysisJobs;
  const job: LocalWeighingAnalysisJob = {
    idTrabajo: params.idSolicitud,
    idMedia: params.idMedia,
    idBovino: params.idBovino,
    ranchId: params.ranchId,
    idOperacion: null,
    estado: 'pendiente_de_analisis',
    pesoEstimadoKg: null,
    pesoConfirmadoKg: null,
    idPesajeConfirmado: null,
    confianzaModelo: null,
    versionModelo: null,
    observacionesModelo: null,
    observacionesSolicitud: params.observaciones?.trim() || undefined,
    metadatosCaptura: {
      angulo: params.angulo || 'Lateral 90°',
      distanciaEstimadaCm: params.distanciaEstimadaCm,
      dispositivo: typeof navigator !== 'undefined' ? navigator.platform : 'PWA'
    },
    intentos: 0,
    ultimoError: null,
    codigoErrorHttp: null,
    proximoIntento: null,
    fechaCreacion: now,
    actualizadoEn: now,
    analizadoEn: null,
    completadoEn: null
  };

  return db.transaction('rw', [jobs, db.media, db.cattle], async () => {
    const animal = await db.cattle.get(params.idBovino);
    const evidence = await db.media.get(params.idMedia);
    if (!animal || animal.deletedAt || animal.scopeRemoved || animal.ranchId !== params.ranchId ||
        !evidence || evidence.deletedAt || evidence.tipo !== 'BoviScaleVision' ||
        (evidence.ranchId && evidence.ranchId !== animal.ranchId) ||
        (evidence.cattleId || evidence.idEntidadRelacionada) !== animal.id) {
      throw new ApiError('El bovino o la fotografía ya no están disponibles en el rancho.', 409);
    }
    const existing = await jobs.get(params.idSolicitud);
    if (existing) return existing;
    await jobs.add(job);
    return job;
  });
}

async function markPendingJobCompletedIfExists(dto: EstimacionPesoBoviScaleDto): Promise<void> {
  if (!dto.idSolicitud) return;
  const now = new Date().toISOString();
  await db.weighingAnalysisJobs.where(':id').equals(dto.idSolicitud)
    .filter((job) => job.estado !== 'cancelado')
    .modify({
      estado: 'confirmado',
      pesoEstimadoKg: dto.pesoEstimadoKg,
      pesoConfirmadoKg: dto.pesoEstimadoKg,
      idPesajeConfirmado: dto.idPesaje,
      confianzaModelo: dto.confianzaModelo,
      versionModelo: dto.versionModelo,
      observacionesModelo: dto.observaciones,
      ultimoError: null,
      codigoErrorHttp: null,
      proximoIntento: null,
      analizadoEn: now,
      actualizadoEn: now,
      completadoEn: now
    });
}

async function reconcileLegacyResult(
  job: LocalWeighingAnalysisJob, animal: LocalCattle, evidenceId: string,
  isCurrent: () => boolean
): Promise<EstimacionPesoBoviScaleDto | null> {
  const evidence = await MediaRepository.getById(evidenceId);
  if (!isCurrent()) throw new LocalDatabaseLockedError();
  try {
    const result = await boviScaleApi.getEstimationByRequestId(job.idTrabajo);
    if (!isCurrent()) throw new LocalDatabaseLockedError();
    if (!isValidBackendEstimationResponse(result, {
      idSolicitud: job.idTrabajo, idAnimal: String(animal.remoteId ?? animal.id),
      idRancho: animal.ranchId, idArchivo: String(evidence?.remoteId ?? evidenceId)
    })) {
      throw new ApiError('El resultado anterior no corresponde a la solicitud guardada.', 502);
    }
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && error.errorCode === 'BOVISCALE_ESTIMATION_NOT_FOUND') {
      return null;
    }
    throw error;
  }
}

async function applyEstimationResult(
  dto: EstimacionPesoBoviScaleDto, isCurrent: () => boolean
) {
  const { local, weighing } = await WeighingService.recordConfirmedBoviScaleWeighing(dto);
  if (!isCurrent()) throw new LocalDatabaseLockedError();
  await markPendingJobCompletedIfExists(dto);
  if (!isCurrent()) throw new LocalDatabaseLockedError();
  return { weighing: local, domainWeighing: weighing };
}

export const BoviScaleAnalysisService = {
  calculateBackoffMs(attempts: number): number {
    const baseMs = 4000;
    const maxMs = 15 * 60 * 1000;
    const exponential = Math.min(maxMs, baseMs * Math.pow(2, attempts));
    const jitter = Math.floor(Math.random() * 1500);
    return exponential + jitter;
  },

  isJobInFlight(idTrabajo: string): boolean {
    return inFlightJobIds.has(idTrabajo) || inFlightRequestIds.has(idTrabajo);
  },

  async recordAnalysisFailure(
    job: LocalWeighingAnalysisJob,
    error: Pick<RequestBoviScaleEstimationResult, 'error' | 'httpStatus' | 'retryable' | 'retryAfterMs'>
  ): Promise<void> {
    const isQuota = error.httpStatus === 429;
    const backoffMs = Math.max(
      this.calculateBackoffMs(job.intentos),
      isQuota ? 5 * 60 * 1000 : 0,
      error.retryAfterMs && Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0
    );
    await MediaRepository.markJobAnalysisError(job.idTrabajo, {
      errorMsg: error.error || 'No se pudo completar el análisis BoviScale.',
      httpStatus: error.httpStatus ?? null,
      isQuotaExceeded: isQuota,
      nextRetryIso: error.retryable && job.intentos + 1 < MAX_ANALYSIS_ATTEMPTS
        ? new Date(Date.now() + backoffMs).toISOString()
        : null
    });
  },

  /**
   * Lista las solicitudes BoviScale pendientes o con error recuperable conservadas offline.
   */
  async getPendingOfflineRequests(cattleId?: string): Promise<PendingBoviScaleRequest[]> {
    const rows = cattleId
      ? await db.weighingAnalysisJobs
          .where('idBovino')
          .equals(cattleId)
          .filter((j) => j.estado !== 'confirmado' && j.estado !== 'cancelado')
          .toArray()
      : await db.weighingAnalysisJobs
          .filter((j) => j.estado !== 'confirmado' && j.estado !== 'cancelado')
          .toArray();

    const captures = await db.media.bulkGet(rows.map((row) => row.idMedia));
    const animals = await db.cattle.bulkGet(rows.map((row) => row.idBovino));
    return rows.flatMap((job, index) => {
      const capture = captures[index];
      const animal = animals[index];
      if (!animal || animal.deletedAt || animal.scopeRemoved || (job.ranchId && job.ranchId !== animal.ranchId)) {
        return [];
      }
      return [{ ...job, requiereNuevaEvidencia: capture?.tipo !== 'BoviScaleVision' || Boolean(capture.deletedAt) }];
    }).sort((a, b) => b.fechaCreacion.localeCompare(a.fechaCreacion));
  },

  async cancelOfflineRequest(idTrabajo: string): Promise<void> {
    if (this.isJobInFlight(idTrabajo)) return;
    await db.transaction('rw', [db.weighingAnalysisJobs, db.cattle], async () => {
      const job = await db.weighingAnalysisJobs.get(idTrabajo);
      if (!job || job.estado === 'confirmado' || this.isJobInFlight(idTrabajo)) return;
      const animal = await db.cattle.get(job.idBovino);
      const session = readAuthSessionContext();
      if (!animal || animal.scopeRemoved || animal.deletedAt || (job.ranchId && job.ranchId !== animal.ranchId) ||
          ((session || DatabaseManager.getActiveUserId()) && (!animal.ranchId || !sessionCanWriteRanch(session, animal.ranchId)))) {
        throw new Error('Tu rol no tiene permiso para cancelar esta solicitud.');
      }
      await MediaRepository.cancelAnalysisJob(idTrabajo);
    });
  },

  /**
   * Flujo completo React → Backend .NET (`POST /api/media/archivos` + `POST /api/boviscale/estimaciones`)
   * → API Python → MySQL → React (reutilizando `WeighingService` / `WeighingRepository`).
   * - Sin conexión: conserva fotografía + solicitud pendiente en IndexedDB sin inventar ningún peso.
   * - Nunca se comunica directamente con Python.
   */
  async requestWeightEstimation(
    input: RequestBoviScaleEstimationInput,
    onStepChange?: (step: BoviScaleEstimationStep) => void
  ): Promise<RequestBoviScaleEstimationResult> {
    const isCurrent = DatabaseManager.captureContext();
    const idSolicitud =
      input.idSolicitud && isValidGuid(input.idSolicitud)
        ? input.idSolicitud.toLowerCase()
        : generateUuid();

    if (input.tipo && input.tipo !== 'BoviScaleVision') {
      onStepChange?.('error_procesamiento');
      return {
        ok: false, step: 'error_procesamiento', idSolicitud, retryable: false,
        error: 'Selecciona una captura BoviScale para solicitar el análisis.'
      };
    }

    const cattleId = (input.cattleId || '').trim();
    if (!cattleId || !isValidGuid(cattleId)) {
      onStepChange?.('error_procesamiento');
      return {
        ok: false,
        step: 'error_procesamiento',
        idSolicitud,
        error: 'Debes seleccionar un animal válido antes de solicitar la estimación de peso.',
        retryable: false
      };
    }

    const animal = await CattleRepository.getById(cattleId);
    if (!isCurrent()) throw new LocalDatabaseLockedError();
    if (!animal || animal.deletedAt || animal.scopeRemoved) {
      onStepChange?.('error_procesamiento');
      return {
        ok: false,
        step: 'error_procesamiento',
        idSolicitud,
        error: 'El animal seleccionado no existe o está desactivado en el dispositivo.',
        retryable: false
      };
    }

    const session = readAuthSessionContext();
    if ((session || DatabaseManager.getActiveUserId()) && (!animal.ranchId ||
        !sessionCanWriteRanch(session, animal.ranchId))) {
      onStepChange?.('error_procesamiento');
      return {
        ok: false, step: 'error_procesamiento', idSolicitud, httpStatus: 403, retryable: false,
        error: 'Tu rol no tiene permiso para registrar estimaciones en el rancho del bovino.'
      };
    }

    if (!input.blob && !input.existingMediaId) {
      onStepChange?.('error_procesamiento');
      return {
        ok: false,
        step: 'error_procesamiento',
        idSolicitud,
        error: 'Debes capturar o seleccionar una fotografía antes de solicitar la estimación.',
        retryable: false
      };
    }

    if (input.blob) {
      const validation = validatePhotoBlob(input.blob);
      if (!validation.valid) {
        onStepChange?.('error_procesamiento');
        return {
          ok: false,
          step: 'error_procesamiento',
          idSolicitud,
          error: validation.error || 'La fotografía seleccionada no es válida.',
          retryable: false
        };
      }

    }

    if (inFlightRequestIds.has(idSolicitud)) {
      return {
        ok: false,
        step: 'procesando_estimacion',
        idSolicitud,
        error: 'Ya existe una solicitud de estimación en curso para esta fotografía.',
        retryable: false
      };
    }
    inFlightRequestIds.add(idSolicitud);

    let resolvedMediaId = input.existingMediaId;
    let resolvedPhoto: StoredAnimalPhoto | undefined;
    let job: LocalWeighingAnalysisJob | undefined;

    try {
      onStepChange?.('fotografia_validada');
      let previousMediaId: string | undefined;
      if (input.replaceLegacyEvidence) {
        const previous = await db.weighingAnalysisJobs.get(idSolicitud);
        if (!isCurrent()) throw new LocalDatabaseLockedError();
        const previousMedia = previous ? await MediaRepository.getById(previous.idMedia) : null;
        if (!isCurrent() || !previous || previous.idBovino !== cattleId ||
            (previous.ranchId && previous.ranchId !== animal.ranchId) ||
            previous.estado === 'cancelado' || previousMedia?.tipo === 'BoviScaleVision' ||
            !input.blob || input.existingMediaId) {
          throw new ApiError('La solicitud anterior no admite la sustitución de evidencia.', 409);
        }
        if (!navigator.onLine || !hasActiveAuthSession()) {
          throw new ApiError('Conéctate y autoriza tu sesión para comprobar la solicitud anterior antes de sustituir la foto.', 0);
        }
        const recovered = await reconcileLegacyResult(previous, animal, previous.idMedia, isCurrent);
        if (recovered) {
          const recorded = await applyEstimationResult(recovered, isCurrent);
          onStepChange?.('pesaje_registrado');
          return {
            ok: true, step: 'pesaje_registrado', idSolicitud, mediaId: previous.idMedia,
            estimation: recovered, ...recorded
          };
        }
        previousMediaId = previous.idMedia;
      }
      // 1. Persistir localmente la fotografía en IndexedDB (o recuperar existente)
      if (input.existingMediaId) {
        const existingMedia = await MediaRepository.getById(input.existingMediaId);
        if (!isCurrent()) throw new LocalDatabaseLockedError();
        if (!existingMedia || existingMedia.deletedAt || existingMedia.tipo !== 'BoviScaleVision' ||
            (existingMedia.ranchId && existingMedia.ranchId !== animal.ranchId) ||
            (existingMedia.cattleId || existingMedia.idEntidadRelacionada) !== cattleId) {
          onStepChange?.('error_procesamiento');
          return {
            ok: false,
            step: 'error_procesamiento',
            idSolicitud,
            error: 'Selecciona una captura BoviScale disponible para este bovino.',
            retryable: false
          };
        }
        resolvedMediaId = existingMedia.id;
        resolvedPhoto = PhotoCaptureService.toStoredPhoto(existingMedia);
      } else if (input.blob) {
        const saved = await PhotoCaptureService.savePhoto({
          blob: input.blob,
          deferUpload: true,
          analysisRequest: {
            idTrabajo: idSolicitud,
            observaciones: input.observaciones?.trim() || undefined,
            replaceMediaId: previousMediaId
          },
          metadatosCaptura: {
            angulo: input.anguloCaptura || 'Lateral 90°',
            distanciaEstimadaCm: input.distanciaEstimadaCm,
            dispositivo: navigator.platform
          },
          cattleId,
          tipo: 'BoviScaleVision',
          nombreArchivo: input.nombreArchivo,
          fechaCaptura: input.fechaCaptura,
          origenFechaCaptura: input.origenFechaCaptura,
          vistaCaptura: input.vistaCaptura,
          condicionesCaptura: input.condicionesCaptura
        });
        resolvedMediaId = saved.photo.id;
        resolvedPhoto = saved.photo;
      }
      if (!isCurrent()) throw new LocalDatabaseLockedError();

      if (!resolvedMediaId) {
        onStepChange?.('error_procesamiento');
        return {
          ok: false,
          step: 'error_procesamiento',
          idSolicitud,
          error: 'No se pudo preparar la fotografía para el análisis.',
          retryable: false
        };
      }

      // 2. Conservar la solicitud antes de iniciar cualquier envío.
      const savedJob = await saveAnalysisRequest({
        idSolicitud,
        idMedia: resolvedMediaId,
        idBovino: cattleId,
        ranchId: animal.ranchId,
        angulo: input.anguloCaptura,
        distanciaEstimadaCm: input.distanciaEstimadaCm,
        observaciones: input.observaciones
      });
      if (!isCurrent()) throw new LocalDatabaseLockedError();
      if (savedJob.estado === 'cancelado' || savedJob.idMedia !== resolvedMediaId ||
          savedJob.idBovino !== cattleId || (savedJob.ranchId && savedJob.ranchId !== animal.ranchId)) {
        onStepChange?.('error_procesamiento');
        return {
          ok: false,
          step: 'error_procesamiento',
          idSolicitud,
          mediaId: resolvedMediaId,
          photo: resolvedPhoto,
          error: 'La solicitud fue cancelada o está vinculada con otra fotografía o bovino.',
          httpStatus: 409,
          retryable: false
        };
      }
      job = savedJob;
      const isOnline = typeof navigator !== 'undefined' && navigator.onLine;
      if (!isOnline) {
        onStepChange?.('error_procesamiento');
        return {
          ok: false,
          step: 'error_procesamiento',
          idSolicitud,
          mediaId: resolvedMediaId,
          photo: resolvedPhoto,
          queuedOffline: true,
          error:
            'Sin conexión: el análisis BoviScale requiere conexión con el servidor. La fotografía y la solicitud pendiente quedaron guardadas localmente para recuperarse al reconectar.',
          httpStatus: 0,
          retryable: true
        };
      }

      if (!hasActiveAuthSession()) {
        onStepChange?.('error_procesamiento');
        return {
          ok: false,
          step: 'error_procesamiento',
          idSolicitud,
          mediaId: resolvedMediaId,
          photo: resolvedPhoto,
          queuedOffline: readAuthSessionContext()?.authMode === 'offline-local',
          error: readAuthSessionContext()?.authMode === 'offline-local'
            ? 'Pendiente de análisis. El envío se reanudará cuando se autorice tu sesión.'
            : 'Inicia sesión para enviar la fotografía y solicitar la estimación de peso.',
          httpStatus: 401,
          retryable: false
        };
      }

      const clientCapabilities = await boviScaleApi.getClientCapabilities();
      if (!isCurrent()) throw new LocalDatabaseLockedError();
      let currentMedia = await MediaRepository.getById(resolvedMediaId);
      if (!isCurrent()) throw new LocalDatabaseLockedError();
      if (!currentMedia || currentMedia.deletedAt) {
        throw new ApiError('La fotografía fue retirada antes de solicitar la estimación.', 404);
      }
      const photoSizeBytes = Math.max(
        input.blob?.size ?? 0,
        currentMedia.tamanoBytes,
        currentMedia.blobData?.size ?? 0
      );
      if (clientCapabilities.maxPhotoBytes !== null && photoSizeBytes > clientCapabilities.maxPhotoBytes) {
        const limitMiB = clientCapabilities.maxPhotoBytes / (1024 * 1024);
        throw new ApiError(`El proveedor configurado acepta fotografías de hasta ${limitMiB} MiB. Selecciona una imagen JPEG, PNG o WebP más pequeña.`, 413);
      }

      await MediaRepository.markJobAnalyzing(idSolicitud);
      if (!isCurrent()) throw new LocalDatabaseLockedError();

      // 3. Asegurar que la fotografía esté subida al backend .NET
      if (currentMedia.estadoArchivo !== 'subido') {
        const uploadOutcome = await MediaSyncEngine.syncSingleMedia(currentMedia.id);
        if (!isCurrent()) throw new LocalDatabaseLockedError();
        currentMedia = await MediaRepository.getById(resolvedMediaId);
        if (!isCurrent()) throw new LocalDatabaseLockedError();
        if (currentMedia) {
          resolvedPhoto = PhotoCaptureService.toStoredPhoto(currentMedia);
        }
        if (!uploadOutcome.synced || !currentMedia || currentMedia.estadoArchivo !== 'subido') {
          const error = uploadOutcome.error ||
            'No fue posible subir la fotografía al servidor antes de solicitar la estimación.';
          await this.recordAnalysisFailure(job, { error, retryable: true });
          onStepChange?.('error_procesamiento');
          return {
            ok: false,
            step: 'error_procesamiento',
            idSolicitud,
            mediaId: resolvedMediaId,
            photo: resolvedPhoto,
            error,
            retryable: true
          };
        }
      }

      const remoteMediaId = String(currentMedia?.remoteId || resolvedMediaId);
      const remoteAnimalId = String(animal.remoteId || animal.id);
      const ranchId = animal.ranchId || currentMedia?.ranchId;

      const payload: SolicitarEstimacionPesoPayload = {
        idSolicitud,
        idAnimal: remoteAnimalId,
        idRancho: ranchId && isValidGuid(ranchId) ? ranchId : undefined,
        idArchivo: remoteMediaId,
        fechaPesaje: currentMedia?.fechaCaptura,
        anguloCaptura: job.metadatosCaptura?.angulo?.trim() || undefined,
        distanciaEstimadaCm: job.metadatosCaptura?.distanciaEstimadaCm,
        observaciones: job.observacionesSolicitud
      };

      const currentAnimal = await CattleRepository.getById(cattleId);
      if (!isCurrent()) throw new LocalDatabaseLockedError();
      if (!currentAnimal || currentAnimal.deletedAt || currentAnimal.scopeRemoved || currentAnimal.ranchId !== ranchId) {
        throw new ApiError('El bovino cambió de rancho antes de enviar la solicitud.', 409);
      }
      if (!hasActiveAuthSession()) throw new ApiError('La sesión requiere autorización antes del análisis.', 401);

      // 4. Solicitar estimación al backend .NET (que invoca Python y persiste en MySQL)
      onStepChange?.('solicitud_enviada');
      onStepChange?.('procesando_estimacion');

      let responseDto: EstimacionPesoBoviScaleDto;
      try {
        responseDto = await boviScaleApi.requestEstimation(payload, clientCapabilities.requestTimeoutMs);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409 || !job.idMediaAnterior || !isCurrent()) throw error;
        const recovered = await reconcileLegacyResult(job, animal, job.idMediaAnterior, isCurrent);
        if (!recovered) throw error;
        const recorded = await applyEstimationResult(recovered, isCurrent);
        onStepChange?.('pesaje_registrado');
        return {
          ok: true, step: 'pesaje_registrado', idSolicitud, mediaId: job.idMediaAnterior,
          estimation: recovered, ...recorded
        };
      }
      if (!isCurrent()) throw new LocalDatabaseLockedError();

      if (!isValidBackendEstimationResponse(responseDto, payload)) {
        const error = 'El servidor devolvió una respuesta incompleta o que no corresponde a la solicitud de estimación.';
        await this.recordAnalysisFailure(job, { error, httpStatus: 502, retryable: true });
        onStepChange?.('error_procesamiento');
        return {
          ok: false,
          step: 'error_procesamiento',
          idSolicitud,
          mediaId: resolvedMediaId,
          photo: resolvedPhoto,
          error,
          httpStatus: 502,
          retryable: true
        };
      }

      onStepChange?.('estimacion_recibida');

      // 5. Reutilizar WeighingService + WeighingRepository para registrar el pesaje en el historial local
      const recorded = await applyEstimationResult(responseDto, isCurrent);

      onStepChange?.('pesaje_registrado');

      return {
        ok: true,
        step: 'pesaje_registrado',
        idSolicitud,
        mediaId: resolvedMediaId,
        photo: resolvedPhoto,
        estimation: responseDto,
        ...recorded
      };
    } catch (err) {
      if (!isCurrent()) throw new LocalDatabaseLockedError();
      const mapped = mapEstimationApiError(err);
      if (job) {
        await this.recordAnalysisFailure(job, { ...mapped, error: mapped.message });
        if (!isCurrent()) throw new LocalDatabaseLockedError();
      }
      onStepChange?.('error_procesamiento');
      return {
        ok: false,
        step: 'error_procesamiento',
        idSolicitud,
        mediaId: resolvedMediaId,
        photo: resolvedPhoto,
        error: mapped.message,
        httpStatus: mapped.httpStatus,
        retryAfterMs: mapped.retryAfterMs,
        retryable: mapped.retryable
      };
    } finally {
      inFlightRequestIds.delete(idSolicitud);
    }
  },

  async analyzeSingleJob(idTrabajo: string): Promise<{
    processed: boolean;
    quotaExceeded: boolean;
    result?: RequestBoviScaleEstimationResult;
  }> {
    const isCurrent = DatabaseManager.captureContext();
    if (inFlightJobIds.has(idTrabajo)) {
      return { processed: false, quotaExceeded: false };
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return { processed: false, quotaExceeded: false };
    }

    if (!hasActiveAuthSession()) {
      return { processed: false, quotaExceeded: false };
    }

    const job = await db.weighingAnalysisJobs.get(idTrabajo);
    if (!isCurrent() || !job || this.isJobInFlight(idTrabajo)) {
      return { processed: false, quotaExceeded: false };
    }

    if (
      job.estado === 'confirmado' ||
      job.estado === 'cancelado' ||
      job.estado === 'pendiente_de_revision' ||
      job.estado === 'enviando_analisis'
    ) {
      return { processed: false, quotaExceeded: false };
    }

    const evidence = await MediaRepository.getById(job.idMedia);
    if (!isCurrent() || this.isJobInFlight(idTrabajo) || evidence?.tipo !== 'BoviScaleVision') {
      return { processed: false, quotaExceeded: false };
    }

    inFlightJobIds.add(idTrabajo);

    try {
      await MediaRepository.markJobAnalyzing(idTrabajo);
      if (!isCurrent()) return { processed: false, quotaExceeded: false };

      const res = await this.requestWeightEstimation({
        cattleId: job.idBovino,
        existingMediaId: job.idMedia,
        idSolicitud: job.idTrabajo,
        anguloCaptura: job.metadatosCaptura?.angulo,
        distanciaEstimadaCm: job.metadatosCaptura?.distanciaEstimadaCm,
        observaciones: job.observacionesSolicitud
      });
      if (!isCurrent()) return { processed: false, quotaExceeded: false };

      if (!res.ok || !res.estimation) {
        const current = await db.weighingAnalysisJobs.get(idTrabajo);
        if (isCurrent() && current?.estado === 'enviando_analisis') {
          await this.recordAnalysisFailure(current, res);
        }
        return { processed: false, quotaExceeded: res.httpStatus === 429, result: res };
      }

      return { processed: true, quotaExceeded: false, result: res };
    } catch (error) {
      if (isCurrent()) throw error;
      return { processed: false, quotaExceeded: false };
    } finally {
      inFlightJobIds.delete(idTrabajo);
    }
  },

  async processPendingQueue(options?: {
    ranchIds?: readonly string[];
  }): Promise<BoviScaleQueueSummary> {
    const isCurrent = DatabaseManager.captureContext();
    const summary: BoviScaleQueueSummary = {
      processedCount: 0,
      errorCount: 0,
      quotaExceeded: false
    };

    if (queueProcessingLock) return summary;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return summary;
    if (!hasActiveAuthSession()) return summary;

    const allowedRanches =
      options?.ranchIds !== undefined
        ? new Set(options.ranchIds.filter((id) => isValidGuid(id)))
        : null;

    queueProcessingLock = true;
    try {
      await MediaRepository.recoverInterruptedJobs(new Set([...inFlightJobIds, ...inFlightRequestIds]));
      if (!isCurrent()) return summary;
      const pendingJobs = await MediaRepository.getPendingAnalysisJobs();

      for (const job of pendingJobs) {
        if (!isCurrent()) break;
        if (job.intentos >= MAX_ANALYSIS_ATTEMPTS) continue;
        if (allowedRanches !== null && (!job.ranchId || !allowedRanches.has(job.ranchId))) {
          continue;
        }

        const evidence = await MediaRepository.getById(job.idMedia);
        if (!isCurrent()) break;
        if (evidence?.tipo !== 'BoviScaleVision') continue;
        const outcome = await this.analyzeSingleJob(job.idTrabajo);
        if (outcome.processed) {
          summary.processedCount++;
        } else {
          summary.errorCount++;
        }
        if (outcome.quotaExceeded) {
          summary.quotaExceeded = true;
          break;
        }
      }
      return summary;
    } catch (error) {
      if (isCurrent()) throw error;
      return summary;
    } finally {
      queueProcessingLock = false;
    }
  },

  async retryImmediately(idTrabajo: string): Promise<RequestBoviScaleEstimationResult | undefined> {
    const isCurrent = DatabaseManager.captureContext();
    await MediaRepository.scheduleImmediateRetry(idTrabajo);
    if (!isCurrent()) return undefined;
    const outcome = await this.analyzeSingleJob(idTrabajo);
    return outcome.result;
  }
};
