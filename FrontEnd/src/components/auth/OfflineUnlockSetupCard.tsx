import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Fingerprint,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  RefreshCw,
  Shield,
  ShieldAlert,
  Trash2
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { checkWebAuthnSupport, type WebAuthnSupportStatus } from '../../lib/security/webauthn-local';
import {
  OfflineUnlockService,
  type SecurityAuditEventDto
} from '../../services/offline-unlock.service';

const TTL_OPTIONS = [
  { hours: 24, label: '24 horas' },
  { hours: 72, label: '3 días' },
  { hours: 168, label: '7 días (Recomendado)' },
  { hours: 336, label: '14 días' },
  { hours: 720, label: '30 días (Máximo)' }
];

const INACTIVITY_OPTIONS = [
  { minutes: 5, label: '5 minutos' },
  { minutes: 15, label: '15 minutos (Recomendado)' },
  { minutes: 30, label: '30 minutos' },
  { minutes: 60, label: '60 minutos' }
];

export default function OfflineUnlockSetupCard() {
  const navigate = useNavigate();
  const {
    session,
    isOnlineAuthenticated,
    isOfflineUnlocked,
    offlineSnapshot,
    lockSession,
    logoutAndRemoveLocalAccess
  } = useAuth();

  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [rotatePin, setRotatePin] = useState('');
  const [ttlHours, setTtlHours] = useState<number>(168);
  const [inactivityMinutes, setInactivityMinutes] = useState<number>(15);
  const [webAuthnStatus, setWebAuthnStatus] = useState<WebAuthnSupportStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [recentEvents, setRecentEvents] = useState<SecurityAuditEventDto[]>([]);

  const enrolledForCurrent = session
    ? offlineSnapshot.enrolledAccounts.find((a) => a.userId === session.idUsuario) ?? null
    : null;

  useEffect(() => {
    let active = true;
    void OfflineUnlockService.initialize(isOnlineAuthenticated);
    void checkWebAuthnSupport().then((status) => {
      if (active) setWebAuthnStatus(status);
    });
    void OfflineUnlockService.listSecurityEvents(8).then((events) => {
      if (active) setRecentEvents([...events].reverse());
    });
    return () => {
      active = false;
    };
  }, [
    isOnlineAuthenticated,
    offlineSnapshot.activeAccount?.localSessionState,
    offlineSnapshot.enrolledAccounts.length
  ]);

  if (!session) {
    return null;
  }

  const refreshEvents = async () => {
    const events = await OfflineUnlockService.listSecurityEvents(8);
    setRecentEvents([...events].reverse());
  };

  const handleEnrollPin = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setFeedback(null);

    if (pin.length < 6 || pin.length > 12) {
      setErrorMsg('El PIN local debe tener entre 6 y 12 dígitos numéricos.');
      return;
    }
    if (pin !== confirmPin) {
      setErrorMsg('La confirmación del PIN no coincide.');
      return;
    }

    setSaving(true);
    try {
      await OfflineUnlockService.enrollPinForOnlineSession(session, pin, {
        offlineTtlHours: ttlHours,
        inactivityTimeoutMinutes: inactivityMinutes
      });
      setPin('');
      setConfirmPin('');
      setFeedback(
        'Acceso offline configurado: clave AES-256-GCM envuelta con PBKDF2-HMAC-SHA256 (310,000 iteraciones) y guardada en IndexedDB.'
      );
      await refreshEvents();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo configurar el PIN local.');
    } finally {
      setSaving(false);
    }
  };

  const handleInactivityUpdate = async (minutes: number) => {
    setInactivityMinutes(minutes);
    if (!enrolledForCurrent) return;
    setErrorMsg(null);
    setFeedback(null);
    setSaving(true);
    try {
      await OfflineUnlockService.updateInactivityTimeout(session.idUsuario, minutes);
      setFeedback(`Bloqueo automático por inactividad actualizado a ${minutes} minutos.`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'No se pudo actualizar el tiempo de inactividad.'
      );
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePasskey = async () => {
    if (!enrolledForCurrent) return;
    setErrorMsg(null);
    setFeedback(null);
    setSaving(true);
    try {
      if (enrolledForCurrent.passkeyEnabled) {
        await OfflineUnlockService.disablePasskey(session.idUsuario);
        setFeedback('Passkey desvinculada. Se conserva el desbloqueo por PIN local.');
      } else {
        const updated = await OfflineUnlockService.enablePasskey(session.idUsuario, session);
        setFeedback(
          updated.passkeyPrfBacked
            ? 'Passkey WebAuthn registrada con respaldo criptográfico PRF para descifrar la bóveda offline.'
            : 'Passkey WebAuthn registrada con verificación de firma pública (ECDSA/RSA). Conserva tu PIN como respaldo.'
        );
      }
      await refreshEvents();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo actualizar la Passkey.');
    } finally {
      setSaving(false);
    }
  };

  const handleRotateKey = async () => {
    if (!enrolledForCurrent || rotatePin.length < 6) {
      setErrorMsg('Introduce tu PIN actual para rotar la clave local AES-256-GCM.');
      return;
    }
    setErrorMsg(null);
    setFeedback(null);
    setSaving(true);
    try {
      const rotated = await OfflineUnlockService.rotateDataKey(session.idUsuario, rotatePin);
      setRotatePin('');
      setFeedback(
        `Clave de cifrado local rotada correctamente a versión v${rotated.keyVersion} con nuevo salt y nonce.`
      );
      await refreshEvents();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo rotar la clave local.');
    } finally {
      setSaving(false);
    }
  };

  const handleRevoke = async () => {
    setErrorMsg(null);
    setFeedback(null);
    setSaving(true);
    try {
      await OfflineUnlockService.revokeAccount(session.idUsuario);
      setFeedback(
        'Acceso offline local revocado para esta cuenta. Tus operaciones pendientes en Outbox se conservan seguras.'
      );
      await refreshEvents();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo revocar el acceso offline.');
    } finally {
      setSaving(false);
    }
  };

  const handleLockNow = async () => {
    await lockSession();
    navigate('/unlock', { replace: true });
  };

  const handleSecureLogoutAndRemoveLocal = async () => {
    setSaving(true);
    try {
      await logoutAndRemoveLocalAccess();
      navigate('/login', { replace: true });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="bg-surface-white rounded-xl border border-border-light p-4 sm:p-5 space-y-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-brand-forest/10 text-brand-forest flex items-center justify-center shrink-0">
            <Shield size={18} />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-bold text-brand-forest">
              Acceso Local Offline (Passkey WebAuthn + PIN cifrado)
            </h2>
            <p className="text-xs text-brand-slate/70 break-words">
              Motor: {offlineSnapshot.storageBackend} · Dispositivo:{' '}
              <code className="text-[11px]">{offlineSnapshot.deviceId ?? 'pendiente'}</code>
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {enrolledForCurrent && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleLockNow()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-brand-forest/30 text-brand-forest text-xs font-semibold hover:bg-brand-forest/5 disabled:opacity-50 cursor-pointer"
            >
              <Lock size={14} />
              Bloquear ahora
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSecureLogoutAndRemoveLocal()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-red-200 text-red-700 text-xs font-semibold hover:bg-red-50 disabled:opacity-50 cursor-pointer"
          >
            <LogOut size={14} />
            Cerrar sesión y borrar acceso local
          </button>
        </div>
      </div>

      {isOfflineUnlocked && (
        <div className="rounded-lg bg-amber-50 border border-amber-200 px-3.5 py-2.5 text-xs text-amber-900 flex items-start gap-2">
          <ShieldAlert size={16} className="shrink-0 mt-0.5" />
          <span>
            Estás trabajando con <strong>desbloqueo local offline</strong> (sin JWT activo). Para
            modificar tu PIN, registrar una Passkey o sincronizar cambios en Outbox, conéctate a
            Internet e inicia sesión.
          </span>
        </div>
      )}

      {feedback && (
        <div
          role="status"
          className="rounded-lg bg-emerald-50 border border-emerald-200 px-3.5 py-2.5 text-xs text-emerald-800 flex items-center gap-2"
        >
          <CheckCircle2 size={15} className="shrink-0" />
          <span>{feedback}</span>
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg bg-red-50 border border-red-200 px-3.5 py-2.5 text-xs text-red-800 flex items-center gap-2"
        >
          <AlertCircle size={15} className="shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {enrolledForCurrent && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-lg bg-surface-secondary/60 border border-border-light p-3.5 text-xs">
          <div>
            <p className="text-brand-slate/60 font-medium">Última validación online</p>
            <p className="font-semibold text-brand-slate">
              {new Date(enrolledForCurrent.lastOnlineAuthAtUtc).toLocaleString()}
            </p>
          </div>
          <div>
            <p className="text-brand-slate/60 font-medium">Caducidad de acceso offline</p>
            <p className="font-semibold text-brand-slate">
              {new Date(enrolledForCurrent.offlineExpiresAtUtc).toLocaleString()}
            </p>
          </div>
          <div>
            <p className="text-brand-slate/60 font-medium">Método activo / Versión de clave</p>
            <p className="font-semibold text-brand-slate">
              {enrolledForCurrent.passkeyEnabled ? 'Passkey WebAuthn + PIN local' : 'PIN local'} ·
              AES-256-GCM v{enrolledForCurrent.keyVersion}
            </p>
          </div>
          <div>
            <p className="text-brand-slate/60 font-medium flex items-center gap-1">
              <Clock size={12} /> Bloqueo por inactividad
            </p>
            <select
              aria-label="Tiempo de bloqueo por inactividad"
              value={enrolledForCurrent.inactivityTimeoutMinutes ?? inactivityMinutes}
              disabled={saving}
              onChange={(e) => void handleInactivityUpdate(Number(e.target.value))}
              className="mt-1 h-8 px-2 rounded-md border border-border-light bg-surface-white text-xs font-semibold text-brand-slate"
            >
              {INACTIVITY_OPTIONS.map((opt) => (
                <option key={opt.minutes} value={opt.minutes}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {isOnlineAuthenticated && (
        <form onSubmit={(e) => void handleEnrollPin(e)} className="space-y-3 pt-1">
          <p className="text-xs text-brand-slate/75 leading-relaxed">
            El PIN local nunca se guarda en texto plano ni en <code>localStorage</code>: deriva una
            llave mediante <strong>PBKDF2-HMAC-SHA256 (310,000 iteraciones + salt único)</strong>{' '}
            para proteger una clave <strong>AES-256-GCM</strong> exclusiva de tu cuenta. Si olvidas
            tu PIN o pierdes tu Passkey, inicia sesión online con tu correo y contraseña para
            restablecer el acceso local y recuperar tus datos del servidor.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label
                htmlFor="setup-offline-pin"
                className="block text-xs font-semibold text-brand-slate mb-1"
              >
                {enrolledForCurrent ? 'Nuevo PIN (6-12 dígitos)' : 'PIN local (6-12 dígitos)'}
              </label>
              <input
                id="setup-offline-pin"
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                maxLength={12}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                placeholder="Ej. 482917"
                className="w-full h-10 px-3 rounded-lg border border-border-light bg-surface-app text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="setup-offline-pin-confirm"
                className="block text-xs font-semibold text-brand-slate mb-1"
              >
                Confirmar PIN
              </label>
              <input
                id="setup-offline-pin-confirm"
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                maxLength={12}
                value={confirmPin}
                onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, ''))}
                placeholder="Repite tu PIN"
                className="w-full h-10 px-3 rounded-lg border border-border-light bg-surface-app text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="setup-offline-ttl"
                className="block text-xs font-semibold text-brand-slate mb-1"
              >
                Vigencia offline máxima
              </label>
              <select
                id="setup-offline-ttl"
                value={ttlHours}
                onChange={(e) => setTtlHours(Number(e.target.value))}
                className="w-full h-10 px-3 rounded-lg border border-border-light bg-surface-app text-sm"
              >
                {TTL_OPTIONS.map((opt) => (
                  <option key={opt.hours} value={opt.hours}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label
                htmlFor="setup-inactivity-timeout"
                className="block text-xs font-semibold text-brand-slate mb-1"
              >
                Bloqueo por inactividad
              </label>
              <select
                id="setup-inactivity-timeout"
                value={inactivityMinutes}
                onChange={(e) => setInactivityMinutes(Number(e.target.value))}
                className="w-full h-10 px-3 rounded-lg border border-border-light bg-surface-app text-sm"
              >
                {INACTIVITY_OPTIONS.map((opt) => (
                  <option key={opt.minutes} value={opt.minutes}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={saving || pin.length < 6}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-brand-primary text-white text-xs font-semibold hover:bg-brand-dark disabled:opacity-50 cursor-pointer"
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <KeyRound size={14} />}
              {enrolledForCurrent ? 'Actualizar PIN y política offline' : 'Activar desbloqueo offline'}
            </button>

            {enrolledForCurrent && webAuthnStatus?.supported && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleTogglePasskey()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-brand-primary/35 text-brand-forest text-xs font-semibold hover:bg-brand-primary/10 disabled:opacity-50 cursor-pointer"
              >
                <Fingerprint size={14} />
                {enrolledForCurrent.passkeyEnabled
                  ? 'Desactivar Passkey'
                  : `Registrar ${webAuthnStatus.platformLabel}`}
              </button>
            )}

            {enrolledForCurrent && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleRevoke()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-red-200 text-red-700 text-xs font-semibold hover:bg-red-50 disabled:opacity-50 cursor-pointer"
              >
                <Trash2 size={14} />
                Revocar acceso offline
              </button>
            )}
          </div>

          {enrolledForCurrent && (
            <div className="pt-3 border-t border-border-light flex flex-wrap items-end gap-2">
              <div className="min-w-[180px]">
                <label
                  htmlFor="rotate-key-pin"
                  className="block text-[11px] font-semibold text-brand-slate/75 mb-1"
                >
                  Rotar clave AES-256-GCM (PIN actual)
                </label>
                <input
                  id="rotate-key-pin"
                  type="password"
                  inputMode="numeric"
                  maxLength={12}
                  value={rotatePin}
                  onChange={(e) => setRotatePin(e.target.value.replace(/\D/g, ''))}
                  placeholder="PIN actual"
                  className="w-full h-9 px-3 rounded-lg border border-border-light bg-surface-app text-xs"
                />
              </div>
              <button
                type="button"
                disabled={saving || rotatePin.length < 6}
                onClick={() => void handleRotateKey()}
                className="inline-flex items-center gap-1.5 px-3 h-9 rounded-lg border border-border-light text-xs font-semibold text-brand-slate hover:bg-surface-secondary disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw size={13} />
                Rotar clave local
              </button>
            </div>
          )}

          {webAuthnStatus && !webAuthnStatus.supported && webAuthnStatus.reason && (
            <p className="text-[11px] text-brand-slate/65">
              Passkeys / WebAuthn: {webAuthnStatus.reason}
            </p>
          )}
        </form>
      )}

      {recentEvents.length > 0 && (
        <div className="pt-2 border-t border-border-light space-y-1.5">
          <p className="text-[11px] font-bold uppercase tracking-wider text-brand-slate/50">
            Eventos recientes de seguridad local
          </p>
          <ul className="space-y-1 max-h-36 overflow-y-auto text-[11px] text-brand-slate/80">
            {recentEvents.map((ev, idx) => (
              <li key={`${ev.timestampUtcMs}-${idx}`} className="flex justify-between gap-2">
                <span className="truncate">
                  <strong className="text-brand-slate">{ev.eventType}</strong>: {ev.detail}
                </span>
                <span className="text-brand-slate/50 shrink-0">
                  {new Date(ev.timestampUtcMs).toLocaleTimeString()}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
