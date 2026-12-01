import { useState, type FormEvent } from 'react';
import { ranchPersonnelApi, type RanchInvitationPreview } from '../../lib/api';

interface RanchInvitationAcceptanceProps {
  onAccepted: () => Promise<void>;
}

export default function RanchInvitationAcceptance({ onAccepted }: RanchInvitationAcceptanceProps) {
  const [code, setCode] = useState('');
  const [preview, setPreview] = useState<RanchInvitationPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function checkInvitation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      setPreview(await ranchPersonnelApi.preview(code));
    } catch (failure) {
      setPreview(null);
      setError(failure instanceof Error ? failure.message : 'No se pudo consultar la invitación.');
    } finally {
      setBusy(false);
    }
  }

  async function acceptInvitation() {
    setBusy(true);
    setError('');
    try {
      const { yaAceptada } = await ranchPersonnelApi.accept(code);
      setPreview(null);
      setCode('');
      setNotice(yaAceptada ? 'El código ya se utilizó. Consulta los ranchos a los que tienes acceso.' : 'Invitación aceptada.');
      await onAccepted();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo actualizar el acceso.');
    } finally {
      setBusy(false);
    }
  }

  const buttonClass = 'min-h-11 rounded-md border border-brand-primary px-3 text-sm font-semibold text-brand-forest disabled:opacity-50';
  return (
    <details className="rounded-xl border border-border-light bg-surface-white px-4 py-3">
      <summary className="cursor-pointer font-semibold text-brand-forest">Tengo una invitación</summary>
      <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(event) => void checkInvitation(event)}>
        <label className="grid min-w-0 grow gap-1 text-sm text-brand-slate">
          Código de invitación
          <input
            autoComplete="off" autoCapitalize="none" spellCheck={false} required pattern="[0-9A-Fa-f]{64}"
            value={code} disabled={busy}
            onChange={(event) => { setCode(event.target.value.trim()); setPreview(null); setError(''); setNotice(''); }}
            className="min-h-11 min-w-0 rounded-md border border-border-light px-3 font-mono"
          />
        </label>
        <button className={buttonClass} type="submit" disabled={busy}>Consultar invitación</button>
      </form>
      {preview && (
        <div className="mt-3 space-y-2 text-sm text-brand-slate">
          <p>Rancho <strong>{preview.nombreRancho}</strong> · Rol <strong>{preview.rol}</strong></p>
          <p>Vence el {new Date(preview.expiraEn).toLocaleDateString()}.</p>
          <button className={buttonClass} type="button" disabled={busy} onClick={() => void acceptInvitation()}>
            Aceptar acceso al rancho
          </button>
        </div>
      )}
      {notice && <p role="status" className="mt-2 text-sm text-status-success">{notice}</p>}
      {error && <p role="alert" className="mt-2 text-sm text-status-error">{error}</p>}
    </details>
  );
}
