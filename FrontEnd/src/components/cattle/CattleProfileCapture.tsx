import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Camera, Upload } from 'lucide-react';
import { DatabaseManager } from '../../lib/database/db';
import { PermissionsManagerService } from '../../services/permissions/permissions-manager.service';
import { captureHighestQualityPhoto, PhotoCaptureService, validatePhotoBlob } from '../../services/photo-capture.service';
import { SyncScheduler } from '../../services/sync/sync-scheduler';
import { PHOTO_CAPTURE_LIMITS } from '../../types/media';
import BlobImage from '../shared/BlobImage';
import ModalOverlay from '../ui/ModalOverlay';

interface ProfileCaptureProps {
  cattleId: string;
  ranchId: string;
  onSaved: () => void;
}

interface DraftPhoto {
  blob: Blob;
  name?: string;
  capturedAt?: string;
}

const secondaryButton = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-border-light bg-surface-white px-3 text-[12px] font-semibold text-brand-primary hover:bg-surface-secondary focus-visible:ring-2 focus-visible:ring-brand-primary disabled:opacity-60';
const primaryButton = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-brand-primary px-3 text-[12px] font-semibold text-white hover:bg-brand-dark focus-visible:ring-2 focus-visible:ring-brand-primary disabled:opacity-60';

export default function CattleProfileCapture({ cattleId, ranchId, onSaved }: ProfileCaptureProps) {
  const [camera, setCamera] = useState<'opening' | 'ready' | null>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [draft, setDraft] = useState<DraftPhoto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [saving, setSaving] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const revision = useRef(0);
  const saveInProgress = useRef(false);

  const releaseCamera = useCallback(() => {
    revision.current++;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    if (video.current) video.current.srcObject = null;
  }, []);

  useEffect(() => releaseCamera, [releaseCamera]);

  useEffect(() => {
    if (camera !== 'ready' || !video.current || !stream.current) return;
    video.current.srcObject = stream.current;
  }, [camera]);

  const closeCapture = () => {
    if (saveInProgress.current) return;
    releaseCamera();
    setCamera(null);
    setDraft(null);
    setCapturing(false);
    setError(null);
  };

  const startCamera = async () => {
    releaseCamera();
    const request = revision.current;
    const isCurrent = DatabaseManager.captureContext();
    setError(null);
    setVideoReady(false);
    setCamera('opening');
    try {
      const outcome = await PermissionsManagerService.requestCameraStream();
      if (revision.current !== request || !isCurrent()) {
        outcome.stream?.getTracks().forEach((track) => track.stop());
        return;
      }
      if (!outcome.stream) {
        setCamera(null);
        setError(outcome.userMessage || 'No se pudo abrir la cámara. Puedes subir una foto desde tus archivos.');
        return;
      }
      stream.current = outcome.stream;
      setCamera('ready');
    } catch {
      if (revision.current === request && isCurrent()) {
        setCamera(null);
        setError('No se pudo abrir la cámara. Puedes subir una foto desde tus archivos.');
      }
    }
  };

  const takePhoto = async () => {
    if (capturing || !video.current || !canvas.current) return;
    const request = revision.current;
    const isCurrent = DatabaseManager.captureContext();
    setCapturing(true);
    setError(null);
    try {
      const { blob } = await captureHighestQualityPhoto(stream.current, video.current, canvas.current);
      if (revision.current !== request || !isCurrent()) return;
      const validation = validatePhotoBlob(blob);
      releaseCamera();
      setCamera(null);
      setCapturing(false);
      if (validation.valid) setDraft({ blob, capturedAt: new Date().toISOString() });
      else setError(validation.error || 'La fotografía capturada no es válida.');
    } catch (err) {
      if (revision.current !== request || !isCurrent()) return;
      releaseCamera();
      setCamera(null);
      setCapturing(false);
      setError(err instanceof Error ? err.message : 'No se pudo tomar la foto.');
    }
  };

  const selectFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    const validation = validatePhotoBlob(file);
    if (!validation.valid) {
      setError(validation.error || 'La imagen seleccionada no es válida.');
      return;
    }
    setError(null);
    setDraft({ blob: file, name: file.name });
  };

  const confirmPhoto = async () => {
    if (!draft || saveInProgress.current) return;
    const request = revision.current;
    const isCurrent = DatabaseManager.captureContext();
    saveInProgress.current = true;
    setSaving(true);
    setError(null);
    try {
      await PhotoCaptureService.savePhoto({
        cattleId,
        expectedRanchId: ranchId,
        tipo: 'FotoPerfil',
        blob: draft.blob,
        nombreArchivo: draft.name,
        fechaCaptura: draft.capturedAt,
        origenFechaCaptura: draft.capturedAt ? 'captura' : 'registro',
        deferUpload: true
      });
      if (revision.current !== request || !isCurrent()) return;
      setDraft(null);
      onSaved();
      void SyncScheduler.handleLocalMutationDetected().catch(() => undefined);
    } catch (err) {
      if (revision.current === request && isCurrent()) {
        setError(err instanceof Error ? err.message : 'No se pudo guardar la foto de perfil.');
      }
    } finally {
      saveInProgress.current = false;
      if (revision.current === request && isCurrent()) setSaving(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={secondaryButton} onClick={() => void startCamera()}>
          <Camera size={15} aria-hidden="true" /> Tomar foto de perfil
        </button>
        <button type="button" className={secondaryButton} onClick={() => fileInput.current?.click()}>
          <Upload size={15} aria-hidden="true" /> Subir foto
        </button>
        <input
          ref={fileInput}
          type="file"
          hidden
          aria-label="Seleccionar foto de perfil"
          accept={PHOTO_CAPTURE_LIMITS.allowedMimeTypes.join(',')}
          onChange={selectFile}
        />
      </div>
      {error && !draft && <p role="alert" className="text-[12px] text-status-error">{error}</p>}

      {(camera || draft) && (
        <ModalOverlay labelledBy="cattle-profile-capture-title" onDismiss={closeCapture}>
          <div className="mx-3 max-h-[90dvh] w-full max-w-lg space-y-4 overflow-y-auto rounded-xl border border-border-light bg-surface-white p-4 shadow-xl">
            <h3 id="cattle-profile-capture-title" className="font-bold text-brand-forest">
              {draft ? 'Vista previa de la foto de perfil' : 'Cámara para la foto de perfil'}
            </h3>
            {camera === 'opening' && <p role="status" className="text-sm text-brand-slate">Abriendo cámara…</p>}
            {camera === 'ready' && (
              <>
                <video ref={video} autoPlay muted playsInline onLoadedData={() => setVideoReady(true)}
                  aria-label="Vista de la cámara" className="max-h-[52dvh] w-full rounded-lg bg-black object-contain" />
                <canvas ref={canvas} hidden />
              </>
            )}
            {draft && (
              <BlobImage
                blob={draft.blob}
                alt="Vista previa de la foto de perfil"
                className="max-h-[52dvh] w-full rounded-lg bg-surface-secondary object-contain"
              />
            )}
            {error && <p role="alert" className="text-[12px] text-status-error">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className={secondaryButton} disabled={saving} onClick={closeCapture}>Cancelar</button>
              {camera === 'ready' && (
                <button type="button" className={primaryButton} disabled={!videoReady || capturing} onClick={() => void takePhoto()}>
                  {capturing ? 'Capturando…' : 'Capturar foto'}
                </button>
              )}
              {draft && (
                <button type="button" className={primaryButton} disabled={saving} onClick={() => void confirmPhoto()}>
                  {saving ? 'Guardando…' : 'Confirmar foto de perfil'}
                </button>
              )}
            </div>
          </div>
        </ModalOverlay>
      )}
    </div>
  );
}
