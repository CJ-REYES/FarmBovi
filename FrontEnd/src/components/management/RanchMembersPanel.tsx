import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, ranchPersonnelApi, usuarioRanchosApi, usuariosApi, type RanchInvitation } from '../../lib/api';
import { AuthService } from '../../services/auth.service';
import { RANCH_ROLES, isRanchAdminRole, type UsuarioRanchoDto, type UsuarioResponseDto } from '../../types/auth';
import ModalOverlay from '../ui/ModalOverlay';

function isActiveMember(member: UsuarioRanchoDto): boolean {
  return member.estado.trim().toLowerCase() === 'activo' && !member.fechaBaja;
}

const controlClass = 'min-h-11 rounded-md border border-border-light bg-surface-white px-3 text-sm text-brand-slate focus:border-brand-primary';
const buttonClass = `${controlClass} font-semibold hover:border-brand-primary disabled:opacity-50`;

function RoleSelect({ current }: { current?: string }) {
  const selected = RANCH_ROLES.find((role) => role.toLowerCase() === current?.trim().toLowerCase());
  return (
    <label className="grid gap-1 text-sm font-semibold text-brand-slate">
      Rol
      <select name="rol" required defaultValue={selected ?? ''} className={controlClass}>
        <option value="" disabled>Selecciona un rol</option>
        {RANCH_ROLES.map((role) => <option key={role} value={role}>{role}</option>)}
      </select>
    </label>
  );
}

interface RanchMembersPanelProps {
  ranchId: string;
  ranchName: string;
  userId: string;
  onClose: () => void;
  onOwnMembershipChange: () => void;
}

interface RanchMembersData {
  memberships: UsuarioRanchoDto[];
  users: UsuarioResponseDto[];
  eligibleUsers: Awaited<ReturnType<typeof ranchPersonnelApi.eligible>>;
}

async function loadRanchMembers(ranchId: string, userId: string, signal: AbortSignal): Promise<RanchMembersData | null> {
  const [allMemberships, users, eligibleUsers] = await Promise.all([
    usuarioRanchosApi.list(signal),
    usuariosApi.list(signal),
    ranchPersonnelApi.eligible(ranchId, signal)
  ]);
  const memberships = allMemberships.filter((member) => member.idRancho === ranchId);
  const allowed = memberships.some((member) =>
    member.idUsuario === userId && isActiveMember(member) && isRanchAdminRole(member.rol)
  );
  return allowed ? { memberships, users, eligibleUsers } : null;
}

function RanchInvitations({ ranchId }: { ranchId: string }) {
  const [invitations, setInvitations] = useState<RanchInvitation[]>([]);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void ranchPersonnelApi.invitations(ranchId, controller.signal).then(
      (rows) => { if (!controller.signal.aborted) { setInvitations(rows); setLoaded(true); setBusy(false); } },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : 'No se pudieron consultar las invitaciones.');
        setBusy(false);
      }
    );
    return () => controller.abort();
  }, [ranchId]);

  async function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = new FormData(form);
    setBusy(true);
    setError('');
    setCode('');
    try {
      const result = await ranchPersonnelApi.invite(ranchId, String(input.get('correo') ?? '').trim(), String(input.get('rol') ?? ''));
      setInvitations((rows) => [...rows, result.invitacion]);
      setLoaded(true);
      setCode(result.codigo);
      form.reset();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo generar la invitación.');
    } finally {
      setBusy(false);
    }
  }

  async function cancel(invitation: RanchInvitation) {
    setBusy(true);
    setError('');
    try {
      await ranchPersonnelApi.cancel(ranchId, invitation.idInvitacion);
      setInvitations((rows) => rows.filter((row) => row.idInvitacion !== invitation.idInvitacion));
      setCode('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo cancelar la invitación.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3 border-t border-border-light pt-4">
      <h3 className="font-bold text-brand-forest">Agregar trabajador</h3>
      <form onSubmit={(event) => void invite(event)}>
        <fieldset disabled={busy} className="flex flex-wrap items-end gap-2">
          <label className="grid min-w-0 gap-1 text-sm font-semibold text-brand-slate">
            Correo del trabajador
            <input type="email" name="correo" required maxLength={254} className={controlClass} />
          </label>
          <RoleSelect />
          <button className={buttonClass} type="submit">Generar invitación</button>
        </fieldset>
      </form>
      {error && <p role="alert" className="text-sm text-status-error">{error}</p>}
      {code && (
        <label className="grid gap-1 text-sm text-brand-slate">
          Comparte este código en privado con la persona invitada. Solo se muestra al generarlo.
          <input readOnly value={code} onFocus={(event) => event.currentTarget.select()} className={`${controlClass} font-mono`} aria-label="Código generado" />
        </label>
      )}
      {loaded && invitations.length > 0 && (
        <ul className="space-y-2" aria-label="Invitaciones pendientes">
          {invitations.map((invitation) => (
            <li key={invitation.idInvitacion} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="min-w-0 break-all">{invitation.correo} · {invitation.rol} · vence {new Date(invitation.expiraEn).toLocaleDateString()}</span>
              <button className={buttonClass} type="button" disabled={busy} onClick={() => void cancel(invitation)}>Cancelar invitación</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function RanchMembersPanel({ ranchId, ranchName, userId, onClose, onOwnMembershipChange }: RanchMembersPanelProps) {
  const [data, setData] = useState<RanchMembersData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const session = useRef<AbortController | null>(null);
  const mutationInFlight = useRef(false);

  const finishLoad = useCallback((signal: AbortSignal, result: RanchMembersData | null, failure?: unknown) => {
    if (signal.aborted) return;
    setData(result);
    setError(failure instanceof Error ? failure.message : failure ? 'No se pudieron consultar las membresías.' : '');
    setLoading(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    void loadRanchMembers(ranchId, userId, controller.signal).then(
      (result) => finishLoad(controller.signal, result),
      (err) => finishLoad(controller.signal, null, err)
    );
    return () => controller.abort();
  }, [finishLoad, ranchId, userId]);

  const reload = (signal: AbortSignal) => {
    setError('');
    setLoading(true);
    return loadRanchMembers(ranchId, userId, signal).then(
      (result) => finishLoad(signal, result),
      (err) => finishLoad(signal, null, err)
    );
  };

  const mutate = async (changedUserId: string, request: () => Promise<unknown>, message: string) => {
    const signal = session.current?.signal;
    if (!signal || signal.aborted || !data || mutationInFlight.current) return;
    mutationInFlight.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await request();
      if (signal.aborted) return;
      setConfirmRevoke(null);
      if (changedUserId === userId) {
        await AuthService.bootstrapSession();
        if (!signal.aborted) onOwnMembershipChange();
      }
      if (signal.aborted) return;
      setNotice(message);
      await reload(signal);
    } catch (err) {
      if (!signal.aborted) {
        if (err instanceof ApiError && err.status === 412) {
          setData(null);
          setConfirmRevoke(null);
        }
        setError(err instanceof Error ? err.message : 'No se pudo guardar la membresía.');
      }
    } finally {
      mutationInFlight.current = false;
      if (!signal.aborted) setSaving(false);
    }
  };

  const usersById = new Map(data?.users.map((user) => [user.idUsuario, user]));
  const linkableUsers = data?.eligibleUsers ?? [];

  const linkUser = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    const target = linkableUsers.find(({ idUsuario }) => idUsuario === input.get('idUsuario'));
    const role = String(input.get('rol') ?? '');
    if (!target || !RANCH_ROLES.includes(role)) return;
    void mutate(target.idUsuario, () => usuarioRanchosApi.create({
      idUsuario: target.idUsuario, idRancho: ranchId, rol: role, estado: 'Activo'
    }), 'Membresía vinculada.');
  };

  const updateMember = (event: FormEvent<HTMLFormElement>, member: UsuarioRanchoDto) => {
    event.preventDefault();
    const role = String(new FormData(event.currentTarget).get('rol') ?? '');
    if (!RANCH_ROLES.includes(role)) return;
    const active = isActiveMember(member);
    if (active && role === member.rol) return;
    void mutate(member.idUsuario, () => usuarioRanchosApi.update(member.idUsuarioRancho, {
      idUsuario: member.idUsuario, idRancho: ranchId, rol: role, estado: 'Activo'
    }, member.versionRegistro), active ? 'Rol actualizado.' : 'Membresía reactivada.');
  };

  return (
    <ModalOverlay labelledBy="ranch-members-title" onDismiss={() => !mutationInFlight.current && onClose()}>
      <div className="w-full max-w-2xl rounded-xl border border-border-light bg-surface-white p-4 shadow-xl sm:p-6">
        <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="ranch-members-title" className="text-xl font-bold text-brand-forest">Personal del rancho</h2>
            <p className="break-words text-sm text-brand-slate">{ranchName}</p>
          </div>
          <button type="button" className={buttonClass} disabled={saving} onClick={onClose}>Cerrar</button>
        </header>

        {loading && <p role="status" className="text-sm">Consultando membresías…</p>}
        {notice && <p role="status" className="mb-3 text-sm font-semibold text-status-success">{notice}</p>}
        {error && (
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            <p role="alert" className="text-status-error">{error}</p>
            <button
              type="button"
              className={buttonClass}
              disabled={saving || loading}
              onClick={() => session.current && void reload(session.current.signal)}
            >
              Volver a consultar
            </button>
          </div>
        )}
        {!loading && !error && !data && (
          <p role="status" className="text-sm">La sesión ya no tiene permisos de administración en este rancho.</p>
        )}
        {data && (
          <fieldset disabled={saving || loading} className="min-w-0 space-y-4">
            <ul className="divide-y divide-border-light" aria-label="Personal del rancho">
              {data.memberships.map((member) => {
                const active = isActiveMember(member);
                const visibleUser = usersById.get(member.idUsuario);
                return (
                  <li key={member.idUsuarioRancho} className="space-y-2 py-3">
                    <div className="min-w-0">
                      <p className="break-words font-semibold text-brand-forest">
                        {visibleUser?.nombre || 'Membresía histórica'} {member.idUsuario === userId && '(tú)'}
                      </p>
                      <p className="break-all text-sm text-brand-slate">{visibleUser?.correo || member.idUsuario}</p>
                      <p className="text-sm text-brand-slate">{active ? 'Activa' : 'Inactiva'} · {member.rol}</p>
                    </div>
                    <form
                      key={member.versionRegistro}
                      onSubmit={(event) => updateMember(event, member)}
                      className="flex flex-wrap items-end gap-2"
                    >
                      <RoleSelect current={member.rol} />
                      <button type="submit" className={buttonClass}>{active ? 'Guardar rol' : 'Restablecer acceso'}</button>
                      {active && (
                        <button type="button" className={buttonClass} onClick={() => setConfirmRevoke(member.idUsuarioRancho)}>
                          Retirar acceso
                        </button>
                      )}
                    </form>
                    {confirmRevoke === member.idUsuarioRancho && active && (
                      <div className="space-y-2 rounded-md border border-border-light p-3">
                        <p className="text-sm text-brand-slate">¿Retirar su acceso a este rancho?</p>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            className={buttonClass}
                            onClick={() => void mutate(
                              member.idUsuario,
                              () => usuarioRanchosApi.revoke(member.idUsuarioRancho, member.versionRegistro),
                              'Membresía revocada.'
                            )}
                          >
                            Confirmar retiro
                          </button>
                          <button type="button" className={buttonClass} onClick={() => setConfirmRevoke(null)}>Cancelar</button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {linkableUsers.length > 0 && (
              <form onSubmit={linkUser} className="space-y-2 border-t border-border-light pt-4">
                <h3 className="font-bold text-brand-forest">Vincular una cuenta existente</h3>
                <div className="flex flex-wrap items-end gap-2">
                  <label className="grid min-w-0 gap-1 text-sm font-semibold text-brand-slate">
                    Cuenta
                    <select name="idUsuario" defaultValue="" required className={`${controlClass} w-full`}>
                      <option value="" disabled>Selecciona una cuenta</option>
                      {linkableUsers.map((user) => <option key={user.idUsuario} value={user.idUsuario}>{user.nombre} ({user.correo})</option>)}
                    </select>
                  </label>
                  <RoleSelect />
                  <button type="submit" className={buttonClass}>Vincular</button>
                </div>
              </form>
            )}
          </fieldset>
        )}
        {data && <RanchInvitations ranchId={ranchId} />}
      </div>
    </ModalOverlay>
  );
}
