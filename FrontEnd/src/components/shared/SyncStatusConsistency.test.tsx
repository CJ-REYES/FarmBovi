import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthTokenStore } from '../../lib/auth-storage';
import { PERSISTED_SESSION_META_KEY } from '../../lib/api';
import { DatabaseManager, db } from '../../lib/database/db';
import { OutboxRepository } from '../../lib/database/repositories/outbox.repository';
import { SyncMetadataRepository } from '../../lib/database/repositories/sync-metadata.repository';
import { CattleProvider } from '../../context/CattleContext';
import { ConnectivityService } from '../../services/connectivity.service';
import { BoviScaleAnalysisService } from '../../services/boviscale-analysis.service';
import { MediaSyncEngine } from '../../services/sync/media-sync.engine';
import { SyncHttpClient } from '../../services/sync/sync-http.client';
import { PULL_ENTITY_ORDER, SyncPullEngine } from '../../services/sync/sync-pull.engine';
import { SyncCrossTabLock } from '../../services/sync/sync-lock';
import { SyncScheduler } from '../../services/sync/sync-scheduler';
import { resolveRecordSyncPresentation } from '../../services/sync/sync-status-presenter';
import Topbar from '../layout/Topbar';
import MobileBottomNav from '../layout/MobileBottomNav';
import DashboardPage from '../dashboard/DashboardPage';
import SyncStatusBadge from './SyncStatusBadge';
import SyncStatusPanel from './SyncStatusPanel';
import NativeStatusBanners from '../native/NativeStatusBanners';
import RecordSyncBadge from './RecordSyncBadge';

const RANCH_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'aaaa1111-1111-4111-8111-111111111111';

function setOnline(value: boolean): void {
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    value
  });
}

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state
  });
}

function setupSession(): void {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(
    JSON.stringify({
      sub: USER_ID,
      exp: Math.floor(Date.now() / 1000) + 3600
    })
  );
  const token = `${header}.${payload}.sig`;
  const session = {
    token,
    authMode: 'bearer',
    expiraEn: new Date(Date.now() + 3600_000).toISOString(),
    idUsuario: USER_ID,
    nombre: 'Operador Campo',
    correo: 'operador@farmbovi.test',
    ranchos: [{ idRancho: RANCH_ID, nombre: 'Rancho Consistencia', rol: 'Propietario' }],
    fotoPerfilUrl: null,
    configuracion: {
      unidadPeso: 'kg',
      diasAvisoAlertas: 7,
      sincronizacionAutomatica: true,
      formatoFecha: 'dd/MM/yyyy',
      ranchoPredeterminadoId: RANCH_ID
    }
  };
  AuthTokenStore.setAccessToken(token);
  window.sessionStorage.setItem('farmbovi_session_user', JSON.stringify(session));
  window.localStorage.setItem(PERSISTED_SESSION_META_KEY, JSON.stringify(session));
}

function renderUnifiedSurfaces() {
  return render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <CattleProvider>
        <Topbar onMenuClick={() => undefined} onOpenSyncPanel={() => undefined} />
        <NativeStatusBanners onOpenSyncPanel={() => undefined} />
        <SyncStatusBadge onOpenPanel={() => undefined} />
        <DashboardPage />
        <SyncStatusPanel />
        <MobileBottomNav
          onOpenSyncDrawer={() => undefined}
          onOpenPermissionsModal={() => undefined}
        />
      </CattleProvider>
    </MemoryRouter>
  );
}

describe('Consistencia unificada de estados de sincronización (Topbar, Dashboard, Badge, Panel y MobileBottomNav)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    SyncScheduler.stop();
    SyncScheduler.resetRateLimitsForTests();
    SyncCrossTabLock.forceReleaseLocalLease();
    AuthTokenStore.clearAllTokens();
    window.sessionStorage.clear();
    window.localStorage.clear();
    DatabaseManager.resetToDefaultDatabase();
    await db.open();
    await Promise.all([
      db.ranches.clear(),
      db.lots.clear(),
      db.cattle.clear(),
      db.weighings.clear(),
      db.feedingRecords.clear(),
      db.alerts.clear(),
      db.treatments.clear(),
      db.outbox.clear(),
      db.syncConflicts.clear(),
      db.syncCheckpoints.clear(),
      db.syncMetadata.clear(),
      db.media.clear()
    ]);

    setOnline(true);
    setVisibility('visible');
    setupSession();

    const now = new Date().toISOString();
    await db.ranches.put({
      id: RANCH_ID,
      remoteId: RANCH_ID,
      nombre: 'Rancho Consistencia',
      ubicacionGeneral: 'Norte',
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      syncStatus: 'synced',
      serverVersion: 1
    });

    vi.spyOn(SyncHttpClient, 'getEndpointAvailability').mockReturnValue({
      animalesCrudEndpoint: '/api/animales',
      animalesCrudDisponible: true,
      pushEndpoint: '/api/sync/operaciones',
      pushDisponible: true,
      pullEndpoint: '/api/sync/cambios',
      pullDisponible: true
    });
    vi.spyOn(MediaSyncEngine, 'syncPendingMedia').mockResolvedValue({
      uploadedCount: 0,
      deletedCount: 0,
      pulledCount: 0,
      errorCount: 0
    });
    vi.spyOn(MediaSyncEngine, 'recoverInterruptedUploads').mockResolvedValue(0);
    vi.spyOn(BoviScaleAnalysisService, 'processPendingQueue').mockResolvedValue({
      processedCount: 0,
      errorCount: 0,
      quotaExceeded: false
    });
    vi.spyOn(ConnectivityService, 'checkBackendAvailability').mockImplementation(async () => ({
      isOnline: navigator.onLine,
      backendReachable: navigator.onLine,
      checkedEndpoint: '/api/animales',
      httpStatus: navigator.onLine ? 200 : null,
      checkedAt: new Date().toISOString()
    }));
  });

  afterEach(() => {
    SyncScheduler.stop();
    SyncScheduler.resetRateLimitsForTests();
    SyncCrossTabLock.forceReleaseLocalLease();
    AuthTokenStore.clearAllTokens();
    DatabaseManager.resetToDefaultDatabase();
    vi.restoreAllMocks();
  });

  it('1. Todos los indicadores muestran exactamente el mismo estado, contadores reales (incluyendo recuperables) y detalle comprensible de fallos', async () => {
    const now = new Date().toISOString();

    const opPending = OutboxRepository.createOperationRecord({
      entidad: 'lots',
      idEntidad: '33333333-3333-4333-8333-333333333301',
      tipoOperacion: 'CREATE',
      idRancho: RANCH_ID,
      payload: { nombre: 'Lote Pendiente' }
    });
    const opProcessing = {
      ...OutboxRepository.createOperationRecord({
        entidad: 'lots',
        idEntidad: '33333333-3333-4333-8333-333333333302',
        tipoOperacion: 'CREATE',
        idRancho: RANCH_ID,
        payload: { nombre: 'Lote En Proceso' }
      }),
      estado: 'processing' as const
    };
    const opRetryable = {
      ...OutboxRepository.createOperationRecord({
        entidad: 'lots',
        idEntidad: '33333333-3333-4333-8333-333333333303',
        tipoOperacion: 'CREATE',
        idRancho: RANCH_ID,
        payload: { nombre: 'Lote Reintentable' }
      }),
      estado: 'retryable' as const,
      intentos: 1,
      categoriaError: 'SERVER_ERROR' as const,
      ultimoCodigoHttp: 503
    };
    const opUnknown = {
      ...OutboxRepository.createOperationRecord({
        entidad: 'lots',
        idEntidad: '33333333-3333-4333-8333-333333333304',
        tipoOperacion: 'CREATE',
        idRancho: RANCH_ID,
        payload: { nombre: 'Lote Unknown' }
      }),
      estado: 'unknown_result' as const
    };
    const opConfirmed = {
      ...OutboxRepository.createOperationRecord({
        entidad: 'lots',
        idEntidad: '33333333-3333-4333-8333-333333333305',
        tipoOperacion: 'CREATE',
        idRancho: RANCH_ID,
        payload: { nombre: 'Lote Confirmado' }
      }),
      estado: 'confirmed' as const
    };
    const opFailed = {
      ...OutboxRepository.createOperationRecord({
        entidad: 'cattle',
        idEntidad: '44444444-4444-4444-8444-444444444401',
        tipoOperacion: 'CREATE',
        idRancho: RANCH_ID,
        payload: { arete: '' }
      }),
      estado: 'failed' as const,
      intentos: 1,
      categoriaError: 'VALIDATION_ERROR' as const,
      ultimoCodigoHttp: 422,
      requiereIntervencion: true,
      ultimoError: 'El arete es obligatorio.',
      erroresValidacion: { arete: ['Campo requerido'] }
    };
    const opConflict = {
      ...OutboxRepository.createOperationRecord({
        entidad: 'cattle',
        idEntidad: '44444444-4444-4444-8444-444444444402',
        tipoOperacion: 'UPDATE',
        versionBase: 1,
        idRancho: RANCH_ID,
        payload: { raza: 'Brahman' }
      }),
      estado: 'conflict' as const,
      categoriaError: 'CONFLICT' as const,
      ultimoCodigoHttp: 409
    };

    await db.outbox.bulkPut([
      opPending,
      opProcessing,
      opRetryable,
      opUnknown,
      opConfirmed,
      opFailed,
      opConflict
    ]);
    await db.syncConflicts.put({
      idConflicto: '55555555-5555-4555-8555-555555555501',
      idOperacion: opConflict.idOperacion,
      entidad: 'cattle',
      idEntidad: opConflict.idEntidad,
      remoteId: opConflict.idEntidad,
      operacionLocal: opConflict,
      datosLocales: { raza: 'Brahman' },
      versionBase: 1,
      estadoServidor: { raza: 'Angus' },
      versionServidor: 2,
      tipoConflicto: 'VERSION_MISMATCH',
      estadoResolucion: 'pendiente',
      fechaDeteccion: now,
      fechaResolucion: null,
      notasResolucion: null
    });

    await SyncScheduler.refreshState(true);
    renderUnifiedSurfaces();

    await waitFor(() => {
      // 4 operaciones pendientes/recuperables (pending + processing + retryable + unknown_result)
      expect(screen.getByTestId('panel-pending-ops')).toHaveTextContent('4');
    });

    // Todos los indicadores comparten los mismos atributos reales y conteo unificado (4 pend + 1 fail + 1 conf = 6)
    expect(screen.getByTestId('topbar-sync-status')).toHaveAttribute('data-sync-state', 'conflict');
    expect(screen.getByTestId('sync-status-badge')).toHaveAttribute('data-sync-state', 'conflict');
    expect(screen.getByTestId('dashboard-sync-summary')).toHaveAttribute('data-sync-state', 'conflict');
    expect(screen.getByTestId('sync-status-panel')).toHaveAttribute('data-sync-state', 'conflict');

    expect(screen.getByTestId('topbar-sync-count')).toHaveTextContent('6');
    expect(screen.getByTestId('mobile-nav-sync-count')).toHaveTextContent('6');
    expect(screen.getByTestId('dashboard-sync-pending')).toHaveTextContent('Pendientes: 4');
    expect(screen.getByTestId('dashboard-sync-attention')).toHaveTextContent('Requieren atención: 2');

    expect(screen.getByTestId('panel-confirmed-ops')).toHaveTextContent('1');
    expect(screen.getByTestId('panel-failed-ops')).toHaveTextContent('1');
    expect(screen.getByTestId('panel-conflicts-count')).toHaveTextContent('1');

    // Desglose de estados recuperables y explicación comprensible del error 422
    expect(screen.getByText(/1 en cola · 1 en proceso · 1 reintentable\(s\) · 1 verificando/i)).toBeInTheDocument();
    expect(
      await screen.findByText('Datos rechazados por validación', {}, { timeout: 5000 })
    ).toBeInTheDocument();
    expect(screen.getByText(/Campo requerido/i)).toBeInTheDocument();
  });

  it('2. Diferencia conectividad de sincronización al perder conexión y elimina errores obsoletos tras confirmación remota/reconciliación', async () => {
    const entityId = '66666666-6666-4666-8666-666666666601';
    const op = OutboxRepository.createOperationRecord({
      entidad: 'lots',
      idEntidad: entityId,
      tipoOperacion: 'CREATE',
      idRancho: RANCH_ID,
      payload: { nombre: 'Lote Reconciliable' }
    });
    const now = new Date().toISOString();
    await db.lots.put({
      id: entityId,
      ranchId: RANCH_ID,
      nombre: 'Lote Reconciliable',
      capacidad: 30,
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      syncStatus: 'error',
      serverVersion: 0
    });
    await db.outbox.put({
      ...op,
      estado: 'failed',
      intentos: 2,
      categoriaError: 'SERVER_ERROR',
      ultimoCodigoHttp: 503,
      ultimoError: 'Error 503 temporal previo'
    });
    await SyncMetadataRepository.recordError('lots', {
      phase: 'push',
      message: 'Error 503 temporal previo',
      code: 503,
      idOperacion: op.idOperacion,
      ranchId: RANCH_ID
    });

    // Fase A: pérdida de conexión con un error en cola -> conectividad='offline', sincronización='error'
    setOnline(false);
    await SyncScheduler.refreshState(false);
    renderUnifiedSurfaces();

    await waitFor(() => {
      expect(screen.getByTestId('topbar-sync-status')).toHaveAttribute('data-connectivity-state', 'offline');
      expect(screen.getByTestId('topbar-sync-status')).toHaveAttribute('data-sync-state', 'error');
      expect(screen.getByTestId('dashboard-sync-summary')).toHaveAttribute('data-connectivity-state', 'offline');
      expect(screen.getByTestId('dashboard-sync-summary')).toHaveAttribute('data-sync-state', 'error');
      expect(screen.getByTestId('sync-status-badge')).toHaveAttribute('data-connectivity-state', 'offline');
      expect(screen.getByTestId('sync-status-badge')).toHaveAttribute('data-sync-state', 'error');
    });
    expect(
      screen.getByText(/Error de sincronización \(tus datos locales siguen seguros en Outbox\)/i)
    ).toBeInTheDocument();

    // Fase B: el servidor ya tenía los datos -> la operación pasa a `unknown_result` y se reconcilia como APPLIED al volver red
    await db.outbox.update(op.idOperacion, {
      estado: 'unknown_result',
      proximoIntento: null
    });
    vi.spyOn(SyncHttpClient, 'getOperationStatus').mockResolvedValue({
      status: 'APPLIED',
      idOperacion: op.idOperacion,
      idRegistro: entityId,
      versionServidor: 1,
      eliminado: false,
      aplicadoEn: new Date().toISOString()
    });
    vi.spyOn(SyncPullEngine, 'pullAllEntities').mockResolvedValue(
      PULL_ENTITY_ORDER.map((entidad) => ({
        entidad,
        ranchId: RANCH_ID,
        status: 'completed' as const,
        pagesProcessed: 1,
        appliedCount: 0,
        deletedCount: 0,
        conflictCount: 0,
        skippedPendingCount: 0,
        previousCursor: null,
        currentCursor: new Date().toISOString()
      }))
    );

    setOnline(true);
    await SyncScheduler.triggerSync('online_recovered');

    // Todos los indicadores deben pasar juntos a `synced` y eliminar cualquier error obsoleto
    await waitFor(() => {
      expect(screen.getByTestId('topbar-sync-status')).toHaveAttribute('data-sync-state', 'synced');
      expect(screen.getByTestId('sync-status-badge')).toHaveAttribute('data-sync-state', 'synced');
      expect(screen.getByTestId('dashboard-sync-summary')).toHaveAttribute('data-sync-state', 'synced');
      expect(screen.getByTestId('sync-status-panel')).toHaveAttribute('data-sync-state', 'synced');
    });

    expect(
      screen.queryByText(/Error de sincronización \(tus datos locales siguen seguros en Outbox\)/i)
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('topbar-sync-count')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mobile-nav-sync-count')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel-failed-ops')).toHaveTextContent('0');
    expect(screen.getByTestId('panel-pending-ops')).toHaveTextContent('0');
    expect(screen.getByTestId('panel-confirmed-ops')).toHaveTextContent('1');
    await waitFor(() => {
      expect(screen.queryByText(/Errores Registrados por Entidad/i)).not.toBeInTheDocument();
    });
    expect(SyncScheduler.getSnapshot().lastErrorMessage).toBeNull();
    expect(SyncScheduler.getSnapshot().lastCompletedSyncAt).not.toBeNull();
  });

  it('3. Al regresar del segundo plano (`visibilitychange` a `visible`) se actualizan todos los indicadores con el estado real', async () => {
    const entityId = '77777777-7777-4777-8777-777777777701';
    const op = OutboxRepository.createOperationRecord({
      entidad: 'lots',
      idEntidad: entityId,
      tipoOperacion: 'CREATE',
      idRancho: RANCH_ID,
      payload: { nombre: 'Lote Background' }
    });
    await db.outbox.put({ ...op, estado: 'unknown_result' });

    vi.spyOn(SyncHttpClient, 'getOperationStatus').mockResolvedValue({
      status: 'APPLIED',
      idOperacion: op.idOperacion,
      idRegistro: entityId,
      versionServidor: 2,
      eliminado: false,
      aplicadoEn: new Date().toISOString()
    });
    vi.spyOn(SyncPullEngine, 'pullAllEntities').mockResolvedValue(
      PULL_ENTITY_ORDER.map((entidad) => ({
        entidad,
        ranchId: RANCH_ID,
        status: 'completed' as const,
        pagesProcessed: 1,
        appliedCount: 0,
        deletedCount: 0,
        conflictCount: 0,
        skippedPendingCount: 0,
        previousCursor: null,
        currentCursor: new Date().toISOString()
      }))
    );

    setVisibility('hidden');
    await SyncScheduler.refreshState(true);
    renderUnifiedSurfaces();

    expect(screen.getByTestId('sync-status-badge')).toHaveAttribute('data-sync-state', 'reconciling');

    SyncScheduler.start();
    SyncScheduler.resetRateLimitsForTests();
    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));

    await waitFor(
      () => {
        expect(screen.getByTestId('topbar-sync-status')).toHaveAttribute('data-sync-state', 'synced');
        expect(screen.getByTestId('dashboard-sync-summary')).toHaveAttribute('data-sync-state', 'synced');
        expect(screen.getByTestId('sync-status-badge')).toHaveAttribute('data-sync-state', 'synced');
        expect(screen.getByTestId('sync-status-panel')).toHaveAttribute('data-sync-state', 'synced');
      },
      { timeout: 5000 }
    );
  });

  it('4. RecordSyncBadge nunca marca como sincronizado un registro sin confirmación real', () => {
    expect(resolveRecordSyncPresentation('pending').status).toBe('pending');
    expect(resolveRecordSyncPresentation('synced', 'pending').status).toBe('pending');
    expect(resolveRecordSyncPresentation('synced', 'processing').status).toBe('processing');
    expect(resolveRecordSyncPresentation('synced', 'unknown_result').status).toBe('reconciling');
    expect(resolveRecordSyncPresentation('synced', 'retryable').status).toBe('pending');
    expect(resolveRecordSyncPresentation('synced', 'failed').status).toBe('error');
    expect(resolveRecordSyncPresentation('synced', 'conflict').status).toBe('conflict');
    expect(resolveRecordSyncPresentation('synced', 'confirmed').status).toBe('synced');
    expect(resolveRecordSyncPresentation('synced', null).status).toBe('synced');

    const { rerender } = render(<RecordSyncBadge syncStatus="synced" outboxState="unknown_result" />);
    expect(screen.getByText('Verificando')).toBeInTheDocument();

    rerender(<RecordSyncBadge syncStatus="synced" outboxState="confirmed" />);
    expect(screen.getByText('Sincronizado')).toBeInTheDocument();
  });
});
