import { useState, type FormEvent } from 'react';
import { useSharedCattle } from '../../hooks/useCattle';
import { useAuth } from '../../hooks/useAuth';
import { PastureService, type PastureInput } from '../../services/pasture.service';
import type { LocalPasture } from '../../lib/database/schema';
import RecordSyncBadge from '../shared/RecordSyncBadge';
import ModalOverlay from '../ui/ModalOverlay';

const WRITE_ROLES = new Set(['admin', 'administrador', 'propietario', 'operador', 'veterinario', 'vaquero', 'encargado']);

export default function PasturesPanel() {
  const { pastures, ranches, cattle, refresh } = useSharedCattle();
  const { session } = useAuth();
  const [ranchFilter, setRanchFilter] = useState('');
  const [draft, setDraft] = useState<(PastureInput & { id?: string }) | null>(null);
  const [archive, setArchive] = useState<LocalPasture | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const writableRanches = ranches.filter((ranch) =>
    session?.ranchos.some((m) => m.idRancho === ranch.id && WRITE_ROLES.has(m.rol?.toLowerCase() ?? ''))
  );
  const writableIds = new Set(writableRanches.map((ranch) => ranch.id));
  const visiblePastures = ranchFilter ? pastures.filter((p) => p.ranchId === ranchFilter) : pastures;
  const occupancy = new Map<string, number>();
  for (const animal of cattle) {
    if (animal.idPotrero && animal.estado === 'Activo' && !animal.deletedAt) {
      occupancy.set(animal.idPotrero, (occupancy.get(animal.idPotrero) ?? 0) + 1);
    }
  }

  function openDraft(pasture?: LocalPasture) {
    setError(null);
    setNotice(null);
    setDraft({
      id: pasture?.id,
      ranchId: pasture?.ranchId ?? (writableIds.has(ranchFilter) ? ranchFilter : writableRanches[0]?.id) ?? '',
      nombre: pasture?.nombre ?? '',
      ubicacion: pasture?.ubicacion ?? '',
      estado: pasture?.estado ?? 'Activo'
    });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || busy || !writableIds.has(draft.ranchId)) return;
    setBusy(true);
    setError(null);
    try {
      await PastureService.save(draft, draft.id);
      setDraft(null);
      await refresh();
      setNotice('Potrero guardado en el dispositivo. Consulta su estado de sincronización en la lista.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar el potrero.');
    } finally {
      setBusy(false);
    }
  }

  async function deactivate() {
    if (!archive?.ranchId || busy || !writableIds.has(archive.ranchId)) return;
    setBusy(true);
    setError(null);
    try {
      await PastureService.remove(archive.id);
      setArchive(null);
      await refresh();
      setNotice('La baja quedó guardada en el dispositivo y entró en la cola de sincronización.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo desactivar el potrero.');
    } finally {
      setBusy(false);
    }
  }

  const fieldClass = 'block min-h-11 w-full rounded-md border border-border-light bg-surface-app px-3';
  const panelClass = 'max-h-full w-full max-w-md space-y-4 overflow-y-auto rounded-xl bg-surface-white p-5 text-brand-slate';

  return (
    <section className="space-y-3 rounded-xl border border-border-light bg-surface-white p-4" aria-labelledby="pastures-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="pastures-title" className="font-bold text-brand-forest">Potreros</h2>
          <p className="text-[13px] text-brand-slate">
            Ubicaciones que puedes asignar desde el expediente del bovino.
          </p>
        </div>
        {writableRanches.length > 0 && (
          <button type="button" onClick={() => openDraft()} className="min-h-11 rounded-md bg-brand-primary px-4 font-semibold text-white">
            Crear potrero
          </button>
        )}
      </div>
      {ranches.length > 1 && (
        <label className="block max-w-xs space-y-1 text-[13px]">
          <span>Rancho de los potreros</span>
          <select value={ranchFilter} onChange={(event) => setRanchFilter(event.target.value)} className={fieldClass}>
            <option value="">Todos</option>
            {ranches.map((ranch) => <option key={ranch.id} value={ranch.id}>{ranch.nombre}</option>)}
          </select>
        </label>
      )}
      {notice && <p role="status" className="text-[13px] text-brand-slate">{notice}</p>}
      {visiblePastures.length === 0 ? (
        <p className="py-2 text-[13px] text-brand-slate">Sin potreros registrados.</p>
      ) : (
        <ul className="divide-y divide-border-light">
          {visiblePastures.map((pasture) => (
            <li key={pasture.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]">
              <div className="min-w-0">
                <p className="font-semibold text-brand-forest break-words">{pasture.nombre}</p>
                <p className="text-brand-slate break-words">
                  {ranches.find((ranch) => ranch.id === pasture.ranchId)?.nombre}
                  {pasture.ubicacion && ` · ${pasture.ubicacion}`}
                  { ` · ${pasture.estado} · ${occupancy.get(pasture.id) ?? 0} bovinos activos` }
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <RecordSyncBadge syncStatus={pasture.syncStatus} />
                {pasture.ranchId && writableIds.has(pasture.ranchId) && (
                  <>
                    <button type="button" onClick={() => openDraft(pasture)} className="min-h-11 px-2 font-semibold text-brand-primary" aria-label={`Editar potrero ${pasture.nombre}`}>
                      Editar
                    </button>
                    <button type="button" onClick={() => { setError(null); setArchive(pasture); }} className="min-h-11 px-2 font-semibold text-status-error" aria-label={`Dar de baja potrero ${pasture.nombre}`}>
                      Baja
                    </button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {draft && (
        <ModalOverlay labelledBy="pasture-form-title" onDismiss={() => { if (!busy) setDraft(null); }}>
          <div className={panelClass}>
            <h2 id="pasture-form-title" className="font-bold text-brand-forest">{draft.id ? 'Editar potrero' : 'Nuevo potrero'}</h2>
            <form onSubmit={save} className="space-y-3">
              <label className="block text-[13px]">
                Rancho
                <select value={draft.ranchId} disabled={Boolean(draft.id)} required onChange={(event) => setDraft({ ...draft, ranchId: event.target.value })} className={fieldClass}>
                  {writableRanches.map((ranch) => <option key={ranch.id} value={ranch.id}>{ranch.nombre}</option>)}
                </select>
              </label>
              <label className="block text-[13px]">
                Nombre del potrero
                <input required maxLength={120} value={draft.nombre} onChange={(event) => setDraft({ ...draft, nombre: event.target.value })} className={fieldClass} />
              </label>
              <label className="block text-[13px]">
                Referencia de ubicación
                <input maxLength={250} value={draft.ubicacion} onChange={(event) => setDraft({ ...draft, ubicacion: event.target.value })} className={fieldClass} />
              </label>
              <label className="block text-[13px]">
                Estado
                <select value={draft.estado} onChange={(event) => setDraft({ ...draft, estado: event.target.value === 'Inactivo' ? 'Inactivo' : 'Activo' })} className={fieldClass}>
                  <option value="Activo">Activo</option>
                  <option value="Inactivo">Inactivo</option>
                </select>
              </label>
              {error && <p role="alert" className="text-[13px] text-status-error">{error}</p>}
              <div className="flex flex-wrap justify-end gap-2">
                <button type="button" disabled={busy} onClick={() => setDraft(null)} className="min-h-11 px-3">Cancelar</button>
                <button type="submit" disabled={busy} className="min-h-11 rounded-md bg-brand-primary px-3 font-semibold text-white">Guardar potrero</button>
              </div>
            </form>
          </div>
        </ModalOverlay>
      )}
      {archive && (
        <ModalOverlay labelledBy="pasture-archive-title" onDismiss={() => { if (!busy) setArchive(null); }}>
          <div className={panelClass}>
            <h2 id="pasture-archive-title" className="font-bold text-brand-forest">Dar de baja {archive.nombre}</h2>
            <p className="text-[13px]">El potrero quedará fuera del catálogo de asignación y se conservará en el historial.</p>
            {error && <p role="alert" className="text-[13px] text-status-error">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" disabled={busy} onClick={() => setArchive(null)} className="min-h-11 px-3">Cancelar</button>
              <button type="button" disabled={busy} onClick={() => void deactivate()} className="min-h-11 rounded-md bg-status-error px-3 text-white">Confirmar baja</button>
            </div>
          </div>
        </ModalOverlay>
      )}
    </section>
  );
}
