import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { db } from '../lib/database/db';
import { CattleRepository } from '../lib/database/repositories/cattle.repository';
import { FeedingRepository } from '../lib/database/repositories/feeding.repository';
import { MediaRepository } from '../lib/database/repositories/media.repository';
import { CattleService } from '../services/cattle.service';
import { ConnectivityService } from '../services/connectivity.service';
import { loadEnrichedBoviScaleJobs } from '../hooks/useBoviScaleJobs';
import { useUnreadAlerts, resetUnreadAlertsCache } from '../hooks/useUnreadAlerts';
import * as apiModule from '../lib/api';
import ResponsiveDataView, { type ResponsiveColumn } from '../components/shared/ResponsiveDataView';
import AnimalSelectField, { type AnimalSelectOption } from '../components/shared/AnimalSelectField';
import { DeviceCapabilitiesService } from '../services/device/device-capabilities.service';
import type { Cattle } from '../types/cattle';
import type {
  LocalCattle,
  LocalFeedingRecord,
  LocalMedia,
  LocalWeighingAnalysisJob
} from '../lib/database/schema';

const RANCH_ID = '11111111-1111-4111-8111-111111111111';

function makeUuid(prefix: string, idx: number): string {
  return `${prefix}-1111-4111-8111-${String(idx).padStart(12, '0')}`;
}

function makeCattle(idx: number): Cattle {
  const id = makeUuid('22222222', idx);
  return {
    id,
    idAnimal: id,
    remoteId: id,
    idRancho: RANCH_ID,
    idLote: null,
    arete: `MX-PERF-${String(idx).padStart(4, '0')}`,
    raza: idx % 2 === 0 ? 'Brahman' : 'Angus',
    sexo: idx % 2 === 0 ? 'Hembra' : 'Macho',
    fechaNacimiento: '2023-03-15',
    fechaIngreso: '2024-01-10',
    procedencia: 'PROPIO',
    procedenciaDetalle: null,
    estado: 'Activo',
    fechaSalida: null,
    observaciones: null,
    versionRegistro: 1,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
    deletedAt: null,
    syncStatus: 'synced'
  };
}

function UnreadConsumerProbe({ testId }: { testId: string }) {
  const { unreadCount } = useUnreadAlerts();
  return <span data-testid={testId}>{unreadCount}</span>;
}

describe('Rendimiento móvil y regresiones de IndexedDB, DOM, memoria y red', () => {
  it('verifica optimizaciones medidas (AFTER) sin degradar funcionalidad offline', async () => {
    const metrics: Record<string, unknown> = {};

    if (!db.isOpen()) await db.open();
    await Promise.all([
      db.cattle.clear(),
      db.ranches.clear(),
      db.lots.clear(),
      db.media.clear(),
      db.feedingRecords.clear(),
      db.weighingAnalysisJobs.clear(),
      db.weighings.clear(),
      db.outbox.clear(),
      db.alerts.clear()
    ]);

    const now = new Date().toISOString();

    // 1. Sembrar 500 animales y medir CattleService.getAll() sin bucle N+1 resolveByIdentifier
    const seedCattle: LocalCattle[] = Array.from({ length: 500 }, (_, i) => {
      const id = makeUuid('22222222', i);
      return {
        id,
        remoteId: id,
        ranchId: RANCH_ID,
        arete: `MX-PERF-${String(i).padStart(4, '0')}`,
        areteSiniiga: `MX-PERF-${String(i).padStart(4, '0')}`,
        raza: i % 2 === 0 ? 'Brahman' : 'Angus',
        sexo: i % 2 === 0 ? 'Hembra' : 'Macho',
        gender: i % 2 === 0 ? 'Hembra' : 'Macho',
        fechaIngreso: '2024-01-10',
        procedencia: 'PROPIO',
        estado: 'Activo',
        createdAt: now,
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: 1,
        deletedAt: null
      };
    });
    await db.cattle.bulkPut(seedCattle);

    const remoteAnimals = seedCattle.map((c) => ({
      idAnimal: c.id,
      idRancho: RANCH_ID,
      idLote: null,
      arete: c.arete,
      raza: c.raza,
      sexo: c.sexo,
      fechaNacimiento: '2023-03-15',
      fechaIngreso: '2024-01-10',
      procedencia: 'PROPIO',
      procedenciaDetalle: null,
      estado: 'Activo',
      fechaSalida: null,
      observaciones: null,
      creadoEn: now,
      versionRegistro: 2,
      eliminadoEn: null
    }));

    const listAnimalsSpy = vi.spyOn(apiModule.cattleApi, 'list').mockResolvedValue(remoteAnimals as never);
    const listRanchesSpy = vi.spyOn(apiModule.ranchesApi, 'list').mockResolvedValue([]);
    const listLotsSpy = vi.spyOn(apiModule.lotsApi, 'list').mockResolvedValue([]);
    const resolveSpy = vi.spyOn(CattleRepository, 'resolveByIdentifier');

    const t0Cattle = performance.now();
    const syncResult = await CattleService.getAll({ preferRemote: true });
    const t1Cattle = performance.now();

    expect(syncResult.data).toHaveLength(500);
    expect(resolveSpy).not.toHaveBeenCalled();

    metrics.cattleServerSync500Ms = Number((t1Cattle - t0Cattle).toFixed(2));
    metrics.cattleResolveByIdentifierCalls = resolveSpy.mock.calls.length;

    listAnimalsSpy.mockRestore();
    listRanchesSpy.mockRestore();
    listLotsSpy.mockRestore();
    resolveSpy.mockRestore();

    // 2. Sembrar 100 FotoPerfil (30 KB) + 100 BoviScaleVision (200 KB) y cargar solo la página visible (25)
    const smallBlob = new Blob([new Uint8Array(30 * 1024)], { type: 'image/jpeg' });
    const heavyBlob = new Blob([new Uint8Array(200 * 1024)], { type: 'image/jpeg' });
    const mediaRows: LocalMedia[] = [];
    for (let i = 0; i < 100; i++) {
      const cid = makeUuid('22222222', i);
      mediaRows.push({
        id: makeUuid('33333333', i),
        cattleId: cid,
        ranchId: RANCH_ID,
        entidadRelacionada: 'cattle',
        idEntidadRelacionada: cid,
        tipo: 'FotoPerfil',
        nombreArchivo: `perfil_${i}.jpg`,
        mimeType: 'image/jpeg',
        tamanoBytes: smallBlob.size,
        blobData: smallBlob,
        estadoArchivo: 'subido',
        intentosSubida: 0,
        fechaCaptura: now,
        createdAt: now,
        updatedAt: now,
        syncStatus: 'synced',
        deletedAt: null
      });
      mediaRows.push({
        id: makeUuid('44444444', i),
        cattleId: cid,
        ranchId: RANCH_ID,
        entidadRelacionada: 'cattle',
        idEntidadRelacionada: cid,
        tipo: 'BoviScaleVision',
        nombreArchivo: `boviscale_${i}.jpg`,
        mimeType: 'image/jpeg',
        tamanoBytes: heavyBlob.size,
        blobData: heavyBlob,
        estadoArchivo: 'subido',
        intentosSubida: 0,
        fechaCaptura: now,
        createdAt: now,
        updatedAt: now,
        syncStatus: 'synced',
        deletedAt: null
      });
    }
    await db.media.bulkPut(mediaRows);

    const visible25Ids = seedCattle.slice(0, 25).map((c) => c.id);
    const t0Media = performance.now();
    const profileMap = await MediaRepository.getProfilePhotosByCattleIds(visible25Ids);
    const t1Media = performance.now();
    const totalTrackedBytesLoaded = Array.from(profileMap.values()).reduce(
      (acc, m) => acc + (m.tamanoBytes || m.blobData?.size || 0),
      0
    );

    expect(profileMap.size).toBe(25);
    expect(Array.from(profileMap.values()).every((m) => m.tipo === 'FotoPerfil')).toBe(true);

    metrics.mediaListQueryMs = Number((t1Media - t0Media).toFixed(2));
    metrics.mediaRowsLoaded = profileMap.size;
    metrics.mediaTrackedKiB = Number((totalTrackedBytesLoaded / 1024).toFixed(1));

    // 3. Sembrar 1000 registros de alimentación y usar consulta acotada `getRecent(4)` del Dashboard
    const feedingRows: LocalFeedingRecord[] = Array.from({ length: 1000 }, (_, i) => ({
      id: makeUuid('55555555', i),
      ranchId: RANCH_ID,
      tipoAlimento: 'Forraje',
      cantidadKg: 10 + (i % 25),
      fecha: new Date(Date.UTC(2025, 0, 1) + i * 3600_000).toISOString(),
      createdAt: now,
      updatedAt: now,
      syncStatus: 'synced',
      deletedAt: null
    }));
    await db.feedingRecords.bulkPut(feedingRows);

    const t0Feed = performance.now();
    const recent4 = await FeedingRepository.getRecent(4);
    const t1Feed = performance.now();

    expect(recent4).toHaveLength(4);
    expect(recent4[0].fecha >= recent4[1].fecha).toBe(true);

    metrics.dashboardFeedingQueryMs = Number((t1Feed - t0Feed).toFixed(2));
    metrics.dashboardFeedingRowsRead = recent4.length;
    metrics.dashboardFeedingShown = recent4.length;

    // 4. BoviScale jobs enrichment (100 jobs) usando `bulkGet` en lugar de 4*N `get()`
    const jobs: LocalWeighingAnalysisJob[] = Array.from({ length: 100 }, (_, i) => ({
      idTrabajo: makeUuid('66666666', i),
      idMedia: makeUuid('44444444', i),
      idBovino: makeUuid('22222222', i),
      ranchId: RANCH_ID,
      estado: 'pendiente_de_revision',
      pesoEstimadoKg: 420,
      intentos: 1,
      fechaCreacion: now,
      actualizadoEn: now
    }));
    await db.weighingAnalysisJobs.bulkPut(jobs);

    const mediaGetSpy = vi.spyOn(db.media, 'get');
    const cattleGetSpy = vi.spyOn(db.cattle, 'get');
    const mediaBulkSpy = vi.spyOn(db.media, 'bulkGet');
    const cattleBulkSpy = vi.spyOn(db.cattle, 'bulkGet');

    const t0Jobs = performance.now();
    const enrichedJobs = await loadEnrichedBoviScaleJobs();
    const t1Jobs = performance.now();

    expect(enrichedJobs).toHaveLength(100);
    expect(mediaGetSpy).not.toHaveBeenCalled();
    expect(cattleGetSpy).not.toHaveBeenCalled();
    expect(mediaBulkSpy).toHaveBeenCalledTimes(1);
    expect(cattleBulkSpy).toHaveBeenCalledTimes(1);

    metrics.boviscaleEnrich100Ms = Number((t1Jobs - t0Jobs).toFixed(2));
    metrics.boviscaleDbGetCalls = mediaGetSpy.mock.calls.length + cattleGetSpy.mock.calls.length;
    metrics.boviscaleDbBulkGetCalls =
      mediaBulkSpy.mock.calls.length + cattleBulkSpy.mock.calls.length;

    mediaGetSpy.mockRestore();
    cattleGetSpy.mockRestore();
    mediaBulkSpy.mockRestore();
    cattleBulkSpy.mockRestore();

    // 5. ResponsiveDataView con 500 registros (móvil y escritorio paginados a 25)
    const cattle500 = Array.from({ length: 500 }, (_, i) => makeCattle(i));
    const columns: ResponsiveColumn<Cattle>[] = [
      { key: 'arete', header: 'Arete', hideOnCard: true, renderCell: (a) => a.arete },
      { key: 'raza', header: 'Raza', renderCell: (a) => a.raza },
      { key: 'sexo', header: 'Sexo', renderCell: (a) => a.sexo },
      { key: 'estado', header: 'Estado', renderCell: (a) => a.estado }
    ];

    const capSpyMobile = vi.spyOn(DeviceCapabilitiesService, 'getSnapshot').mockReturnValue({
      ...DeviceCapabilitiesService.getSnapshot(),
      formFactor: 'mobile',
      hasTouch: true
    });

    const t0Mob = performance.now();
    const mobView = render(
      <MemoryRouter>
        <ResponsiveDataView
          items={cattle500}
          getKey={(a) => a.id}
          columns={columns}
          renderCardHeader={(a) => a.arete}
        />
      </MemoryRouter>
    );
    const t1Mob = performance.now();

    const mobArticles = mobView.container.querySelectorAll('article').length;
    expect(mobArticles).toBe(25);
    expect(mobView.getByTestId('responsive-data-pagination')).toBeInTheDocument();

    // Verificar navegación real a página 2
    fireEvent.click(mobView.getByRole('button', { name: /Página siguiente/i }));
    expect(mobView.getByText('MX-PERF-0025')).toBeInTheDocument();

    metrics.mobileList500RenderMs = Number((t1Mob - t0Mob).toFixed(2));
    metrics.mobileList500Articles = mobArticles;
    metrics.mobileList500TotalDomNodes = mobView.container.querySelectorAll('*').length;
    mobView.unmount();
    capSpyMobile.mockRestore();

    const capSpyDesktop = vi.spyOn(DeviceCapabilitiesService, 'getSnapshot').mockReturnValue({
      ...DeviceCapabilitiesService.getSnapshot(),
      formFactor: 'desktop',
      hasTouch: false
    });
    const t0Desk = performance.now();
    const deskView = render(
      <MemoryRouter>
        <ResponsiveDataView
          items={cattle500}
          getKey={(a) => a.id}
          columns={columns}
          renderCardHeader={(a) => a.arete}
        />
      </MemoryRouter>
    );
    const t1Desk = performance.now();

    const deskRows = deskView.container.querySelectorAll('tbody tr').length;
    expect(deskRows).toBe(25);

    metrics.desktopTable500RenderMs = Number((t1Desk - t0Desk).toFixed(2));
    metrics.desktopTable500Rows = deskRows;
    metrics.desktopTable500TotalDomNodes = deskView.container.querySelectorAll('*').length;
    deskView.unmount();
    capSpyDesktop.mockRestore();

    // 6. AnimalSelectField con 500 animales (ventana progresiva de 50 opciones)
    const selectOptions: AnimalSelectOption[] = cattle500.map((a) => ({
      id: a.id,
      arete: a.arete,
      raza: a.raza
    }));
    const selectView = render(
      <AnimalSelectField
        id="perf-select"
        label="Animal"
        value=""
        options={selectOptions}
        onChange={() => undefined}
      />
    );
    const t0Sel = performance.now();
    fireEvent.click(selectView.getByRole('combobox'));
    await waitFor(() => {
      selectView.getByRole('listbox');
    });
    const t1Sel = performance.now();

    const optionCount = selectView.container.querySelectorAll('[role="option"]').length;
    expect(optionCount).toBe(51); // placeholder + 50 primeros animales
    expect(selectView.getByRole('button', { name: /Mostrar más \(450 restantes\)/i })).toBeInTheDocument();

    metrics.animalSelect500OpenMs = Number((t1Sel - t0Sel).toFixed(2));
    metrics.animalSelect500OptionDomNodes = optionCount;
    selectView.unmount();

    // 7. Coalescing de sondas HTTP concurrentes en ConnectivityService (5 llamadas -> 1 petición)
    const probeSpy = vi
      .spyOn(apiModule, 'apiProbeEndpoint')
      .mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve(new Response('Healthy', { status: 200 })), 20)
          )
      );
    await Promise.all([
      ConnectivityService.checkBackendAvailability(),
      ConnectivityService.checkBackendAvailability(),
      ConnectivityService.checkBackendAvailability(),
      ConnectivityService.checkBackendAvailability(),
      ConnectivityService.checkBackendAvailability()
    ]);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    metrics.concurrentConnectivityHttpCallsFor5 = probeSpy.mock.calls.length;
    probeSpy.mockRestore();

    // 8. Tienda compartida de useUnreadAlerts (Topbar + Sidebar comparten 1 consulta IndexedDB)
    resetUnreadAlertsCache();
    const alertsTableSpy = vi.spyOn(db.alerts, 'filter');
    const unreadView = render(
      <>
        <UnreadConsumerProbe testId="topbar-probe" />
        <UnreadConsumerProbe testId="sidebar-probe" />
      </>
    );
    await waitFor(() => {
      expect(alertsTableSpy).toHaveBeenCalled();
    });
    // Con coalescing en vuelo, 2 consumidores montados juntos disparan solo 1 lectura a `db.alerts`
    expect(alertsTableSpy.mock.calls.length).toBe(1);
    metrics.unreadAlertsScansForTwoConsumers = alertsTableSpy.mock.calls.length;
    unreadView.unmount();
    alertsTableSpy.mockRestore();

    console.log('AFTER_METRICS_JSON=' + JSON.stringify(metrics, null, 2));
  }, 30000);
});
