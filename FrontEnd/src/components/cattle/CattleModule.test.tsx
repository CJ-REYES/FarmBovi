import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { db } from '../../lib/database/db';
import type { LocalHealthRecord } from '../../lib/database/schema';
import type { Cattle } from '../../types/cattle';
import { RanchRepository } from '../../lib/database/repositories/ranch.repository';
import { LotRepository } from '../../lib/database/repositories/lot.repository';
import { MediaRepository } from '../../lib/database/repositories/media.repository';
import { HealthRepository } from '../../lib/database/repositories/health.repository';
import { CattleService } from '../../services/cattle.service';
import { PastureService } from '../../services/pasture.service';
import { CattleProvider } from '../../context/CattleContext';
import CattleListPage from './CattleListPage';
import CattleForm from './CattleForm';
import CattleDetailPage from './CattleDetailPage';

const RANCH_ID = '11111111-1111-4111-8111-111111111111';
const LOT_ID = '22222222-2222-4222-8222-222222222222';

function renderCattleApp(initialEntry = '/cattle') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <CattleProvider>
        <Routes>
          <Route path="/cattle" element={<CattleListPage />} />
          <Route path="/cattle/new" element={<CattleForm />} />
          <Route path="/cattle/:id/edit" element={<CattleForm />} />
          <Route path="/cattle/:id" element={<CattleDetailPage />} />
        </Routes>
      </CattleProvider>
    </MemoryRouter>
  );
}

describe('Módulo de Animales — Flujo UI completo (crear, consultar, recargar, editar y desactivar)', () => {
  beforeEach(async () => {
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false
    });
    window.sessionStorage.clear();
    await Promise.all([
      db.ranches.clear(),
      db.lots.clear(),
      db.pastures.clear(),
      db.cattle.clear(),
      db.alerts.clear(),
      db.outbox.clear(),
      db.syncConflicts.clear()
    ]);

    const now = new Date().toISOString();
    await RanchRepository.upsertFromServer([
      {
        id: RANCH_ID,
        remoteId: RANCH_ID,
        ranchId: RANCH_ID,
        nombre: 'Rancho San José',
        ubicacionGeneral: 'Campeche',
        estado: 'Activo',
        createdAt: now,
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: 1,
        deletedAt: null
      }
    ]);
    await LotRepository.upsertFromServer([
      {
        id: LOT_ID,
        remoteId: LOT_ID,
        ranchId: RANCH_ID,
        nombre: 'Potrero La Ceiba',
        capacidad: 40,
        ubicacion: 'Este',
        estado: 'Activo',
        createdAt: now,
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: 1,
        deletedAt: null
      }
    ]);
  });

  it('muestra en la cronología solo los recordatorios del mismo expediente y rancho', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    const date = '2026-11-10T09:30:00Z';
    await db.cattle.put({ id, ranchId: RANCH_ID, arete: 'ALERTA-01', areteSiniiga: 'ALERTA-01',
      raza: 'Angus', sexo: 'Hembra', gender: 'Hembra', estado: 'Activo', fechaIngreso: date, procedencia: 'PROPIO',
      createdAt: date, updatedAt: date, syncStatus: 'synced' });
    const reminder = { cattleId: id, ranchId: RANCH_ID, fecha: date, createdAt: date, updatedAt: date,
      tipo: 'Sanidad', prioridad: 'Alta', leida: false, estado: 'Pendiente', syncStatus: 'synced' as const };
    await db.alerts.bulkPut([
      { ...reminder, id: 'alert-local', mensaje: 'Revisar la vacuna del expediente' },
      { ...reminder, id: 'alert-foreign', ranchId: 'rancho-ajeno', mensaje: 'Recordatorio de otro rancho' },
      { ...reminder, id: 'alert-deleted', deletedAt: date, mensaje: 'Recordatorio retirado' }
    ]);

    renderCattleApp(`/cattle/${id}`);
    expect(await screen.findByText(/Revisar la vacuna del expediente · Pendiente/)).toBeInTheDocument();
    expect(screen.queryByText(/Recordatorio de otro rancho|Recordatorio retirado/)).not.toBeInTheDocument();
  });

  it('muestra la ficha de IndexedDB con el servidor y el historial pendientes, aunque las fotos fallen', async () => {
    const id = '44444444-4444-4444-8444-444444444444';
    const date = '2026-11-10T09:30:00Z';
    await db.cattle.put({
      id, ranchId: RANCH_ID, arete: 'FICHA-LOCAL', areteSiniiga: 'FICHA-LOCAL',
      raza: 'Angus', sexo: 'Hembra', gender: 'Hembra', estado: 'Activo', fechaIngreso: date,
      procedencia: 'PROPIO', createdAt: date, updatedAt: date, syncStatus: 'synced'
    });
    await db.weighings.put({
      id: 'local-weight', cattleId: id, ranchId: RANCH_ID, fecha: date, peso: 410,
      origenPesaje: 'manual', createdAt: date, updatedAt: date, syncStatus: 'synced'
    });

    const originalGetById = CattleService.getById.bind(CattleService);
    let resolveRemote!: (record: Cattle | undefined) => void;
    const remote = new Promise<Cattle | undefined>((resolve) => { resolveRemote = resolve; });
    const remoteRead = vi.spyOn(CattleService, 'getById').mockImplementation((animalId, options) =>
      options?.preferRemote === false ? originalGetById(animalId, options) : remote
    );
    let resolveHistory!: (records: LocalHealthRecord[]) => void;
    const history = new Promise<LocalHealthRecord[]>((resolve) => { resolveHistory = resolve; });
    const stalledHistory = vi.spyOn(HealthRepository, 'getByCattleId').mockReturnValue(history);
    const failedPhotos = vi.spyOn(MediaRepository, 'getByCattleId').mockRejectedValue(new Error('Error de lectura'));
    try {
      renderCattleApp(`/cattle/${id}`);
      expect(await screen.findByRole('heading', { name: /FICHA-LOCAL/ })).toBeInTheDocument();
      expect(await screen.findByText('410 kg')).toBeInTheDocument();
      expect(screen.getByText('Cargando historial…')).toBeInTheDocument();
      expect(await screen.findByText('No se pudieron cargar las fotos.')).toBeInTheDocument();
      expect(remoteRead).toHaveBeenCalledWith(id, undefined);

      resolveHistory([]);
      await waitFor(() => expect(screen.queryByText('Cargando historial…')).toBeNull());
      expect(screen.getByText('Fecha registrada en el expediente')).toBeInTheDocument();
    } finally {
      resolveRemote(await originalGetById(id, { preferRemote: false }));
      resolveHistory([]);
      remoteRead.mockRestore();
      stalledHistory.mockRestore();
      failedPhotos.mockRestore();
    }
  });

  it('muestra validaciones específicas al enviar el formulario incompleto', async () => {
    const user = userEvent.setup();
    renderCattleApp('/cattle/new');

    await waitFor(() => {
      expect(screen.getByLabelText(/Arete \/ Identificación/i)).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Registrar Animal/i }));

    expect(
      await screen.findByText(/El arete \/ identificación del animal es obligatorio/i)
    ).toBeInTheDocument();
    expect(screen.getByText(/La raza del animal es obligatoria/i)).toBeInTheDocument();
    expect(await db.cattle.count()).toBe(0);
  });

  it('registra un animal offline, lo muestra en detalle, persiste tras recarga, permite editar y desactivar', async () => {
    const user = userEvent.setup();
    const pasture = await PastureService.save({
      ranchId: RANCH_ID, nombre: 'Pastura rotacional', estado: 'Activo', ubicacion: 'Vereda este'
    });

    // 1. Alta completa desde CattleForm
    const firstRender = renderCattleApp('/cattle/new');

    await waitFor(() => {
      expect(screen.getByLabelText(/^Rancho/i)).toHaveValue(RANCH_ID);
    });

    await user.selectOptions(screen.getByLabelText(/Lote \(grupo ganadero\)/i), LOT_ID);
    await user.selectOptions(screen.getByLabelText(/Potrero \(ubicación\)/i), pasture.id);
    await user.type(screen.getByLabelText(/Arete \/ Identificación/i), 'MX-9080');
    await user.selectOptions(screen.getByLabelText(/^Sexo/i), 'Macho');
    await user.selectOptions(screen.getByLabelText(/^Raza/i), 'Angus');
    await user.selectOptions(screen.getByLabelText(/Procedencia/i), 'COMPRADO');
    await user.type(screen.getByLabelText(/Proveedor o vendedor/i), 'Compra local');
    await user.type(screen.getByLabelText(/Fecha de Nacimiento/i), '2024-06-01');
    await user.type(screen.getByLabelText(/Observaciones/i), 'Sano al ingreso');

    await user.click(screen.getByRole('button', { name: /Registrar Animal/i }));

    // 2. Navega al expediente del animal con confirmación y todos los campos reales
    expect(await screen.findByRole('heading', { name: /MX-9080/i })).toBeInTheDocument();
    expect(screen.getByText(/Potrero La Ceiba/i)).toBeInTheDocument();
    expect(screen.getByText('Pastura rotacional')).toBeInTheDocument();
    const saved = await db.cattle.where('arete').equals('MX-9080').first();
    expect(saved).toMatchObject({ loteId: LOT_ID, potreroId: pasture.id });
    await expect(PastureService.remove(pasture.id)).rejects.toThrow(/Reubica a los animales activos/i);
    const operation = await db.outbox.where('idEntidad').equals(saved!.id).first();
    expect(operation?.payload).toMatchObject({ idLote: LOT_ID, idPotrero: pasture.id });
    expect(screen.getByText(/Compra local/i)).toBeInTheDocument();
    expect(screen.getByText(/Sano al ingreso/i)).toBeInTheDocument();

    // 3. El registro aparece al volver antes de recargar la aplicación.
    await user.click(screen.getByRole('button', { name: /Volver al inventario/i }));
    expect(await screen.findByText('MX-9080')).toBeInTheDocument();
    firstRender.unmount();
    renderCattleApp('/cattle');

    expect(await screen.findByText('MX-9080')).toBeInTheDocument();
    expect(screen.getByText('Angus')).toBeInTheDocument();
    expect(screen.getByText(/Pendiente/i)).toBeInTheDocument();

    // 4. Editar animal existente
    await user.click(screen.getByRole('link', { name: /Editar MX-9080/i }));
    await waitFor(() => {
      expect(screen.getByLabelText(/Arete \/ Identificación/i)).toHaveValue('MX-9080');
    });
    expect(screen.getByLabelText(/^Rancho/i)).toBeDisabled();

    await user.selectOptions(screen.getByLabelText(/^Raza/i), 'Brahman');
    await user.click(screen.getByRole('button', { name: /Guardar Cambios/i }));

    expect(await screen.findByText(/Expediente Individual/i)).toBeInTheDocument();
    expect(screen.getByText('Brahman')).toBeInTheDocument();

    // 5. Volver al listado y desactivar mediante modal accesible
    await user.click(screen.getByRole('button', { name: /Volver al inventario/i }));
    expect(await screen.findByRole('heading', { name: /Inventario de Animales/i })).toBeInTheDocument();
    expect(await screen.findByText('MX-9080')).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: /Desactivar o registrar salida de MX-9080/i })
    );
    await user.click(await screen.findByRole('button', { name: /Confirmar desactivación/i }));

    await waitFor(() => {
      expect(screen.getByText(/No hay animales registrados/i)).toBeInTheDocument();
    });

    // 6. Al activar "Mostrar animales desactivados" se conserva el registro histórico
    await user.click(screen.getByLabelText(/Mostrar animales desactivados/i));
    expect(await screen.findByText('MX-9080')).toBeInTheDocument();
  });
});
