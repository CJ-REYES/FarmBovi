import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ClockAlert,
  Loader2,
  LogIn,
  RefreshCw,
  ServerCrash,
  ShieldBan,
  ShieldCheck,
  Wifi,
  WifiOff
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { PlatformBridge } from '../../platform';
import { GanaBiviLogo } from '../brand/GanaBiviLogo';
import type { RedirectLocationState } from '../auth/redirect.utils';

export type SessionStatusVariant =
  | 'offline-expired'
  | 'session-revoked'
  | 'server-unreachable'
  | 'offline';

export interface SessionStatusLocationState extends RedirectLocationState {
  variant?: SessionStatusVariant;
  detail?: string;
}

function resolveVariant(
  state: SessionStatusLocationState | null,
  localState?: string | null
): SessionStatusVariant {
  if (state?.variant) return state.variant;
  if (localState === 'revoked') return 'session-revoked';
  if (localState === 'expired' || localState === 'clock_tampered') return 'offline-expired';
  if (state?.reason === 'revalidation-required') return 'offline-expired';
  return 'session-revoked';
}

export default function SessionStatusScreen({
  forcedVariant,
  forcedDetail
}: {
  forcedVariant?: SessionStatusVariant;
  forcedDetail?: string;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const locState = (location.state as SessionStatusLocationState | null) ?? null;
  const { offlineSnapshot } = useAuth();

  const variant =
    forcedVariant ?? resolveVariant(locState, offlineSnapshot.activeAccount?.localSessionState);
  const detail =
    forcedDetail ??
    locState?.detail ??
    locState?.infoMsg ??
    offlineSnapshot.revalidationReason ??
    offlineSnapshot.vaultIntegrityError;

  const [checkingNet, setCheckingNet] = useState(false);
  const [netFeedback, setNetFeedback] = useState<{
    kind: 'online' | 'offline' | 'server-unreachable';
    message: string;
  } | null>(null);

  const handleRetryConnectivity = async () => {
    setCheckingNet(true);
    setNetFeedback(null);
    try {
      const check = await PlatformBridge.connectivity.checkBackendAvailability(4000);
      if (!check.isOnline) {
        setNetFeedback({
          kind: 'offline',
          message: 'Tu dispositivo sigue sin conexión a Internet. Tus datos locales en Outbox permanecen seguros.'
        });
      } else if (!check.backendReachable) {
        setNetFeedback({
          kind: 'server-unreachable',
          message:
            'Hay conexión a red, pero el servidor de GanaBivi no está disponible todavía. Puedes reintentar en unos segundos.'
        });
      } else {
        setNetFeedback({
          kind: 'online',
          message: 'Servidor GanaBivi disponible. Ya puedes iniciar sesión para revalidar tu cuenta.'
        });
      }
    } finally {
      setCheckingNet(false);
    }
  };

  const config = (() => {
    switch (variant) {
      case 'offline-expired':
        return {
          badge: 'Autorización offline caducada',
          title: 'Tu sesión offline ha expirado',
          description:
            detail ||
            'Se alcanzó el límite de tiempo sin conexión o se detectó un cambio en la fecha del dispositivo. Conéctate a Internet para revalidar tu cuenta y tus permisos.',
          Icon: ClockAlert,
          accentClass: 'bg-[#E8B24D]/20 text-[#193F30] border-[#E8B24D]/50'
        };
      case 'session-revoked':
        return {
          badge: 'Acceso revocado por seguridad',
          title: 'Esta sesión fue revocada',
          description:
            detail ||
            'Tu sesión o dispositivo fue revocado (por cierre remoto, cambio de contraseña, revocación de permisos o límite de intentos). Inicia sesión online para reautorizar este dispositivo.',
          Icon: ShieldBan,
          accentClass: 'bg-red-100 text-red-900 border-red-200'
        };
      case 'server-unreachable':
        return {
          badge: 'Servidor temporalmente no disponible',
          title: 'No se pudo conectar con el servidor',
          description:
            detail ||
            'Detectamos red en el dispositivo, pero el servidor de GanaBivi no responde en este momento. Ningún cambio local se ha perdido.',
          Icon: ServerCrash,
          accentClass: 'bg-amber-100 text-amber-900 border-amber-200'
        };
      case 'offline':
        return {
          badge: 'Sin conexión a Internet',
          title: 'Se requiere conexión para continuar',
          description:
            detail ||
            'Esta operación requiere conectividad con el servidor GanaBivi. Comprueba tu señal Wi-Fi o datos móviles y reintenta sin perder tu trabajo.',
          Icon: WifiOff,
          accentClass: 'bg-amber-100 text-amber-900 border-amber-200'
        };
    }
  })();

  const Icon = config.Icon;

  return (
    <div
      className="min-h-screen w-full flex items-center justify-center p-4 sm:p-6"
      style={{
        background: 'linear-gradient(155deg, #143A2E 0%, #1F6B4E 48%, #0F2A38 100%)'
      }}
    >
      <main className="w-full max-w-md rounded-2xl bg-surface-white border border-border-light shadow-2xl overflow-hidden">
        <header className="bg-[#143A2E] text-white px-6 py-5 border-b-2 border-[#E8B24D] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-[#1F6B4E] border border-[#E8B24D]/60 flex items-center justify-center shrink-0">
              <Icon size={22} className="text-[#E8B24D]" aria-hidden="true" />
            </div>
            <div>
              <span className="text-[11px] font-bold uppercase tracking-wider text-[#E8B24D]">
                {config.badge}
              </span>
              <h1 className="font-condensed text-2xl font-bold leading-tight mt-0.5">
                {config.title}
              </h1>
            </div>
          </div>
          <GanaBiviLogo variant="compact" tone="white" size={32} />
        </header>

        <div className="p-6 space-y-5">
          <p className="text-sm text-[#203442] leading-relaxed">{config.description}</p>

          <div
            className={`rounded-xl border px-4 py-3 text-xs flex items-start gap-2.5 ${config.accentClass}`}
          >
            <ShieldCheck size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              <strong>Tus datos locales están protegidos:</strong> las operaciones pendientes en
              Outbox no se eliminan al expirar o revocar la sesión; se sincronizarán una vez que
              revalides tu cuenta online.
            </span>
          </div>

          {netFeedback && (
            <div
              role="status"
              className={`rounded-xl px-3.5 py-2.5 text-xs border flex items-center gap-2 ${
                netFeedback.kind === 'online'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-amber-50 border-amber-200 text-amber-900'
              }`}
            >
              {netFeedback.kind === 'online' ? (
                <Wifi size={15} className="shrink-0" />
              ) : netFeedback.kind === 'server-unreachable' ? (
                <ServerCrash size={15} className="shrink-0" />
              ) : (
                <WifiOff size={15} className="shrink-0" />
              )}
              <span>{netFeedback.message}</span>
            </div>
          )}

          <div className="flex flex-col gap-2.5">
            <button
              type="button"
              onClick={() =>
                navigate('/login', {
                  replace: true,
                  state: {
                    from: locState?.from,
                    registeredEmail: offlineSnapshot.activeAccount?.correo,
                    reason: variant === 'session-revoked' ? 'auth-required' : 'revalidation-required',
                    infoMsg: config.description
                  } satisfies RedirectLocationState
                })
              }
              className="w-full h-11 rounded-xl bg-[#245C45] hover:bg-[#04442F] text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
            >
              <LogIn size={16} />
              Iniciar sesión online y revalidar
            </button>

            <button
              type="button"
              disabled={checkingNet}
              onClick={() => void handleRetryConnectivity()}
              className="w-full h-10 rounded-xl border border-border-dark text-[#203442] font-semibold text-xs flex items-center justify-center gap-2 hover:bg-surface-secondary transition-colors disabled:opacity-50"
            >
              {checkingNet ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <RefreshCw size={14} />
              )}
              Reintentar comprobación de conexión
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}
