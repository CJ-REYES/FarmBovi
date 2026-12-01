import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  historicalCustodyDb, sealHistoricalDatabase, verifyStoredHistoricalArchive, type CustodyArchive
} from '../../lib/database/historical-custody';
import { base64ToBytes } from '../../lib/security/local-crypto';
import { GanaBiviLogo } from '../brand/GanaBiviLogo';

const configuredKey = import.meta.env.VITE_HISTORICAL_CUSTODY_PUBLIC_KEY?.trim();
function download(archive: CustodyArchive) {
  const url = URL.createObjectURL(archive.file);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `ganabivi-historial-${archive.archiveId}.gac`;
  anchor.click();
  // Mantener la URL activa mientras el navegador acepta la descarga.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export default function HistoricalCustodyPage() {
  const [saved, setSaved] = useState<CustodyArchive[]>([]);
  const [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    if (configuredKey) {
      void historicalCustodyDb.archives.orderBy('createdAt').reverse().toArray()
        .then((archives) => { if (active) setSaved(archives); })
        .catch(() => { if (active) setError('No se pudo consultar el almacén local de custodia.'); });
    }
    return () => { active = false; };
  }, []);

  async function seal() {
    if (!configuredKey || busy || !authorized) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const key = Uint8Array.from(base64ToBytes(configuredKey)).buffer;
      const archive = await sealHistoricalDatabase(key);
      if (archive) {
        setSaved((previous) => [archive, ...previous.filter(({ id }) => id !== archive.id)]);
        setStatus('Copia cifrada guardada. Desárgala para verificar su recuperación con el custodio.');
      } else {
        setStatus('No hay un historial compartido con registros en este perfil.');
      }
    } catch (failure) {
      if (failure instanceof DOMException && failure.name === 'QuotaExceededError') {
        setError('El almacenamiento no tiene espacio para la copia cifrada. El historial de origen se conserva.');
      } else {
        setError('No se pudo sellar la copia con la configuración actual. El historial de origen se conserva.');
      }
    } finally {
      setBusy(false);
      setAuthorized(false);
    }
  }

  async function downloadSaved(archive: CustodyArchive) {
    try {
      if (await verifyStoredHistoricalArchive(archive)) {
        download(archive);
        return;
      }
    } catch { /* Se muestra el mismo mensaje para una copia ilegible. */ }
    setError('La copia local está dañada. Si el historial de origen está disponible, vuelve a sellarlo.');
  }

  return (
    <main className="app-page-viewport app-public-viewport overflow-auto bg-surface-app text-brand-slate">
      <div className="mx-auto max-w-2xl space-y-6 px-5 py-9">
        <GanaBiviLogo />
        <h1 className="font-condensed text-3xl font-bold text-brand-forest">Custodia del historial local</h1>
        <p>El custodio designado recupera la copia fuera de la aplicación. El historial de origen permanece en este perfil.</p>
        {!configuredKey ? (
          <p role="status">La custodia estará disponible cuando el propietario configure la llave pública del custodio.</p>
        ) : (
          <>
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 accent-brand-primary"
                checked={authorized}
                disabled={busy}
                onChange={(event) => setAuthorized(event.target.checked)}
              />
              Tengo autorización del propietario para crear una copia cifrada de este historial.
            </label>
            <button
              type="button"
              disabled={!authorized || busy}
              onClick={() => void seal()}
              className="min-h-11 rounded-xl bg-brand-primary px-4 font-semibold text-white disabled:opacity-50"
            >
              {busy ? 'Sellando copia…' : 'Sellar copia cifrada'}
            </button>
            {status && <p role="status">{status}</p>}
            {error && <p role="alert" className="text-status-danger">{error}</p>}
            {saved.length > 0 && (
              <section aria-label="Copias selladas" className="space-y-3">
                <h2 className="font-condensed text-xl font-semibold text-brand-forest">Copias selladas</h2>
                <ul className="space-y-3">
                  {saved.map((archive) => (
                    <li key={archive.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-border-light bg-surface-white p-3">
                      <time dateTime={archive.createdAt}>{new Date(archive.createdAt).toLocaleString()}</time>
                      <button
                        type="button"
                        onClick={() => void downloadSaved(archive)}
                        className="min-h-11 px-2 font-semibold text-brand-primary underline"
                      >
                        Descargar archivo cifrado
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
        <Link to="/login" className="inline-block py-2 font-semibold text-brand-primary underline">Volver al inicio de sesión</Link>
      </div>
    </main>
  );
}
