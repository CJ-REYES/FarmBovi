import { useEffect, useState, type FormEvent } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  Clock,
  Fingerprint,
  KeyRound,
  Loader2,
  Lock,
  LogIn,
  ShieldCheck,
  Users,
  Wifi,
  WifiOff
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useConnectivity } from '../../hooks/useConnectivity';
import { checkWebAuthnSupport } from '../../lib/security/webauthn-local';
import { AuthService } from '../../services/auth.service';
import { OfflineUnlockService } from '../../services/offline-unlock.service';
import { GanaBiviLogo } from '../brand/GanaBiviLogo';
import { resolveSafeRedirectPath, type RedirectLocationState } from './redirect.utils';

function formatRemainingWindow(remainingMs: number): string {
  if (remainingMs <= 0) return 'Caducado';
  const totalHours = Math.floor(remainingMs / 3_600_000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (days > 0) return `${days}d ${hours}h restantes`;
  const mins = Math.max(1, Math.floor((remainingMs % 3_600_000) / 60_000));
  return totalHours > 0 ? `${totalHours}h ${mins}m restantes` : `${mins}m restantes`;
}

function formatCooldown(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export default function OfflineUnlockPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const redirectState = (location.state as RedirectLocationState | null) ?? null;
  const postUnlockTarget = resolveSafeRedirectPath(redirectState, '/dashboard');
  const { isAuthenticated, offlineSnapshot } = useAuth();
  const { isOnline } = useConnectivity();

  const [selectedUserId, setSelectedUserId] = useState<string>(
    () => offlineSnapshot.activeAccount?.userId ?? offlineSnapshot.enrolledAccounts[0]?.userId ?? ''
  );
  const [pin, setPin] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [passkeySupported, setPasskeySupported] = useState(false);
  const [passkeyLabel, setPasskeyLabel] = useState('Passkey / Biometría del dispositivo');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [requiresOnline, setRequiresOnline] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState<number>(
    () => offlineSnapshot.activeAccount?.retryAfterSeconds ?? 0
  );

  const activeAccount =
    offlineSnapshot.enrolledAccounts.find((a) => a.userId === selectedUserId) ??
    offlineSnapshot.activeAccount ??
    offlineSnapshot.enrolledAccounts[0] ??
    null;

  useEffect(() => {
    let active = true;
    void checkWebAuthnSupport().then((status) => {
      if (!active) return;
      setPasskeySupported(status.supported);
      setPasskeyLabel(status.platformLabel);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = setInterval(() => {
      setCooldownSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownSeconds]);

  if (isAuthenticated) {
    return <Navigate to={postUnlockTarget} replace />;
  }

  if (!offlineSnapshot.hasEnrolledAccount || !activeAccount) {
    return (
      <Navigate
        to="/login"
        replace
        state={{
          from: redirectState?.from,
          reason: 'auth-required',
          infoMsg: 'Inicia sesión con Internet para vincular tu cuenta y configurar acceso offline.'
        } satisfies RedirectLocationState}
      />
    );
  }

  const handleAccountSelect = async (nextUserId: string) => {
    setErrorMsg(null);
    setPin('');
    setSelectedUserId(nextUserId);
    try {
      const target = await OfflineUnlockService.switchActiveAccount(nextUserId);
      setCooldownSeconds(target.retryAfterSeconds ?? 0);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo cambiar la cuenta activa.');
    }
  };

  const handlePinUnlock = async (e: FormEvent) => {
    e.preventDefault();
    if (cooldownSeconds > 0) return;
    setErrorMsg(null);
    const submittedPin = pin.trim();
    setPin('');
    if (!submittedPin) {
      setErrorMsg('Introduce tu PIN local de 6 a 12 dígitos.');
      return;
    }

    setSubmitting(true);
    try {
      const outcome = await AuthService.unlockOfflineWithPin(submittedPin, activeAccount.userId);
      if (outcome.unlocked) {
        navigate(postUnlockTarget, { replace: true });
        return;
      }
      setErrorMsg(outcome.message);
      setRequiresOnline(outcome.requiresOnlineRevalidation);
      if (typeof outcome.retryAfterSeconds === 'number' && outcome.retryAfterSeconds > 0) {
        setCooldownSeconds(outcome.retryAfterSeconds);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error al validar el PIN local.');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePasskeyUnlock = async () => {
    if (cooldownSeconds > 0) return;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const outcome = await AuthService.unlockOfflineWithPasskey(activeAccount.userId);
      if (outcome.unlocked) {
        navigate(postUnlockTarget, { replace: true });
        return;
      }
      setErrorMsg(outcome.message);
      setRequiresOnline(outcome.requiresOnlineRevalidation);
      if (typeof outcome.retryAfterSeconds === 'number' && outcome.retryAfterSeconds > 0) {
        setCooldownSeconds(outcome.retryAfterSeconds);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo completar el desbloqueo con Passkey.');
    } finally {
      setSubmitting(false);
    }
  };

  // Nunca mostrar botón Passkey si el navegador no soporta WebAuthn o la cuenta no registró una
  const canUsePasskey = Boolean(passkeySupported && activeAccount.passkeyEnabled);
  const isTemporarilyLocked = cooldownSeconds > 0;
  const blockedOnlineOnly =
    requiresOnline ||
    activeAccount.requiresOnlineRevalidation ||
    Boolean(offlineSnapshot.vaultIntegrityError);

  const isRevoked = activeAccount.localSessionState === 'revoked';

  return (
    <div
      className="h-screen overflow-y-auto flex items-center justify-center p-4 sm:p-6"
      style={{
        background: 'linear-gradient(155deg, #143A2E 0%, #1F6B4E 48%, #0F2A38 100%)'
      }}
    >
      <main className="w-full max-w-md bg-surface-white rounded-2xl border border-border-light shadow-2xl overflow-hidden my-auto">
        <header className="bg-[#143A2E] text-white px-5 sm:px-6 py-5 border-b-2 border-[#E8B24D] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <GanaBiviLogo variant="symbol" tone="white" size={42} />
            <div className="min-w-0">
              <p className="text-[11px] font-bold uppercase tracking-widest text-[#E8B24D]">
                Desbloqueo local PWA
              </p>
              <h1 className="text-xl font-bold text-white font-condensed truncate">
                Desbloquear GanaBivi
              </h1>
            </div>
          </div>
          <Lock size={18} className="text-[#E8B24D]/80 shrink-0" aria-hidden="true" />
        </header>

        <div className="p-5 sm:p-6 space-y-5">
          <div className="rounded-xl bg-surface-secondary/70 border border-border-light p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-bold text-[#163B4D] truncate">{activeAccount.nombre}</p>
                <p className="text-xs text-[#163B4D]/75 truncate">{activeAccount.correo}</p>
              </div>
              <span
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold shrink-0 ${
                  isOnline
                    ? 'bg-emerald-100 text-[#0E4D36]'
                    : 'bg-[#E8B24D]/25 text-[#143A2E]'
                }`}
              >
                {isOnline ? <Wifi size={12} /> : <WifiOff size={12} />}
                {isOnline ? 'Red disponible' : 'Modo offline'}
              </span>
            </div>
            <div className="text-[11px] text-[#163B4D]/75 flex flex-wrap gap-x-3 gap-y-1 pt-1 border-t border-border-light/60">
              <span>
                Cifrado: <strong>AES-256-GCM (v{activeAccount.keyVersion})</strong>
              </span>
              <span>
                Vigencia local: <strong>{formatRemainingWindow(activeAccount.remainingOfflineMs)}</strong>
              </span>
            </div>
          </div>

          {offlineSnapshot.enrolledAccounts.length > 1 && (
            <div className="space-y-1.5">
              <label
                htmlFor="offline-account-selector"
                className="flex items-center gap-1.5 text-xs font-semibold text-[#163B4D]/80"
              >
                <Users size={14} />
                Cuenta en este navegador
              </label>
              <select
                id="offline-account-selector"
                value={activeAccount.userId}
                onChange={(e) => void handleAccountSelect(e.target.value)}
                className="w-full h-10 px-3 rounded-lg border border-border-light bg-surface-white text-sm text-[#163B4D]"
              >
                {offlineSnapshot.enrolledAccounts.map((acc) => (
                  <option key={acc.userId} value={acc.userId}>
                    {acc.nombre} ({acc.correo})
                  </option>
                ))}
              </select>
            </div>
          )}

          {(errorMsg || offlineSnapshot.vaultIntegrityError || activeAccount.revalidationReason) && (
            <div
              role="alert"
              className="rounded-xl bg-red-50 border border-red-200 text-red-800 px-3.5 py-3 text-xs flex items-start gap-2"
            >
              <AlertCircle size={16} className="shrink-0 mt-0.5" />
              <span>
                {errorMsg ||
                  offlineSnapshot.vaultIntegrityError ||
                  activeAccount.revalidationReason}
              </span>
            </div>
          )}

          {isTemporarilyLocked && !blockedOnlineOnly && (
            <div
              role="status"
              className="rounded-xl bg-amber-50 border border-amber-200 text-amber-900 px-3.5 py-2.5 text-xs flex items-center gap-2"
            >
              <Clock size={15} className="shrink-0" />
              <span>
                Espera <strong>{formatCooldown(cooldownSeconds)}</strong> antes de volver a intentar
                el desbloqueo local.
              </span>
            </div>
          )}

          {!blockedOnlineOnly ? (
            <form onSubmit={(e) => void handlePinUnlock(e)} className="space-y-4">
              {canUsePasskey && (
                <button
                  type="button"
                  disabled={submitting || isTemporarilyLocked}
                  onClick={() => void handlePasskeyUnlock()}
                  className="w-full min-h-[44px] rounded-xl border-2 border-[#1F6B4E]/45 bg-[#1F6B4E]/5 text-[#143A2E] font-bold text-sm flex items-center justify-center gap-2 hover:bg-[#1F6B4E]/12 disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <Fingerprint size={18} className="text-[#1F6B4E]" />
                  Usar {passkeyLabel}
                </button>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="offline-pin-input"
                  className="flex items-center gap-1.5 text-xs font-semibold text-[#163B4D]"
                >
                  <KeyRound size={14} />
                  PIN local (6 a 12 dígitos)
                </label>
                <input
                  id="offline-pin-input"
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={12}
                  value={pin}
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                  placeholder="Introduce tu PIN local"
                  disabled={submitting || isTemporarilyLocked}
                  className="w-full h-11 px-3.5 rounded-lg border border-border-light bg-surface-app text-base tracking-[0.3em] text-[#163B4D] focus:outline-none focus:border-[#1F6B4E] disabled:opacity-50"
                />
              </div>

              <button
                type="submit"
                disabled={submitting || isTemporarilyLocked || pin.length < 6}
                className="w-full min-h-[44px] rounded-xl bg-[#1F6B4E] text-white font-semibold text-sm flex items-center justify-center gap-2 hover:bg-[#0E4D36] disabled:opacity-50 transition-colors cursor-pointer"
              >
                {submitting ? <Loader2 size={16} className="animate-spin" /> : <ShieldCheck size={16} />}
                {isTemporarilyLocked
                  ? `Reintento disponible en ${formatCooldown(cooldownSeconds)}`
                  : 'Desbloquear datos locales'}
              </button>
            </form>
          ) : (
            <div className="rounded-xl bg-amber-50 border border-amber-200 p-3.5 text-xs text-amber-900 space-y-2">
              <p className="font-semibold">
                {isRevoked
                  ? 'Sesión revocada: requiere inicio de sesión online'
                  : 'Acceso offline expirado o bloqueado: requiere revalidación online'}
              </p>
              <p>
                Tus operaciones locales pendientes en Outbox permanecen aisladas y seguras en este
                navegador. Inicia sesión con Internet para revalidar tu cuenta y sincronizar.
              </p>
            </div>
          )}

          <div className="pt-2 border-t border-border-light flex flex-col gap-2">
            <button
              type="button"
              onClick={() => {
                void OfflineUnlockService.recordSecurityEvent(
                  'OFFLINE_ONLINE_LOGIN_REQUESTED',
                  'El usuario eligió iniciar sesión online desde la pantalla de desbloqueo local PWA.',
                  activeAccount.userId
                );
                navigate('/login', {
                  replace: true,
                  state: {
                    from: redirectState?.from,
                    registeredEmail: activeAccount.correo,
                    reason: blockedOnlineOnly ? 'revalidation-required' : 'auth-required'
                  } satisfies RedirectLocationState
                });
              }}
              className="w-full min-h-[40px] rounded-lg border border-border-light text-[#163B4D] font-medium text-xs flex items-center justify-center gap-2 hover:bg-surface-secondary transition-colors cursor-pointer"
            >
              <LogIn size={15} />
              Iniciar sesión con Internet / Recuperar acceso
            </button>
            <p className="text-[11px] text-center text-[#163B4D]/65 leading-snug">
              El desbloqueo local PWA nunca emite un JWT ni sustituye la verificación del backend;
              los cambios offline se encolan en Outbox hasta reconectar.
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}
