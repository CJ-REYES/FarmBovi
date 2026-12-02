import type { LocalMedia, MediaSyncState } from '../lib/database/schema';

export type AnimalPhotoType = 'BoviScaleVision' | 'FotoPerfil';

export const PHOTO_CAPTURE_LIMITS = {
  allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'] as readonly string[],
  /** Alineado con el límite de seguridad del Backend (`MediaStorage:MaxFileSizeBytes` = 10 MB). */
  maxSizeBytes: 10 * 1024 * 1024,
  jpegQuality: 0.96
} as const;

/**
 * Contrato real de sincronización multimedia con el Backend (`POST/GET/DELETE /api/media/archivos`).
 * Los binarios privados residen en el proveedor físico configurado (`IMediaStorageProvider`) y se
 * sirven únicamente mediante autorización por rancho en `GET /api/media/archivos/{id}/contenido`.
 */
export const MEDIA_BACKEND_DEPENDENCY = {
  entityName: 'ArchivoMultimedia',
  syncPushEnabled: true,
  syncPullEnabled: true,
  summaryMessage:
    'Sincronización multimedia activa: las fotografías se persisten primero como Blob en IndexedDB y se sincronizan al almacenamiento privado por rancho en el servidor. Sin conexión permanecen seguras en cola local hasta reconectar.'
} as const;

export interface PhotoDocumentation {
  origenFechaCaptura?: 'captura' | 'registro' | null;
  vistaCaptura?: string | null;
  condicionesCaptura?: string | null;
}

export interface BackendArchivoMultimediaDto extends PhotoDocumentation {
  idArchivo: string;
  idRancho: string;
  idAnimal: string | null;
  entidadRelacionada: string;
  idEntidadRelacionada: string | null;
  tipo: string;
  nombreArchivo: string;
  mimeType: string;
  extension?: string;
  tamanoBytes: number;
  checksumSha256: string | null;
  proveedorAlmacenamiento?: string;
  rutaArchivo: string;
  estado?: string;
  urlContenido?: string;
  urlPublica: string;
  fechaCaptura: string;
  fechaSeleccionPerfil?: string | null;
  fechaCarga?: string;
  creadoEn: string;
  versionRegistro: number;
  eliminadoEn: string | null;
}

export interface StoredAnimalPhoto extends PhotoDocumentation {
  id: string;
  cattleId: string;
  ranchId: string;
  tipo: LocalMedia['tipo'];
  nombreArchivo: string;
  mimeType: string;
  extension?: string | null;
  tamanoBytes: number;
  checksumSha256: string | null;
  blobData?: Blob;
  urlRemota: string | null;
  rutaArchivoRemota?: string | null;
  proveedorAlmacenamiento?: string | null;
  estadoRemoto?: string | null;
  fechaCarga?: string | null;
  idOperacionSubida: string | null;
  estadoArchivo: MediaSyncState;
  intentosSubida: number;
  ultimoErrorSubida: string | null;
  proximoIntentoSubida?: string | null;
  errorSubidaPermanente?: boolean;
  fechaCaptura: string;
  fechaSeleccionPerfil?: string | null;
  syncStatus: LocalMedia['syncStatus'];
  deletedAt: string | null;
}

export function latestProfileSelection(a?: string | null, b?: string | null): string | null {
  return (Date.parse(b ?? '') || 0) > (Date.parse(a ?? '') || 0) ? b ?? null : a ?? null;
}

export function compareProfilePhotos(
  a: Pick<LocalMedia, 'id' | 'remoteId' | 'fechaCaptura' | 'fechaSeleccionPerfil'>,
  b: Pick<LocalMedia, 'id' | 'remoteId' | 'fechaCaptura' | 'fechaSeleccionPerfil'>
): number {
  return (Date.parse(b.fechaSeleccionPerfil ?? '') || 0) - (Date.parse(a.fechaSeleccionPerfil ?? '') || 0) ||
    b.fechaCaptura.localeCompare(a.fechaCaptura) ||
    String(a.remoteId ?? a.id).localeCompare(String(b.remoteId ?? b.id));
}

export interface PhotoStorageSummary {
  totalPhotos: number;
  pendingUploads: number;
  failedUploads?: number;
  totalBytes: number;
  browserUsageBytes?: number;
  browserQuotaBytes?: number;
  browserUsagePercentage?: number;
  isPersisted: boolean;
}
