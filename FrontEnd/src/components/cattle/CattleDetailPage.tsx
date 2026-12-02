import ModalOverlay from '../ui/ModalOverlay';
import { useState, useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react';
import { Link, useParams, useNavigate, useLocation } from 'react-router-dom';
import {
  ArrowLeft,
  Edit,
  Calendar,
  Info,
  Dna,
  Activity,
  MapPin,
  AlertCircle,
  Archive,
  Camera,
  CheckCircle2,
  Clock,
  Eye,
  FileText,
  Image as ImageIcon,
  Loader2,
  X
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useSharedCattle } from '../../hooks/useCattle';
import { useIsOnline } from '../../hooks/useSyncStatus';
import { sessionCanWriteRanch } from '../../lib/auth-session-context';
import { compareProfilePhotos } from '../../types/media';
import { getProcedenciaLabel, type Cattle } from '../../types/cattle';
import type { LocalMedia } from '../../lib/database/schema';
import { calculateAnimalAge } from '../../services/cattle.validation';
import { CattleService } from '../../services/cattle.service';
import { loadAnimalHistory, loadAnimalPhotos, loadAnimalWeighings } from '../../services/cattle-history.service';
import { AlertService } from '../../services/alert.service';
import { GenealogyService } from '../../services/genealogy.service';
import { ReproductionService } from '../../services/reproduction.service';
import { PhotoCaptureService, formatBytesHuman } from '../../services/photo-capture.service';
import { ReportsService } from '../../services/reports.service';
import { MediaSyncEngine } from '../../services/sync/media-sync.engine';
import { SyncScheduler } from '../../services/sync/sync-scheduler';
import BlobImage from '../shared/BlobImage';
import EmptyState from '../ui/EmptyState';
import RecordSyncBadge from '../shared/RecordSyncBadge';
import CattleProfileCapture from './CattleProfileCapture';

interface DetailLocationState {
  feedback?: string;
}

type AnimalHistory = Awaited<ReturnType<typeof loadAnimalHistory>>;
type AnimalPhotos = Awaited<ReturnType<typeof loadAnimalPhotos>>;
type AnimalWeighings = Awaited<ReturnType<typeof loadAnimalWeighings>>;

interface DetailSection<T> {
  data: T | null;
  error: string | null;
}

const EMPTY_SECTION = { data: null, error: null };

function sectionReader<T>(
  load: () => Promise<T>,
  setSection: Dispatch<SetStateAction<DetailSection<T>>>,
  isActive: () => boolean,
  error: string
) {
  let latestRequest = 0;
  return async () => {
    const request = ++latestRequest;
    try {
      const data = await load();
      if (isActive() && request === latestRequest) setSection({ data, error: null });
    } catch {
      if (isActive() && request === latestRequest) setSection((section) => ({ ...section, error }));
    }
  };
}

function SectionStatus({ error, loading, label }: { error: string | null; loading: boolean; label: string }) {
  if (error) return <p role="alert" className="py-2 text-[13px] text-status-error">{error}</p>;
  if (loading) return <p role="status" className="py-2 text-[13px] text-brand-slate/75">{label}</p>;
  return null;
}

function formatDateDisplay(value: string | null | undefined): string {
  if (!value) return 'No registrada';
  const datePart = value.slice(0, 10);
  const [y, m, d] = datePart.split('-');
  if (!y || !m || !d) return value;
  return `${d}/${m}/${y}`;
}

export default function CattleDetailPage() {
  const { id } = useParams<{ id: string }>();
  return <CattleDetailContent key={id} id={id} />;
}

function CattleDetailContent({ id }: { id?: string }) {
  const { session } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const locationState = location.state as DetailLocationState | null;

  const { cattle, ranches, lots, pastures, getById, deactivate } = useSharedCattle();
  const isOnline = useIsOnline();

  const [animal, setAnimal] = useState<Cattle | null>(null);
  const [history, setHistory] = useState<DetailSection<AnimalHistory>>(EMPTY_SECTION);
  const [weighings, setWeighings] = useState<DetailSection<AnimalWeighings>>(EMPTY_SECTION);
  const [photos, setPhotos] = useState<DetailSection<AnimalPhotos>>(EMPTY_SECTION);
  const refreshPhotos = useRef<(() => Promise<void>) | null>(null);
  const [visibleEvents, setVisibleEvents] = useState(10);
  const [inspectPhoto, setInspectPhoto] = useState<LocalMedia | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(id));
  const [detailError, setDetailError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(
    () => locationState?.feedback ?? null
  );
  const [confirmDeactivate, setConfirmDeactivate] = useState<boolean>(false);
  const [isDeactivating, setIsDeactivating] = useState<boolean>(false);
  const [exportingPdf, setExportingPdf] = useState<boolean>(false);

  const handleDownloadAnimalPdf = async () => {
    if (!animal) return;
    setExportingPdf(true);
    setErrorMsg(null);
    try {
      const [{ ReportsPdfService }, dataset] = await Promise.all([
        import('../../services/reports.pdf'),
        ReportsService.loadDataset({ includeDeleted: false, ranchId: animal.idRancho })
      ]);
      const result = await ReportsPdfService.generateIndividualAnimalPdf(dataset, animal.id);
      ReportsPdfService.downloadPdfResult(result);
      setFeedbackMsg(`Expediente PDF descargado (${result.filename}).`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'No fue posible generar el reporte PDF del bovino.'
      );
    } finally {
      setExportingPdf(false);
    }
  };

  useEffect(() => {
    if (!id) return;
    let active = true;
    let lookupPending = true;
    let hasIdentification = false;
    let latestLocalRead = 0;
    let scopeRevision = 0;
    const offlineError = 'La ficha no está disponible sin conexión.';
    const withdrawnError = 'Este bovino ya no está disponible en el rancho autorizado.';

    const publish = (record: Cattle | undefined, error: string | null = null) => {
      hasIdentification = Boolean(record);
      setDetailError(error);
      setAnimal((current) =>
        record && current?.updatedAt === record.updatedAt &&
        current.syncStatus === record.syncStatus && current.versionRegistro === record.versionRegistro &&
        current.idRancho === record.idRancho
          ? current : record ?? null
      );
      setLoading(false);
    };

    const withdraw = () => {
      ++scopeRevision;
      setInspectPhoto(null);
      setConfirmDeactivate(false);
      setHistory(EMPTY_SECTION);
      setWeighings(EMPTY_SECTION);
      setPhotos(EMPTY_SECTION);
      publish(undefined, withdrawnError);
    };

    const loadIdentification = async () => {
      const initialRead = ++latestLocalRead;
      let queriedScope = scopeRevision;
      try {
        const local = await getById(id, { preferRemote: false });
        const withdrawn = !local && await CattleService.isOutsideLocalScope(id);
        if (!active) return;
        if (local && (initialRead === latestLocalRead || !hasIdentification)) publish(local);
        if (withdrawn && initialRead === latestLocalRead) withdraw();
        if (!isOnline) {
          if (!local && !withdrawn && !hasIdentification) publish(undefined, offlineError);
          return;
        }
        if (!local || local.syncStatus === 'synced') {
          queriedScope = scopeRevision;
          const refreshed = await getById(id, { reportUncachedRemoteError: true });
          if (!active) return;
          if (queriedScope !== scopeRevision) {
            const revision = scopeRevision;
            const current = await getById(id, { preferRemote: false });
            if (active && current && revision === scopeRevision) publish(current);
            return;
          }
          if (refreshed || (!withdrawn && !hasIdentification)) {
            ++latestLocalRead;
            if (!refreshed && await CattleService.isOutsideLocalScope(id)) {
              if (active) withdraw();
            } else if (active && queriedScope === scopeRevision) {
              publish(refreshed);
            }
          }
        }
      } catch (err) {
        if (active && !hasIdentification && queriedScope === scopeRevision) {
          const message = err instanceof Error ? err.message : 'No se pudo leer la ficha de identificación.';
          publish(undefined, message);
        }
      } finally {
        lookupPending = false;
      }
    };

    void loadIdentification();
    const unsubscribe = SyncScheduler.subscribeToDataUpdates(['cattle'], () => {
      const read = ++latestLocalRead;
      void (async () => {
        const local = await getById(id, { preferRemote: false });
        const withdrawn = !local && await CattleService.isOutsideLocalScope(id);
        if (!active || read !== latestLocalRead) return;
        if (local) publish(local);
        else if (withdrawn) withdraw();
        else if (!lookupPending && hasIdentification) publish(undefined, isOnline ? null : offlineError);
      })().catch(() => undefined);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [id, getById, isOnline]);

  useEffect(() => {
    if (!animal) return;
    let active = true;
    const isActive = () => active;
    const readHistory = sectionReader(
      () => loadAnimalHistory(animal), setHistory, isActive, 'No se pudo cargar el historial.'
    );
    const readWeighings = sectionReader(
      () => loadAnimalWeighings(animal.id), setWeighings, isActive, 'No se pudieron cargar los pesajes.'
    );
    const readPhotos = sectionReader(
      () => loadAnimalPhotos(animal.id, animal.idRancho), setPhotos, isActive, 'No se pudieron cargar las fotos.'
    );
    refreshPhotos.current = readPhotos;
    void readHistory();
    void readWeighings();
    void readPhotos();

    const unsubscribeHistory = SyncScheduler.subscribeToDataUpdates(
      ['pastures', 'healthRecords', 'treatments', 'feedingRecords', 'movements', 'reproductionRecords', 'genealogy', 'alerts'],
      () => { void readHistory(); }
    );
    const unsubscribeWeighings = SyncScheduler.subscribeToDataUpdates(['weighings'], () => {
      void readWeighings();
    });
    const unsubscribePhotos = SyncScheduler.subscribeToDataUpdates(['media'], () => {
      void readPhotos();
    });

    if (isOnline && animal.syncStatus === 'synced') {
      // La hidratación remota complementa las secciones que ya se leen de IndexedDB.
      void Promise.allSettled([
        GenealogyService.getAnimalTree(animal.id, { profundidad: 1 }),
        ReproductionService.getAll({ cattleId: animal.id }),
        AlertService.hydrateAnimalReminders(animal.id, animal.idRancho)
      ]).then(() => { if (active) void readHistory(); });
      void MediaSyncEngine.pullRemoteMedia({ cattleId: animal.id, ranchId: animal.idRancho })
        .then(() => { if (active) void readPhotos(); }, () => undefined);
    }

    return () => {
      active = false;
      refreshPhotos.current = null;
      unsubscribeHistory();
      unsubscribeWeighings();
      unsubscribePhotos();
    };
  }, [animal, isOnline]);

  const animalPhotos = photos.data?.ranchId === animal?.idRancho ? photos.data : null;
  const timeline = useMemo(() => [
    ...(history.data?.events ?? []),
    ...(weighings.data ?? []),
    ...(animalPhotos?.events ?? [])
  ].sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || a.key.localeCompare(b.key)),
  [history.data, weighings.data, animalPhotos]);

  const genealogy = history.data?.genealogy;
  const descendantsCount = history.data?.descendantsCount ?? 0;

  const ranchName = useMemo(() => {
    if (!animal?.idRancho) return 'Sin rancho asignado';
    return ranches.find((r) => r.id === animal.idRancho)?.nombre || animal.idRancho;
  }, [animal, ranches]);

  const lotName = useMemo(() => {
    if (!animal?.idLote) return 'Sin lote asignado';
    return lots.find((l) => l.id === animal.idLote)?.nombre || animal.idLote;
  }, [animal, lots]);
  const pastureName = animal?.idPotrero
    ? pastures.find((pasture) => pasture.id === animal.idPotrero)?.nombre ?? 'Potrero asignado'
    : 'Sin potrero asignado';

  const profilePhoto = useMemo(
    () => animalPhotos?.photos.filter((p) => p.tipo === 'FotoPerfil').sort(compareProfilePhotos)[0] ?? null,
    [animalPhotos]
  );

  const boviScalePhotos = useMemo(
    () => animalPhotos?.photos.filter((p) => p.tipo === 'BoviScaleVision') ?? [],
    [animalPhotos]
  );

  const handleDeactivate = async () => {
    if (!animal || isDeactivating) return;
    setIsDeactivating(true);
    try {
      const result = await deactivate(animal.id);
      navigate('/cattle', {
        replace: true,
        state: {
          feedback: result.synced
            ? `Animal ${animal.arete} desactivado y sincronizado.`
            : result.syncMessage ||
              `Animal ${animal.arete} desactivado localmente. Pendiente de sincronización.`
        }
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo desactivar el animal.');
      setConfirmDeactivate(false);
    } finally {
      setIsDeactivating(false);
    }
  };

  if (loading) {
    return (
      <div className="p-10 text-center text-brand-slate/60 flex flex-col items-center gap-3">
        <Loader2 size={24} className="animate-spin text-brand-primary" />
        {feedbackMsg && <p role="status" className="text-[13px] font-medium text-brand-forest">{feedbackMsg}</p>}
        <span className="text-[14px]">Cargando ficha de identificación…</span>
      </div>
    );
  }

  if (detailError && !animal) {
    return (
      <div role="alert" className="p-8 text-center text-status-error space-y-3">
        <AlertCircle size={28} className="mx-auto" />
        <p className="font-bold">{detailError}</p>
        <button
          type="button"
          onClick={() => navigate('/cattle')}
          className="min-h-[42px] px-4 rounded-md bg-brand-primary text-white text-[13px] font-semibold"
        >
          Volver al inventario
        </button>
      </div>
    );
  }

  if (!animal) {
    return (
      <div className="p-8 text-center space-y-4">
        <p className="text-status-error font-bold text-[16px]">Animal no encontrado.</p>
        <button
          type="button"
          onClick={() => navigate('/cattle')}
          className="inline-flex items-center gap-2 min-h-[42px] px-4 rounded-md bg-brand-primary text-white text-[13px] font-semibold"
        >
          <ArrowLeft size={16} /> Volver al inventario
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-in fade-in duration-300 pb-8">
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-border-light pb-4">
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => navigate('/cattle')}
            aria-label="Volver al inventario"
            className="min-w-[44px] min-h-[44px] flex items-center justify-center bg-surface-white border border-border-light rounded-md text-brand-slate/70 hover:text-brand-primary transition-colors"
          >
            <ArrowLeft size={18} />
          </button>
          <div>
            <span className="text-[12px] font-bold text-brand-slate/50 uppercase tracking-widest">
              Expediente Individual
            </span>
            <h1 className="text-2xl sm:text-3xl text-brand-forest font-bold font-condensed tracking-tight mt-0.5 flex flex-wrap items-center gap-2.5">
              <span>{animal.arete}</span>
              <span className="text-[12px] font-sans font-semibold px-2.5 py-0.5 rounded-full bg-surface-secondary text-brand-slate">
                {animal.deletedAt ? 'Desactivado' : animal.estado}
              </span>
              <RecordSyncBadge syncStatus={animal.syncStatus} />
            </h1>
          </div>
        </div>

        {!animal.deletedAt && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleDownloadAnimalPdf()}
              disabled={exportingPdf}
              className="min-h-[42px] flex items-center gap-2 bg-brand-primary hover:bg-brand-dark text-white px-4 rounded-md font-semibold text-[13px] transition-colors shadow-sm disabled:opacity-50 cursor-pointer"
            >
              {exportingPdf ? (
                <>
                  <Loader2 size={15} className="animate-spin" /> Generando PDF...
                </>
              ) : (
                <>
                  <FileText size={15} /> Reporte PDF
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => navigate(`/cattle/${animal.id}/edit`)}
              className="min-h-[42px] flex items-center gap-2 bg-surface-white border border-border-light text-brand-slate hover:border-brand-primary hover:text-brand-primary px-4 rounded-md font-semibold text-[13px] transition-colors shadow-sm cursor-pointer"
            >
              <Edit size={15} /> Editar
            </button>
            <button
              type="button"
              onClick={() => setConfirmDeactivate(true)}
              className="min-h-[42px] flex items-center gap-2 bg-surface-white border border-status-error/30 text-status-error hover:bg-status-error/10 px-4 rounded-md font-semibold text-[13px] transition-colors cursor-pointer"
            >
              <Archive size={15} /> Desactivar
            </button>
          </div>
        )}
      </header>

      {feedbackMsg && (
        <div
          role="status"
          className="p-3.5 rounded-xl bg-status-success/10 border border-status-success/30 text-status-success text-[13px] font-medium flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 size={16} className="shrink-0" />
            <span>{feedbackMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedbackMsg(null)}
            aria-label="Cerrar notificación"
            className="p-1 hover:bg-status-success/10 rounded"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {(errorMsg || detailError) && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-status-error/10 border border-status-error/30 text-status-error text-[13px] font-medium"
        >
          {errorMsg || detailError}
        </div>
      )}

      {confirmDeactivate && (
        <div
          role="alertdialog"
          className="p-4 rounded-xl bg-status-error/10 border border-status-error/30 space-y-3"
        >
          <p className="text-[13px] font-semibold text-status-error">
            ¿Deseas desactivar el expediente de {animal.arete}? El historial sanitario, biométrico y de movimientos se conservará.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={isDeactivating}
              onClick={() => void handleDeactivate()}
              className="min-h-[40px] px-4 rounded-md bg-status-error text-white text-[13px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              {isDeactivating && <Loader2 size={14} className="animate-spin" />}
              Confirmar desactivación
            </button>
            <button
              type="button"
              disabled={isDeactivating}
              onClick={() => setConfirmDeactivate(false)}
              className="min-h-[40px] px-4 rounded-md border border-border-light bg-surface-white text-[13px] font-semibold text-brand-slate"
            >
              Cancelar
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Columna Izquierda: Ficha Completa del Contrato Animal */}
        <div className="lg:col-span-4 space-y-6">
          <div className="bg-surface-white border border-border-light rounded-xl shadow-sm overflow-hidden">
            <div className="h-2 bg-brand-primary w-full" />
            <div className="p-6 space-y-5">
              <div className="flex items-center justify-between gap-2 text-brand-slate border-b border-border-light pb-3">
                <div className="flex items-center gap-2.5">
                  <Info size={18} className="text-brand-primary" />
                  <h2 className="font-bold text-[16px]">Ficha de Identificación</h2>
                </div>
              </div>

              {!animal.deletedAt && sessionCanWriteRanch(session, animal.idRancho) && (
                <CattleProfileCapture
                  key={`${animal.id}:${animal.idRancho}`}
                  cattleId={animal.id}
                  ranchId={animal.idRancho}
                  onSaved={() => { void refreshPhotos.current?.(); }}
                />
              )}
              <SectionStatus error={photos.error} loading={!animalPhotos} label="Cargando fotos…" />
              {/* Foto de perfil del animal (identificación visual) */}
              {profilePhoto ? (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => setInspectPhoto(profilePhoto)}
                    aria-label={`Ampliar foto de perfil de ${animal.arete}`}
                    className="group relative block w-full h-52 rounded-lg overflow-hidden border border-border-light bg-black/5 cursor-pointer"
                  >
                    <BlobImage
                      blob={profilePhoto.blobData}
                      remoteUrl={profilePhoto.urlRemota}
                      alt={`Foto de perfil de ${animal.arete}`}
                      className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                    />
                    <span className="absolute bottom-2 right-2 px-2 py-1 rounded-md bg-black/65 text-white text-[11px] font-semibold inline-flex items-center gap-1">
                      <Eye size={12} /> Ampliar
                    </span>
                  </button>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-brand-slate/65">
                    <span>
                      Foto de perfil · {formatDateDisplay(profilePhoto.fechaCaptura)}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold ${
                        profilePhoto.estadoArchivo === 'subido'
                          ? 'bg-status-success/15 text-status-success'
                          : profilePhoto.estadoArchivo === 'error_subida'
                            ? 'bg-status-danger/15 text-status-danger'
                            : profilePhoto.estadoArchivo === 'subiendo'
                              ? 'bg-brand-primary/15 text-brand-primary'
                              : 'bg-status-warning/20 text-brand-dark'
                      }`}
                    >
                      <Clock size={10} />
                      {profilePhoto.estadoArchivo === 'subido'
                        ? 'Sincronizada'
                        : profilePhoto.estadoArchivo === 'error_subida'
                          ? 'Error de subida'
                          : profilePhoto.estadoArchivo === 'subiendo'
                            ? 'Subiendo…'
                            : 'Pendiente subida'}
                    </span>
                  </div>
                  {(profilePhoto.estadoArchivo !== 'subido' || (Date.parse(profilePhoto.fechaSeleccionPerfil ?? '') || 0) >
                    (Date.parse(profilePhoto.fechaSeleccionPerfilRemota ?? '') || 0)) && (
                    <p role="status" className="text-[12px] font-semibold text-brand-slate">
                      Guardada en este dispositivo · Pendiente de sincronizar
                    </p>
                  )}
                  {profilePhoto.estadoArchivo === 'error_subida' && (
                    <div className="rounded-md bg-status-danger/10 px-2.5 py-1.5 text-[11px] text-status-danger flex items-center justify-between gap-2">
                      <span className="truncate">
                        {profilePhoto.ultimoErrorSubida || 'Error temporal al subir la fotografía.'}
                      </span>
                      {!profilePhoto.errorSubidaPermanente && (
                        <button
                          type="button"
                          onClick={async () => {
                            const res = await PhotoCaptureService.retryPhotoUpload(profilePhoto.id);
                            setFeedbackMsg(res.syncMessage);
                            try {
                              await refreshPhotos.current?.();
                            } catch {
                              setPhotos((section) => ({ ...section, error: 'No se pudieron actualizar las fotos.' }));
                            }
                          }}
                          className="shrink-0 font-bold underline hover:opacity-80"
                        >
                          Reintentar
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ) : animalPhotos ? (
                <div className="rounded-lg border border-dashed border-border-dark/60 bg-surface-app/40 p-4 text-center space-y-2">
                  <ImageIcon size={26} className="mx-auto text-brand-slate/35" />
                  <p className="text-[12px] font-semibold text-brand-slate/75">
                    Sin fotografía de perfil
                  </p>
                </div>
              ) : null}

              <dl className="grid grid-cols-2 gap-4 text-[14px]">
                <div>
                  <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                    Arete
                  </dt>
                  <dd className="font-semibold text-brand-slate mt-0.5">{animal.arete}</dd>
                </div>
                <div>
                  <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                    Sexo
                  </dt>
                  <dd className="font-semibold text-brand-slate mt-0.5">{animal.sexo}</dd>
                </div>
                <div>
                  <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                    Raza
                  </dt>
                  <dd className="font-semibold text-brand-slate mt-0.5">{animal.raza}</dd>
                </div>
                <div>
                  <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                    Edad estimada
                  </dt>
                  <dd className="font-medium text-brand-slate mt-0.5">
                    {calculateAnimalAge(animal.fechaNacimiento)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                    Nacimiento
                  </dt>
                  <dd className="font-medium text-brand-slate flex items-center gap-1.5 mt-0.5">
                    <Calendar size={13} className="text-brand-slate/45" />
                    {formatDateDisplay(animal.fechaNacimiento)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                    Fecha ingreso
                  </dt>
                  <dd className="font-medium text-brand-slate flex items-center gap-1.5 mt-0.5">
                    <Calendar size={13} className="text-brand-slate/45" />
                    {formatDateDisplay(animal.fechaIngreso)}
                  </dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                    Procedencia
                  </dt>
                  <dd className="font-medium text-brand-slate mt-0.5 space-y-1">
                    <div>{getProcedenciaLabel(animal.procedencia)}</div>
                    {animal.procedenciaDetalle && (
                      <div className="text-[12px] text-brand-slate/75 space-y-0.5">
                        {animal.procedenciaDetalle.proveedor && (
                          <div>Proveedor: {animal.procedenciaDetalle.proveedor}</div>
                        )}
                        {animal.procedenciaDetalle.fechaCompra && (
                          <div>Fecha de compra: {formatDateDisplay(animal.procedenciaDetalle.fechaCompra)}</div>
                        )}
                        {animal.procedenciaDetalle.precioCompra !== null &&
                          animal.procedenciaDetalle.precioCompra !== undefined && (
                            <div>Precio: ${animal.procedenciaDetalle.precioCompra.toFixed(2)}</div>
                          )}
                        {animal.procedenciaDetalle.ranchoOrigen && (
                          <div>Rancho de origen: {animal.procedenciaDetalle.ranchoOrigen}</div>
                        )}
                        {animal.procedenciaDetalle.donante && (
                          <div>Donante: {animal.procedenciaDetalle.donante}</div>
                        )}
                        {animal.procedenciaDetalle.fechaRecepcion && (
                          <div>Recepción: {formatDateDisplay(animal.procedenciaDetalle.fechaRecepcion)}</div>
                        )}
                        {animal.procedenciaDetalle.fechaTransferencia && (
                          <div>
                            Transferencia: {formatDateDisplay(animal.procedenciaDetalle.fechaTransferencia)}
                          </div>
                        )}
                        {animal.procedenciaDetalle.idMovimientoOrigen && (
                          <div>Movimiento: {animal.procedenciaDetalle.idMovimientoOrigen}</div>
                        )}
                        {animal.procedenciaDetalle.contraparte && (
                          <div>Contraparte: {animal.procedenciaDetalle.contraparte}</div>
                        )}
                        {animal.procedenciaDetalle.descripcionIntercambio && (
                          <div>Intercambio: {animal.procedenciaDetalle.descripcionIntercambio}</div>
                        )}
                        {animal.procedenciaDetalle.fechaIntercambio && (
                          <div>
                            Fecha de intercambio:{' '}
                            {formatDateDisplay(animal.procedenciaDetalle.fechaIntercambio)}
                          </div>
                        )}
                        {animal.procedenciaDetalle.titularOrigen && (
                          <div>Titular de origen: {animal.procedenciaDetalle.titularOrigen}</div>
                        )}
                        {animal.procedenciaDetalle.fechaHerencia && (
                          <div>
                            Fecha de herencia:{' '}
                            {formatDateDisplay(animal.procedenciaDetalle.fechaHerencia)}
                          </div>
                        )}
                        {animal.procedenciaDetalle.tipoNacimiento && (
                          <div>Tipo de nacimiento: {animal.procedenciaDetalle.tipoNacimiento}</div>
                        )}
                        {animal.procedenciaDetalle.referenciaMadre && (
                          <div>Ref. madre: {animal.procedenciaDetalle.referenciaMadre}</div>
                        )}
                        {animal.procedenciaDetalle.referenciaPadre && (
                          <div>Ref. padre: {animal.procedenciaDetalle.referenciaPadre}</div>
                        )}
                        {animal.procedenciaDetalle.notasGenealogia && (
                          <div>Genealogía: {animal.procedenciaDetalle.notasGenealogia}</div>
                        )}
                        {animal.procedenciaDetalle.documentoReferencia && (
                          <div>Documento: {animal.procedenciaDetalle.documentoReferencia}</div>
                        )}
                        {animal.procedenciaDetalle.descripcionOtro && (
                          <div>Detalle: {animal.procedenciaDetalle.descripcionOtro}</div>
                        )}
                      </div>
                    )}
                  </dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                    Rancho
                  </dt>
                  <dd className="font-medium text-brand-slate flex items-center gap-1.5 mt-0.5 break-all">
                    <MapPin size={13} className="text-brand-primary shrink-0" />
                    <span>{ranchName}</span>
                  </dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                    Lote (grupo ganadero)
                  </dt>
                  <dd className="font-medium text-brand-slate mt-0.5">{lotName}</dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                    Potrero (ubicación)
                  </dt>
                  <dd className="font-medium text-brand-slate mt-0.5">{pastureName}</dd>
                </div>
                {animal.fechaSalida && (
                  <div className="col-span-2">
                    <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                      Fecha de salida
                    </dt>
                    <dd className="font-medium text-status-error mt-0.5">
                      {formatDateDisplay(animal.fechaSalida)}
                    </dd>
                  </div>
                )}
                {animal.observaciones && (
                  <div className="col-span-2">
                    <dt className="text-[11px] font-bold text-brand-slate/50 uppercase tracking-wider">
                      Observaciones
                    </dt>
                    <dd className="text-[13px] text-brand-slate/85 mt-0.5 whitespace-pre-line">
                      {animal.observaciones}
                    </dd>
                  </div>
                )}
              </dl>

              <div className="pt-3 border-t border-border-light text-[11px] text-brand-slate/55 space-y-0.5">
                <p className="font-mono truncate" title={animal.idAnimal}>
                  UUID: {animal.idAnimal}
                </p>
                <p>Versión de registro: v{animal.versionRegistro}</p>
              </div>
            </div>
          </div>

          {/* Evidencia fotográfica BoviScale (perfil lateral para pesaje) */}
          <div className="bg-surface-white border border-border-light rounded-xl shadow-sm overflow-hidden">
            <div className="px-5 py-3.5 border-b border-border-light bg-surface-app/30 flex items-center justify-between gap-2">
              <h3 className="font-bold text-[14px] text-brand-slate flex items-center gap-2">
                <Camera size={16} className="text-brand-primary" />
                Fotos BoviScale{photos.data ? ` (${boviScalePhotos.length})` : ''}
              </h3>
              {!animal.deletedAt && (
                <Link
                  to={`/boviscale?animal=${animal.id}&tipo=BoviScaleVision`}
                  className="text-[12px] font-semibold text-brand-primary hover:underline"
                >
                  Capturar
                </Link>
              )}
            </div>
            <div className="p-4">
              {photos.data && boviScalePhotos.length === 0 && (
                <p className="text-[12px] text-brand-slate/65 text-center py-3">
                  Sin capturas laterales de BoviScale registradas para este animal.
                </p>
              )}
              {boviScalePhotos.length > 0 && (
                <div className="grid grid-cols-2 gap-2.5">
                  {boviScalePhotos.slice(0, 4).map((photo) => (
                    <button
                      key={photo.id}
                      type="button"
                      onClick={() => setInspectPhoto(photo)}
                      aria-label={`Ver foto BoviScale ${photo.nombreArchivo}`}
                      className="group text-left rounded-lg overflow-hidden border border-border-light bg-surface-app/30 hover:border-brand-primary transition-colors cursor-pointer"
                    >
                      <div className="h-24 w-full overflow-hidden bg-black/5">
                        <BlobImage
                          blob={photo.blobData}
                          remoteUrl={photo.urlRemota}
                          alt={`Foto BoviScale de ${animal.arete}`}
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200"
                        />
                      </div>
                      <div className="px-2 py-1.5 text-[10px] text-brand-slate/70">
                        <p className="font-semibold text-brand-slate truncate">
                          {formatDateDisplay(photo.fechaCaptura)}
                        </p>
                        <p>{formatBytesHuman(photo.tamanoBytes)}</p>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="lg:col-span-8 space-y-6 min-w-0">
          <section className="bg-surface-white border border-border-light rounded-xl shadow-sm" aria-labelledby="cattle-history-title">
            <header className="px-5 py-3.5 border-b border-border-light bg-surface-app/30">
              <h3 id="cattle-history-title" className="font-bold text-[14px] text-brand-slate flex items-center gap-2">
                <Activity size={16} className="text-brand-primary" /> Historial del expediente
              </h3>
            </header>
            <div className="p-4">
              <SectionStatus error={history.error} loading={!history.data} label="Cargando historial…" />
              <SectionStatus error={weighings.error} loading={!weighings.data} label="Cargando pesajes…" />
              {history.data?.lotHistoryIncomplete && (
                <p className="mb-2 text-[12px] text-brand-slate/80">
                  El historial de lotes tiene periodos sin evidencia suficiente. Esos periodos se excluyen al atribuir raciones de lote.
                </p>
              )}
              {history.data && weighings.data && photos.data && timeline.length === 0 && (
                <EmptyState
                  title="Sin antecedentes registrados"
                  message="Los registros del bovino aparecerán aquí por fecha."
                  icon={Activity}
                />
              )}
              {timeline.length > 0 && (
                <>
                  <ol className="divide-y divide-border-light">
                    {timeline.slice(0, visibleEvents).map((event) => (
                      <li key={event.key} className="py-3 flex flex-wrap items-start justify-between gap-2 text-[13px]">
                        <div className="min-w-0">
                          <p className="font-semibold text-brand-forest">{event.category}</p>
                          <p className="text-brand-slate break-words">{event.summary}</p>
                        </div>
                        <div className="flex items-center gap-2">
                          <time dateTime={event.date} className="text-[11px] text-brand-slate/75">
                            {formatDateDisplay(event.date)}
                          </time>
                          {event.status && <RecordSyncBadge syncStatus={event.status} />}
                        </div>
                      </li>
                    ))}
                  </ol>
                  {timeline.length > visibleEvents && (
                    <button
                      type="button"
                      onClick={() => setVisibleEvents((count) => count + 10)}
                      className="mt-3 min-h-11 rounded-md px-3 text-[13px] font-semibold text-brand-primary hover:bg-brand-primary/10"
                    >
                      Ver más eventos
                    </button>
                  )}
                </>
              )}
            </div>
          </section>
          <section className="bg-surface-white border border-border-light rounded-xl shadow-sm">
            <header className="px-5 py-3.5 border-b border-border-light bg-surface-app/30 flex items-center justify-between gap-2 flex-wrap">
              <h3 className="font-bold text-[14px] text-brand-slate flex items-center gap-2">
                <Dna size={16} className="text-brand-primary" /> Genealogía documental
              </h3>
              <Link to={`/genealogy?animal=${animal.id}`} className="text-[12px] font-semibold text-brand-primary hover:underline">
                Ver árbol
              </Link>
            </header>
            <div className="p-4">
              {(genealogy && (genealogy.padreId || genealogy.madreId)) ||
              descendantsCount > 0 ? (
                <div className="p-2.5 rounded-lg bg-surface-secondary/50 border border-border-light text-[12px] space-y-1">
                  <p className="font-bold text-brand-slate">Parentesco registrado</p>
                  {genealogy?.padreId && (
                    <p>
                      Padre:{' '}
                      <Link
                        to={`/cattle/${genealogy.padreId}`}
                        className="font-semibold text-brand-primary hover:underline"
                      >
                        {cattle.find((c) => c.id === genealogy?.padreId)?.arete ||
                          genealogy.padreId}
                      </Link>
                      {genealogy.fuentePadre && <span className="block break-words">Fuente: {genealogy.fuentePadre}</span>}
                      {genealogy.observacionesPadre && <span className="block break-words">{genealogy.observacionesPadre}</span>}
                    </p>
                  )}
                  {genealogy?.madreId && (
                    <p>
                      Madre:{' '}
                      <Link
                        to={`/cattle/${genealogy.madreId}`}
                        className="font-semibold text-brand-primary hover:underline"
                      >
                        {cattle.find((c) => c.id === genealogy?.madreId)?.arete ||
                          genealogy.madreId}
                      </Link>
                      {genealogy.fuenteMadre && <span className="block break-words">Fuente: {genealogy.fuenteMadre}</span>}
                      {genealogy.observacionesMadre && <span className="block break-words">{genealogy.observacionesMadre}</span>}
                    </p>
                  )}
                  {descendantsCount > 0 && (
                    <p className="text-brand-slate/75">
                      Descendientes registrados: <strong>{descendantsCount}</strong>
                    </p>
                  )}
                </div>
              ) : history.data && <p className="text-[13px] text-brand-slate/75">Sin parentesco registrado.</p>}

            </div>
          </section>
        </div>
      </div>

      {/* Modal de inspección ampliada de fotografía */}
      {inspectPhoto && (!inspectPhoto.ranchId || inspectPhoto.ranchId === animal.idRancho) && (
        <ModalOverlay
          className="bg-black/70"
          labelledBy="cattle-inspect-photo-title"
          onDismiss={() => setInspectPhoto(null)}
        >
          <div
            className="bg-surface-white border border-border-light rounded-xl shadow-2xl max-w-2xl w-full overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-border-light flex items-center justify-between gap-2">
              <div>
                <h3
                  id="cattle-inspect-photo-title"
                  className="font-bold text-[15px] text-brand-forest"
                >
                  {animal.arete} —{' '}
                  {inspectPhoto.tipo === 'FotoPerfil'
                    ? 'Foto de perfil'
                    : 'BoviScale (Perfil lateral)'}
                </h3>
                <p className="text-[11px] text-brand-slate/65">
                  {inspectPhoto.nombreArchivo} · {formatBytesHuman(inspectPhoto.tamanoBytes)} ·{' '}
                  {inspectPhoto.origenFechaCaptura === 'captura' ? 'Capturada' : 'Registrada'} {formatDateDisplay(inspectPhoto.fechaCaptura)}
                </p>
                {inspectPhoto.vistaCaptura && <p className="break-words text-sm">Vista · {inspectPhoto.vistaCaptura}</p>}
                {inspectPhoto.condicionesCaptura && <p className="break-words text-sm">Condiciones · {inspectPhoto.condicionesCaptura}</p>}
              </div>
              <button
                type="button"
                onClick={() => setInspectPhoto(null)}
                aria-label="Cerrar vista ampliada"
                className="p-1.5 rounded-md text-brand-slate/70 hover:bg-surface-secondary cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <div className="p-4 bg-black/5 flex items-center justify-center max-h-[70vh]">
              <BlobImage
                blob={inspectPhoto.blobData}
                remoteUrl={inspectPhoto.urlRemota}
                alt={inspectPhoto.nombreArchivo}
                className="max-w-full max-h-[62vh] object-contain rounded-lg"
              />
            </div>
          </div>
        </ModalOverlay>
      )}
    </div>
  );
}
