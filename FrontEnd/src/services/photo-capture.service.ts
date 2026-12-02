import { hasActiveAuthSession } from '../lib/api';
import { DatabaseManager, LocalDatabaseLockedError, StorageManager } from '../lib/database/db';
import { CattleRepository } from '../lib/database/repositories/cattle.repository';
import { MediaRepository, type SaveMediaCaptureOptions } from '../lib/database/repositories/media.repository';
import { OutboxRepository } from '../lib/database/repositories/outbox.repository';
import type { LocalMedia } from '../lib/database/schema';
import type { Cattle } from '../types/cattle';
import {
  MEDIA_BACKEND_DEPENDENCY,
  PHOTO_CAPTURE_LIMITS,
  type AnimalPhotoType,
  type PhotoStorageSummary,
  type PhotoDocumentation,
  type StoredAnimalPhoto
} from '../types/media';
import { CattleService } from './cattle.service';
import { isValidGuid } from './cattle.validation';
import { MediaSyncEngine } from './sync/media-sync.engine';

export interface PhotoValidationResult {
  valid: boolean;
  error?: string;
}

export interface SaveAnimalPhotoInput extends PhotoDocumentation {
  /** Guarda la foto en IndexedDB y deja el envío al flujo que la solicitó. */
  deferUpload?: boolean;
  analysisRequest?: SaveMediaCaptureOptions['analysisRequest'];
  metadatosCaptura?: SaveMediaCaptureOptions['metadatosCaptura'];
  blob: Blob;
  cattleId: string;
  expectedRanchId?: string;
  tipo: AnimalPhotoType;
  nombreArchivo?: string;
  fechaCaptura?: string;
}

export interface SaveAnimalPhotoResult {
  photo: StoredAnimalPhoto;
  synced: boolean;
  duplicated?: boolean;
  syncMessage: string;
}

export interface LoadPhotosResult {
  photos: StoredAnimalPhoto[];
  animals: Cattle[];
  storage: PhotoStorageSummary;
  backendNotice: string;
}

export function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

export function validatePhotoBlob(fileOrBlob: Blob | null | undefined): PhotoValidationResult {
  if (!fileOrBlob) {
    return { valid: false, error: 'Debes capturar o seleccionar una fotografía.' };
  }

  if (fileOrBlob.size <= 0) {
    return { valid: false, error: 'El archivo seleccionado está vacío (0 bytes).' };
  }

  if (fileOrBlob.size > PHOTO_CAPTURE_LIMITS.maxSizeBytes) {
    const maxMb = Math.round(PHOTO_CAPTURE_LIMITS.maxSizeBytes / (1024 * 1024));
    return {
      valid: false,
      error: `La fotografía supera el límite máximo permitido de ${maxMb} MB (${formatBytesHuman(fileOrBlob.size)}).`
    };
  }

  const normalizedMime = (fileOrBlob.type || '').trim().toLowerCase().replace('image/jpg', 'image/jpeg');
  if (!PHOTO_CAPTURE_LIMITS.allowedMimeTypes.includes(normalizedMime)) {
    return {
      valid: false,
      error: 'Formato de imagen no compatible. Utiliza únicamente archivos JPEG, PNG o WebP.'
    };
  }

  return { valid: true };
}

export interface CapturedPhotoResult {
  blob: Blob;
  width?: number;
  height?: number;
  captureMode: 'native-sensor' | 'video-frame';
}

interface BrowserPhotoCapabilities {
  imageWidth?: { min: number; max: number; step?: number };
  imageHeight?: { min: number; max: number; step?: number };
}

interface BrowserImageCapture {
  getPhotoCapabilities?: () => Promise<BrowserPhotoCapabilities>;
  takePhoto: (photoSettings?: { imageWidth?: number; imageHeight?: number }) => Promise<Blob>;
}

type BrowserImageCaptureConstructor = new (track: MediaStreamTrack) => BrowserImageCapture;

async function readImageBlobDimensions(
  blob: Blob
): Promise<{ width: number; height: number } | undefined> {
  if (typeof createImageBitmap !== 'function') {
    return undefined;
  }

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    return { width: bitmap.width, height: bitmap.height };
  } catch {
    return undefined;
  } finally {
    bitmap?.close();
  }
}

/**
 * Captura un fotograma del `<video>` activo en su resolución nativa completa
 * (sin reescalado artificial ni Base64) y libera el framebuffer inmediatamente.
 */
export async function captureVideoFrameAsBlob(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement
): Promise<{ blob: Blob; width: number; height: number }> {
  const targetWidth = video.videoWidth || 1280;
  const targetHeight = video.videoHeight || 720;

  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error('No se pudo inicializar el contexto gráfico para capturar la fotografía.');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(video, 0, 0, targetWidth, targetHeight);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => {
        if (result) {
          resolve(result);
        } else {
          reject(new Error('No fue posible generar la imagen binaria desde la cámara.'));
        }
      },
      'image/jpeg',
      PHOTO_CAPTURE_LIMITS.jpegQuality
    );
  });

  // Liberar el framebuffer del canvas inmediatamente para no retener memoria
  canvas.width = 0;
  canvas.height = 0;

  return { blob, width: targetWidth, height: targetHeight };
}

/**
 * Captura la fotografía con la máxima calidad que permita el hardware de la cámara:
 * 1. Usa `ImageCapture.takePhoto()` con las máximas dimensiones del sensor (`getPhotoCapabilities`)
 *    cuando el navegador/dispositivo lo soporta (resolución fotográfica nativa completa).
 * 2. Si el navegador no soporta `ImageCapture` (p. ej. Safari/iOS/Firefox) o el controlador rechaza
 *    la foto nativa, captura el fotograma completo del `<video>` en su resolución nativa sin recorte.
 */
export async function captureHighestQualityPhoto(
  stream: MediaStream | null,
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement
): Promise<CapturedPhotoResult> {
  const videoTrack =
    stream && typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks()[0] : undefined;

  if (videoTrack && typeof window !== 'undefined' && 'ImageCapture' in window) {
    const ImageCaptureCtor = (
      window as unknown as { ImageCapture?: BrowserImageCaptureConstructor }
    ).ImageCapture;

    if (typeof ImageCaptureCtor === 'function') {
      try {
        const imageCapture = new ImageCaptureCtor(videoTrack);
        let photoSettings: { imageWidth?: number; imageHeight?: number } | undefined;

        if (typeof imageCapture.getPhotoCapabilities === 'function') {
          try {
            const caps = await imageCapture.getPhotoCapabilities();
            const maxW = caps.imageWidth?.max;
            const maxH = caps.imageHeight?.max;
            if (typeof maxW === 'number' && typeof maxH === 'number' && maxW > 0 && maxH > 0) {
              photoSettings = { imageWidth: maxW, imageHeight: maxH };
            }
          } catch {
            // Continuar con takePhoto() usando resolución fotográfica nativa por defecto
          }
        }

        let rawBlob: Blob | null = null;
        try {
          rawBlob = photoSettings
            ? await imageCapture.takePhoto(photoSettings)
            : await imageCapture.takePhoto();
        } catch {
          if (photoSettings) {
            rawBlob = await imageCapture.takePhoto();
          }
        }

        if (rawBlob && rawBlob.size > 0) {
          const normalizedBlob = rawBlob.type
            ? rawBlob
            : new Blob([rawBlob], { type: 'image/jpeg' });
          if (validatePhotoBlob(normalizedBlob).valid) {
            const dims = await readImageBlobDimensions(normalizedBlob);
            return {
              blob: normalizedBlob,
              width: dims?.width ?? photoSettings?.imageWidth,
              height: dims?.height ?? photoSettings?.imageHeight,
              captureMode: 'native-sensor'
            };
          }
        }
      } catch {
        // Fallback transparente a captura de fotograma en máxima resolución del stream
      }
    }
  }

  const frame = await captureVideoFrameAsBlob(video, canvas);
  return {
    blob: frame.blob,
    width: frame.width,
    height: frame.height,
    captureMode: 'video-frame'
  };
}

export const PhotoCaptureService = {
  toStoredPhoto(local: LocalMedia): StoredAnimalPhoto {
    return {
      id: local.id,
      cattleId: local.cattleId || local.idEntidadRelacionada || '',
      ranchId: local.ranchId || '',
      tipo: local.tipo,
      nombreArchivo: local.nombreArchivo,
      mimeType: local.mimeType,
      extension: local.extension ?? null,
      tamanoBytes: local.tamanoBytes,
      checksumSha256: local.checksumSha256 ?? null,
      blobData: local.blobData,
      urlRemota: local.urlRemota ?? null,
      rutaArchivoRemota: local.rutaArchivoRemota ?? null,
      proveedorAlmacenamiento: local.proveedorAlmacenamiento ?? null,
      estadoRemoto: local.estadoRemoto ?? null,
      fechaCarga: local.fechaCarga ?? null,
      idOperacionSubida: local.idOperacionSubida ?? null,
      estadoArchivo: local.estadoArchivo,
      intentosSubida: local.intentosSubida,
      ultimoErrorSubida: local.ultimoErrorSubida ?? null,
      proximoIntentoSubida: local.proximoIntentoSubida ?? null,
      errorSubidaPermanente: Boolean(local.errorSubidaPermanente),
      fechaCaptura: local.fechaCaptura,
      fechaSeleccionPerfil: local.fechaSeleccionPerfil,
      origenFechaCaptura: local.origenFechaCaptura,
      vistaCaptura: local.vistaCaptura,
      condicionesCaptura: local.condicionesCaptura,
      syncStatus: local.syncStatus,
      deletedAt: local.deletedAt ?? null
    };
  },

  async loadAnimals(preferRemote = true): Promise<Cattle[]> {
    if (preferRemote) {
      try {
        const res = await CattleService.getAll();
        return res.data;
      } catch {
        // Fallback determinista al caché local offline
      }
    }
    const local = await CattleRepository.getAll();
    return local.map((item) => CattleService.toCattle(item));
  },

  async getStorageSummary(allActiveMedia?: LocalMedia[]): Promise<PhotoStorageSummary> {
    const mediaList = allActiveMedia ?? (await MediaRepository.getAllActive());
    const [estimate, isPersisted] = await Promise.all([
      StorageManager.getStorageEstimate(),
      StorageManager.checkIsPersisted()
    ]);

    let totalBytes = 0;
    let pendingUploads = 0;
    let failedUploads = 0;
    for (const item of mediaList) {
      totalBytes += item.tamanoBytes || item.blobData?.size || 0;
      if (item.estadoArchivo === 'pendiente_subida' || item.estadoArchivo === 'subiendo') {
        pendingUploads++;
      } else if (item.estadoArchivo === 'error_subida') {
        failedUploads++;
      }
    }

    return {
      totalPhotos: mediaList.length,
      pendingUploads,
      failedUploads,
      totalBytes,
      browserUsageBytes: estimate.usage,
      browserQuotaBytes: estimate.quota,
      browserUsagePercentage: estimate.percentage,
      isPersisted
    };
  },

  async listPhotos(options?: { cattleId?: string; tipo?: AnimalPhotoType; preferRemote?: boolean }): Promise<LoadPhotosResult> {
    const isCurrent = DatabaseManager.captureContext();
    const preferRemote = options?.preferRemote !== false;
    if (preferRemote && typeof navigator !== 'undefined' && navigator.onLine && hasActiveAuthSession()) {
      await MediaSyncEngine.pullRemoteMedia({ cattleId: options?.cattleId });
      if (!isCurrent()) throw new LocalDatabaseLockedError();
    }

    const [allActive, filteredActive, animals] = await Promise.all([
      MediaRepository.getAllActive({ tipo: options?.tipo }),
      options?.cattleId
        ? MediaRepository.getAllActive({ cattleId: options.cattleId, tipo: options.tipo })
        : Promise.resolve(null),
      this.loadAnimals(preferRemote)
    ]);

    const storage = await this.getStorageSummary(allActive);
    if (!isCurrent()) throw new LocalDatabaseLockedError();

    return {
      photos: (filteredActive ?? allActive).map((m) => this.toStoredPhoto(m)),
      animals,
      storage,
      backendNotice: MEDIA_BACKEND_DEPENDENCY.summaryMessage
    };
  },

  async savePhoto(input: SaveAnimalPhotoInput): Promise<SaveAnimalPhotoResult> {
    const isCurrent = DatabaseManager.captureContext();
    const cattleId = input.cattleId.trim();
    if (!cattleId || !isValidGuid(cattleId)) {
      throw new Error('Debes seleccionar un animal válido para asociar la fotografía.');
    }

    const validation = validatePhotoBlob(input.blob);
    if (!validation.valid) {
      throw new Error(validation.error || 'Fotografía inválida.');
    }

    const animal = await CattleRepository.getByIdIncludingDeleted(cattleId);
    if (!isCurrent()) throw new LocalDatabaseLockedError();
    if (!animal || animal.deletedAt || animal.scopeRemoved) {
      throw new Error('El animal seleccionado no existe o está desactivado en el dispositivo.');
    }
    if (input.expectedRanchId && animal.ranchId !== input.expectedRanchId) {
      throw new Error('El animal cambió de rancho. Abre de nuevo su expediente para guardar la foto.');
    }

    const extension = (input.blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
    const safeArete = (animal.arete || animal.id.slice(0, 8)).replace(/[^A-Za-z0-9_-]/g, '_');
    const defaultName = `${input.tipo.toLowerCase()}_${safeArete}_${Date.now()}.${extension}`;

    const { media, duplicated } = await MediaRepository.saveCapture({
      fileOrBlob: input.blob,
      tipo: input.tipo,
      entidadRelacionada: 'cattle',
      idEntidadRelacionada: animal.id,
      cattleId: animal.id,
      ranchId: animal.ranchId,
      requireActiveCattle: true,
      nombreArchivo: input.nombreArchivo || defaultName,
      fechaCaptura: input.fechaCaptura,
      origenFechaCaptura: input.origenFechaCaptura,
      vistaCaptura: input.vistaCaptura,
      condicionesCaptura: input.condicionesCaptura,
      analysisRequest: input.analysisRequest,
      metadatosCaptura: input.metadatosCaptura
    });
    if (!isCurrent()) throw new LocalDatabaseLockedError();

    if (duplicated && media.estadoArchivo === 'subido' &&
        media.fechaSeleccionPerfil === media.fechaSeleccionPerfilRemota) {
      return {
        photo: this.toStoredPhoto(media),
        synced: true,
        duplicated: true,
        syncMessage: `Esta fotografía ya estaba registrada y sincronizada para ${animal.arete}. Se evitó una carga duplicada.`
      };
    }

    if (input.deferUpload) {
      return {
        photo: this.toStoredPhoto(media), synced: false, duplicated,
        syncMessage: 'Guardada en este dispositivo · Pendiente de sincronizar'
      };
    }

    const isOnline = typeof navigator !== 'undefined' && navigator.onLine;
    if (isOnline && hasActiveAuthSession()) {
      const syncResult = await MediaSyncEngine.syncSingleMedia(media.id);
      if (!isCurrent()) throw new LocalDatabaseLockedError();
      const refreshed = (await MediaRepository.getById(media.id)) ?? media;
      if (!isCurrent()) throw new LocalDatabaseLockedError();
      if (syncResult.synced) {
        return {
          photo: this.toStoredPhoto(refreshed),
          synced: true,
          duplicated,
          syncMessage: duplicated
            ? `Fotografía existente sincronizada para ${animal.arete} sin duplicar registros.`
            : `Fotografía sincronizada correctamente para ${animal.arete} (${formatBytesHuman(refreshed.tamanoBytes)}). Guardada en servidor y vinculada.`
        };
      }
      return {
        photo: this.toStoredPhoto(refreshed),
        synced: false,
        duplicated,
        syncMessage: syncResult.error
          ? `Guardada localmente en IndexedDB, pero la subida falló: ${syncResult.error}`
          : `Fotografía guardada localmente (${formatBytesHuman(refreshed.tamanoBytes)}) para ${animal.arete}. Pendiente de sincronización.`
      };
    }

    return {
      photo: this.toStoredPhoto(media),
      synced: false,
      duplicated,
      syncMessage: duplicated
        ? `Esta fotografía ya estaba en cola local para ${animal.arete}. Se evitó duplicarla.`
        : isOnline
          ? `Fotografía guardada localmente (${formatBytesHuman(media.tamanoBytes)}) asociada a ${animal.arete}. Inicia sesión para sincronizarla con el servidor.`
          : `Sin conexión: fotografía guardada en IndexedDB (${formatBytesHuman(media.tamanoBytes)}) asociada a ${animal.arete} y encolada para sincronización posterior.`
    };
  },

  async retryPhotoUpload(mediaId: string): Promise<{ synced: boolean; syncMessage: string }> {
    const isOnline = typeof navigator !== 'undefined' && navigator.onLine;
    if (!isOnline) {
      return {
        synced: false,
        syncMessage: 'Sin conexión a internet. La fotografía se reintentará automáticamente al reconectar.'
      };
    }
    if (!hasActiveAuthSession()) {
      return {
        synced: false,
        syncMessage: 'Inicia sesión para reintentar la subida de la fotografía.'
      };
    }

    const summary = await MediaSyncEngine.retryFailedMedia(mediaId);
    const refreshed = await MediaRepository.getById(mediaId);
    if (summary.uploadedCount > 0 || refreshed?.estadoArchivo === 'subido') {
      return {
        synced: true,
        syncMessage: 'Fotografía sincronizada correctamente en el reintento.'
      };
    }
    return {
      synced: false,
      syncMessage:
        refreshed?.ultimoErrorSubida ||
        'No se pudo completar la subida en este reintento. La fotografía sigue protegida localmente.'
    };
  },

  async deletePhoto(mediaId: string): Promise<{ synced: boolean; syncMessage: string }> {
    const isCurrent = DatabaseManager.captureContext();
    await MediaRepository.softDeleteMedia(mediaId);
    if (!isCurrent()) throw new LocalDatabaseLockedError();
    const isOnline = typeof navigator !== 'undefined' && navigator.onLine;
    if (isOnline && hasActiveAuthSession() && !MediaSyncEngine.isUploadInFlight(mediaId)) {
      await MediaSyncEngine.syncPendingMedia({ skipPull: true });
      if (!isCurrent()) throw new LocalDatabaseLockedError();
      const ops = await OutboxRepository.getByEntity('media', mediaId);
      if (!isCurrent()) throw new LocalDatabaseLockedError();
      const deleteOp = [...ops].reverse().find((op) => op.tipoOperacion === 'DELETE');
      if (!deleteOp || deleteOp.estado === 'confirmed') {
        return {
          synced: true,
          syncMessage: 'Fotografía eliminada del dispositivo y sincronizada con el servidor.'
        };
      }
      if (deleteOp.estado === 'failed') {
        return {
          synced: false,
          syncMessage:
            deleteOp.ultimoError ||
            'Eliminada localmente, pero el servidor rechazó o no pudo confirmar la baja remota.'
        };
      }
    }
    return {
      synced: false,
      syncMessage: 'Fotografía eliminada del historial local y marcada para sincronización.'
    };
  }
};
