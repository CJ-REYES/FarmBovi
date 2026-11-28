import {
  AlertTriangle,
  KeyRound,
  Loader2,
  Lock,
  LogIn,
  RefreshCw,
  ServerCrash,
  ShieldAlert,
  WifiOff
} from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import { useSyncStatus } from '../../hooks/useSyncStatus';
import { OfflineUnlockService } from '../../services/offline-unlock.service';

export interface NativeStatusBannersProps {
  onOpenSyncPanel: () => void;
}

export default function NativeStatusBanners({ onOpenSyncPanel }: NativeStatusBannersProps) {
  const navigate = useNavigate();
  const { session, isOfflineUnlocked, needsOnlineRevalidation, lockSession } = useAuth();
  const sync = useSyncStatus();
  const offerOfflineSetup = OfflineUnlockService.shouldOfferOfflineSetup(session);

  const hasSyncError =
    sync.state === 'error' ||
    sync.counts.failedOperationsCount > 0 ||
    sync.counts.failedFilesCount > 0 ||
    sync.counts.pendingConflictsCount > 0;

  if (!isOfflineUnlocked && !hasSyncError && !offerOfflineSetup) {
    return null;
  }

  return (
    <div className="space-y-3 mb-4">
      {/* 1. Estado de Sesión Offline Activa (PWA desbloqueada localmente sin JWT) */}
      {isOfflineUnlocked && (
        <div
          role="status"
          className="rounded-xl bg-[#143A2E] text-white border border-[#E8B24D]/60 px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-3 shadow-sm"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <ShieldAlert size={16} className="shrink-0 text-[#E8B24D]" aria-hidden="true" />
            <span>
              <strong className="text-[#E8B24D]">Sesión offline activa</strong> (desbloqueo local
              PWA sin JWT).{' '}
              {needsOnlineRevalidation
                ? 'Conexión detectada: revalida tu cuenta online para sincronizar Outbox.'
                : `Los cambios nuevos se encolan localmente (${sync.totalPendingWork} pendientes).`}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                void lockSession().then(() => navigate('/unlock', { replace: true }));
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-white/25 text-white font-semibold hover:bg-white/10 cursor-pointer"
            >
              <Lock size={13} />
              Bloquear
            </button>
            <Link
              to="/login"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#E8B24D] text-[#143A2E] font-bold hover:brightness-105"
            >
              <LogIn size={13} />
              Revalidar online
            </Link>
          </div>
        </div>
      )}

      {/* 2. Error de sincronización accionable */}
      {hasSyncError && (
        <div
          role="alert"
          className="rounded-xl bg-red-50 border border-red-200 text-red-900 px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            {!sync.isOnline ? (
              <WifiOff size={16} className="shrink-0 mt-0.5 text-amber-700" aria-hidden="true" />
            ) : sync.authRequired ? (
              <ShieldAlert size={16} className="shrink-0 mt-0.5 text-red-700" aria-hidden="true" />
            ) : sync.lastErrorMessage?.toLowerCase().includes('servidor') ? (
              <ServerCrash size={16} className="shrink-0 mt-0.5 text-red-700" aria-hidden="true" />
            ) : (
              <AlertTriangle size={16} className="shrink-0 mt-0.5 text-red-700" aria-hidden="true" />
            )}
            <div className="min-w-0">
              <p className="font-bold">
                {sync.authRequired
                  ? 'Sincronización detenida: tu sesión expiró o fue revocada'
                  : sync.counts.pendingConflictsCount > 0
                    ? `Sincronización con ${sync.counts.pendingConflictsCount} conflicto(s) pendiente(s)`
                    : 'Error de sincronización (tus datos locales siguen seguros en Outbox)'}
              </p>
              <p className="text-red-800/90 mt-0.5">
                {sync.lastErrorMessage || sync.statusDetail}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {sync.authRequired ? (
              <Link
                to="/login"
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#1F6B4E] text-white font-semibold hover:bg-[#0E4D36]"
              >
                <LogIn size={13} />
                Reautenticar
              </Link>
            ) : (
              <button
                type="button"
                disabled={sync.isSyncing || !sync.isOnline}
                onClick={() => void sync.triggerManualSync()}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#1F6B4E] text-white font-semibold hover:bg-[#0E4D36] disabled:opacity-50 cursor-pointer"
              >
                {sync.isSyncing ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <RefreshCw size={13} />
                )}
                Reintentar
              </button>
            )}
            <button
              type="button"
              onClick={onOpenSyncPanel}
              className="px-2.5 py-1.5 rounded-lg border border-red-300 text-red-900 font-semibold hover:bg-red-100 cursor-pointer"
            >
              Ver detalle
            </button>
          </div>
        </div>
      )}

      {/* 3. Oferta no intrusiva para configurar Passkey / PIN offline tras primer login online */}
      {offerOfflineSetup && (
        <div className="rounded-xl bg-[#1F6B4E]/10 border border-[#1F6B4E]/25 px-4 py-3 text-xs text-[#163B4D] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <KeyRound size={15} className="shrink-0 text-[#1F6B4E]" aria-hidden="true" />
            <span>
              ¿Trabajas en el campo sin señal? Configura un <strong>PIN local cifrado</strong> y{' '}
              <strong>Passkey (WebAuthn)</strong> para desbloquear tu cuenta sin Internet.
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Link
              to="/settings?tab=seguridad-offline"
              className="px-3 py-1.5 rounded-lg bg-[#1F6B4E] text-white font-semibold hover:bg-[#0E4D36]"
            >
              Configurar acceso offline
            </Link>
            <button
              type="button"
              onClick={() => OfflineUnlockService.dismissSetupOffer()}
              className="px-2 py-1.5 rounded-lg text-[#163B4D]/75 hover:bg-surface-secondary cursor-pointer"
            >
              Más tarde
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
