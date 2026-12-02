import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Wifi,
  WifiOff,
  Download,
  RefreshCw,
  X,
  CheckCircle,
  AlertCircle,
  AlertOctagon,
  CloudUpload
} from 'lucide-react';
import { useSyncStatus } from '../../hooks/useSyncStatus';
import { usePwaUpdate } from '../../hooks/usePwaUpdate';
import { useInstallPrompt } from '../../hooks/useInstallPrompt';
import { GanaBiviLogo } from '../brand/GanaBiviLogo';

const OFFLINE_TOAST_DURATION_MS = 5500;
const RECONNECTED_TOAST_DURATION_MS = 5500;
const SYNC_TOAST_DURATION_MS = 4500;

export default function PwaStatus() {
  const { isOnline, connectivityState, connectivityLabel, state, counts, totalPendingWork, syncState, lastTrigger, lastCycleResult,
    lastCompletedSyncAt } = useSyncStatus();
  const { updateAvailable, pendingApplyAfterSync, applyUpdate } = usePwaUpdate();
  const { canInstall, isInstalled, promptInstall } = useInstallPrompt();

  const [showInstallBanner, setShowInstallBanner] = useState<boolean>(true);
  const [showOfflineToast, setShowOfflineToast] = useState(!isOnline);
  const [reconnectedBanner, setReconnectedBanner] = useState<{
    visible: boolean;
    pendingAtReconnect: number;
  }>({ visible: false, pendingAtReconnect: 0 });
  const [showSyncNotice, setShowSyncNotice] = useState(false);
  const lastObservedConfirmation = useRef(lastCompletedSyncAt);
  const syncNoticeTimers = useRef<{ show: number; hide: number } | null>(null);

  const previousConnectivity = useRef(connectivityState);
  const pendingCountRef = useRef<number>(counts.pendingOperationsCount);

  useEffect(() => {
    pendingCountRef.current = counts.pendingOperationsCount;
  }, [counts.pendingOperationsCount]);

  useEffect(() => () => {
    if (syncNoticeTimers.current) {
      window.clearTimeout(syncNoticeTimers.current.show);
      window.clearTimeout(syncNoticeTimers.current.hide);
    }
  }, []);

  useEffect(() => {
    if (!lastCompletedSyncAt || lastCompletedSyncAt === lastObservedConfirmation.current) return;
    lastObservedConfirmation.current = lastCompletedSyncAt;
    if (syncState !== 'synced' || lastCycleResult?.finishedAt !== lastCompletedSyncAt ||
        (!lastCycleResult.hasDataChanges && lastTrigger !== 'manual')) return;

    if (syncNoticeTimers.current) {
      window.clearTimeout(syncNoticeTimers.current.show);
      window.clearTimeout(syncNoticeTimers.current.hide);
    }
    syncNoticeTimers.current = {
      show: window.setTimeout(() => setShowSyncNotice(true), 0),
      hide: window.setTimeout(() => setShowSyncNotice(false), SYNC_TOAST_DURATION_MS)
    };
  }, [lastCompletedSyncAt, lastCycleResult, lastTrigger, syncState]);

  useEffect(() => {
    const previous = previousConnectivity.current;
    previousConnectivity.current = connectivityState;

    if (connectivityState !== 'online') {
      const showTimer = window.setTimeout(() => {
        setShowOfflineToast(true);
        setReconnectedBanner({ visible: false, pendingAtReconnect: 0 });
      }, 0);
      const hideTimer = window.setTimeout(() => setShowOfflineToast(false), OFFLINE_TOAST_DURATION_MS);
      return () => {
        window.clearTimeout(showTimer);
        window.clearTimeout(hideTimer);
      };
    }

    if (previous !== 'online') {
      const pendingAtReconnect = pendingCountRef.current;
      const showTimer = window.setTimeout(() => {
        setShowOfflineToast(false);
        setReconnectedBanner({ visible: true, pendingAtReconnect });
      }, 0);
      const hideTimer = window.setTimeout(() => {
        setReconnectedBanner({ visible: false, pendingAtReconnect: 0 });
      }, RECONNECTED_TOAST_DURATION_MS);
      return () => {
        window.clearTimeout(showTimer);
        window.clearTimeout(hideTimer);
      };
    }

    return undefined;
  }, [connectivityState]);

  const handleInstallClick = async () => {
    await promptInstall();
  };

  const handleUpdateApp = () => {
    applyUpdate(false);
  };

  return (
    <div className="app-pwa-notices ml-auto flex max-w-md flex-col gap-2 px-3 sm:px-4">
      {showSyncNotice && syncState === 'synced' && (
        <div role="status" aria-live="polite"
          className="pointer-events-auto flex items-center gap-2.5 rounded-xl border border-status-success/25 bg-surface-white p-3.5 text-[13px] font-semibold text-brand-forest shadow-lg">
          <CheckCircle size={18} className="shrink-0 text-status-success" aria-hidden="true" />
          <p className="flex-1">Sincronización completada</p>
          <button type="button" aria-label="Cerrar aviso de sincronización" onClick={() => setShowSyncNotice(false)}
            className="cursor-pointer rounded p-1 text-brand-slate/75 hover:bg-surface-secondary">
            <X size={16} />
          </button>
        </div>
      )}
      {/* Notificación emergente temporal de Modo Offline (se oculta automáticamente y queda en Alertas del Sistema) */}
      {!isOnline && showOfflineToast && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-auto bg-brand-dark text-white p-3.5 rounded-xl shadow-lg border border-border-dark/30 flex items-start justify-between gap-3 animate-in slide-in-from-bottom-4"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <WifiOff size={18} className="text-brand-yellow shrink-0 mt-0.5" />
            <div className="min-w-0">
              <p className="text-[13px] font-bold leading-tight">
                {connectivityLabel} · Modo Offline Activo
              </p>
              <p className="text-[11px] text-white/75 mt-0.5">
                Los cambios se guardan localmente en este dispositivo y se sincronizarán al reconectar.
              </p>
              <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                <span className="text-[10px] bg-brand-yellow/20 text-brand-yellow px-2 py-0.5 rounded font-bold uppercase">
                  {totalPendingWork > 0
                    ? `${counts.pendingOperationsCount} op. • ${counts.pendingFilesCount} arch.`
                    : '0 pendientes'}
                </span>
                <Link
                  to="/alerts?seccion=sistema"
                  onClick={() => setShowOfflineToast(false)}
                  className="text-[11px] font-semibold text-brand-yellow hover:underline"
                >
                  Ver en Alertas del sistema
                </Link>
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowOfflineToast(false)}
            aria-label="Cerrar aviso de modo offline"
            className="p-1 hover:bg-white/15 rounded transition-colors shrink-0 cursor-pointer"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {/* Aviso temporal de Reconexión Recuperada */}
      {isOnline && reconnectedBanner.visible && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-auto bg-status-success text-white p-3.5 rounded-xl shadow-lg flex items-center justify-between gap-3 animate-in slide-in-from-bottom-4"
        >
          <div className="flex items-center gap-2.5">
            <Wifi size={18} className="shrink-0" />
            <div>
              <p className="text-[13px] font-bold leading-tight">Conexión recuperada</p>
              <p className="text-[11px] text-white/90 mt-0.5">
                {reconnectedBanner.pendingAtReconnect > 0
                  ? `${reconnectedBanner.pendingAtReconnect} operación(es) local(es) listas para sincronizar con el servidor.`
                  : 'Conectado nuevamente con el servidor.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setReconnectedBanner({ visible: false, pendingAtReconnect: 0 })}
            aria-label="Cerrar aviso de reconexión"
            className="p-1 hover:bg-white/15 rounded transition-colors shrink-0 cursor-pointer"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {/* Aviso de Conflictos Pendientes */}
      {isOnline && state === 'conflict' && (
        <div
          role="status"
          className="pointer-events-auto bg-purple-700 text-white p-3.5 rounded-xl shadow-lg flex items-center gap-2.5 animate-in slide-in-from-bottom-4"
        >
          <AlertOctagon size={18} className="shrink-0" />
          <p className="text-[12px] font-semibold">
            Tienes {counts.pendingConflictsCount} conflicto(s) de sincronización pendientes de
            revisar.
          </p>
        </div>
      )}

      {/* Aviso de Sincronización en Curso */}
      {isOnline && state === 'syncing' && (
        <div
          role="status"
          className="pointer-events-auto bg-brand-primary text-white p-3.5 rounded-xl shadow-lg flex items-center gap-2.5 animate-in slide-in-from-bottom-4"
        >
          <CloudUpload size={18} className="animate-pulse shrink-0" />
          <p className="text-[12px] font-semibold">
            Sincronizando {counts.pendingOperationsCount} operación(es) y {counts.pendingFilesCount}{' '}
            archivo(s)…
          </p>
        </div>
      )}

      {/* Banner de Actualización Pendiente del Service Worker (conectado a PwaUpdateManager) */}
      {updateAvailable && (
        <div
          role="status"
          className="pointer-events-auto bg-surface-white border border-brand-primary/40 text-brand-slate p-4 rounded-xl shadow-xl flex items-center justify-between gap-3 animate-in slide-in-from-bottom-4"
        >
          <div className="flex items-center gap-2.5">
            <AlertCircle size={18} className="text-brand-primary shrink-0" />
            <div>
              <p className="text-[13px] font-bold">Nueva versión disponible</p>
              <p className="text-[11px] text-brand-slate/65">
                Actualiza la aplicación. Tus datos locales se conservan.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleUpdateApp}
            disabled={pendingApplyAfterSync}
            className="flex items-center gap-1.5 bg-brand-primary hover:bg-brand-dark text-white text-[12px] font-semibold px-3 py-1.5 rounded-md transition-colors shrink-0 disabled:opacity-60"
          >
            <RefreshCw size={14} className={pendingApplyAfterSync ? 'animate-spin' : ''} />{' '}
            {pendingApplyAfterSync ? 'Esperando sync…' : 'Actualizar'}
          </button>
        </div>
      )}

      {/* Promoción de Instalación PWA */}
      {canInstall && !isInstalled && showInstallBanner && (
        <div className="pointer-events-auto bg-surface-white border border-border-light text-brand-slate p-4 rounded-xl shadow-xl flex items-center justify-between gap-3 animate-in slide-in-from-bottom-4">
          <div className="flex items-center gap-2.5">
            <GanaBiviLogo variant="compact" tone="color" size={32} className="shrink-0" />
            <div>
              <p className="text-[13px] font-bold">Instalar GanaBivi</p>
              <p className="text-[11px] text-brand-slate/60">
                Accede desde tu pantalla de inicio y trabaja sin conexión.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleInstallClick()}
              className="flex items-center gap-1.5 bg-brand-primary hover:bg-brand-dark text-white text-[12px] font-semibold px-3 py-1.5 rounded-md transition-colors cursor-pointer"
            >
              <Download size={14} /> Instalar
            </button>
            <button
              type="button"
              onClick={() => setShowInstallBanner(false)}
              aria-label="Cerrar sugerencia de instalación"
              className="p-1 text-brand-slate/40 hover:text-brand-slate rounded transition-colors cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}

    </div>
  );
}
