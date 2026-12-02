import { useState, useEffect, useCallback } from 'react';
import { SyncHttpClient } from '../../services/sync/sync-http.client';
import { OutboxRepository } from '../../lib/database/repositories/outbox.repository';
import { SyncMetadataRepository } from '../../lib/database/repositories/sync-metadata.repository';
import { db } from '../../lib/database/db';
import { useSyncStatus } from '../../hooks/useSyncStatus';
import { usePwaUpdate } from '../../hooks/usePwaUpdate';
import {
  explainSyncError,
  formatLastConfirmedSync
} from '../../services/sync/sync-status-presenter';
import {
  OfflineInventoryService,
  type OfflineInventorySnapshot
} from '../../services/offline-inventory.service';
import type {
  LocalOutboxQueue,
  LocalSyncCheckpoint,
  LocalSyncMetadata,
  OutboxOperationState
} from '../../lib/database/schema';
import {
  RefreshCw,
  CloudCheck,
  Clock,
  AlertTriangle,
  AlertOctagon,
  CheckCircle2,
  RotateCcw,
  Info,
  Database,
  WifiOff,
  FileImage,
  HardDrive,
  ShieldCheck,
  Trash2
} from 'lucide-react';
import SyncConflictsPanel from './SyncConflictsPanel';

const STATE_LABELS: Record<OutboxOperationState, string> = {
  pending: 'Pendiente',
  processing: 'En proceso',
  confirmed: 'Confirmado',
  retryable: 'Reintentable',
  failed: 'Error / Detenido',
  conflict: 'Conflicto versión',
  unknown_result: 'Verificando servidor'
};

const STATE_BADGE_CLASSES: Record<OutboxOperationState, string> = {
  pending: 'bg-status-warning/10 text-amber-900',
  processing: 'bg-brand-primary/10 text-brand-primary',
  confirmed: 'bg-status-success/10 text-green-800',
  retryable: 'bg-amber-500/15 text-amber-800',
  failed: 'bg-status-error/10 text-red-800',
  conflict: 'bg-purple-500/10 text-purple-700',
  unknown_result: 'bg-status-info/15 text-sky-900'
};

export default function SyncStatusPanel() {
  const {
    state,
    stateLabel,
    connectivityState,
    connectivityLabel,
    syncState,
    syncStateLabel,
    statusDetail,
    isOnline,
    isSyncing,
    counts,
    statusRevision,
    lastCompletedSyncAt,
    lastCycleResult,
    triggerManualSync,
    retryFailedOperations,
    reconcileExhaustedOperations,
    refreshStatus
  } = useSyncStatus();

  const { updateAvailable, offlineReady, applyUpdate } = usePwaUpdate();

  const [pendingOps, setPendingOps] = useState<LocalOutboxQueue[]>([]);
  const [checkpoints, setCheckpoints] = useState<LocalSyncCheckpoint[]>([]);
  const [entityErrors, setEntityErrors] = useState<LocalSyncMetadata[]>([]);
  const [inventory, setInventory] = useState<OfflineInventorySnapshot | null>(null);
  const [retryingOpId, setRetryingOpId] = useState<string | null>(null);
  const [discardingOpId, setDiscardingOpId] = useState<string | null>(null);
  const [isRetryingAll, setIsRetryingAll] = useState<boolean>(false);
  const [isDiscardingAll, setIsDiscardingAll] = useState<boolean>(false);

  const availability = SyncHttpClient.getEndpointAvailability();

  const reloadPending = useCallback(async () => {
    try {
      const [allOps, allCheckpoints, inv, errors] = await Promise.all([
        db.outbox.orderBy('fechaCreacion').toArray(),
        db.syncCheckpoints.toArray(),
        OfflineInventoryService.getSnapshot(),
        SyncMetadataRepository.getEntitiesWithErrors()
      ]);

      setPendingOps(allOps.filter((op) => op.estado !== 'confirmed'));
      setCheckpoints(allCheckpoints);
      setInventory(inv);
      setEntityErrors(errors);
      await refreshStatus();
    } catch (err) {
      console.error('Error cargando estado de sincronización:', err);
    }
  }, [refreshStatus]);

  useEffect(() => {
    let active = true;

    const syncView = async () => {
      try {
        const [allOps, allCheckpoints, inv, errors] = await Promise.all([
          db.outbox.orderBy('fechaCreacion').toArray(),
          db.syncCheckpoints.toArray(),
          OfflineInventoryService.getSnapshot(),
          SyncMetadataRepository.getEntitiesWithErrors()
        ]);

        if (!active) return;
        setPendingOps(allOps.filter((op) => op.estado !== 'confirmed'));
        setCheckpoints(allCheckpoints);
        setInventory(inv);
        setEntityErrors(errors);
      } catch (err) {
        console.error('Error cargando estado de sincronización:', err);
      }
    };

    void syncView();
    const interval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void syncView();
    }, 10000);

    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [statusRevision]);

  const handleManualSync = async () => {
    await triggerManualSync();
    await reloadPending();
  };

  const handleRetryAllFailed = async () => {
    setIsRetryingAll(true);
    try {
      await retryFailedOperations();
      await reloadPending();
    } finally {
      setIsRetryingAll(false);
    }
  };

  const handleDiscardAllFailed = async () => {
    setIsDiscardingAll(true);
    try {
      await OutboxRepository.discardAllFailedOperations();
      await reloadPending();
    } finally {
      setIsDiscardingAll(false);
    }
  };

  const handleManualRetryOp = async (idOperacion: string) => {
    setRetryingOpId(idOperacion);
    try {
      await OutboxRepository.resetForManualRetry(idOperacion);
      await triggerManualSync();
      await reloadPending();
    } finally {
      setRetryingOpId(null);
    }
  };

  const handleDiscardOp = async (idOperacion: string) => {
    setDiscardingOpId(idOperacion);
    try {
      await OutboxRepository.discardOperation(idOperacion);
      await reloadPending();
    } finally {
      setDiscardingOpId(null);
    }
  };

  const renderOperationIcon = (estado: OutboxOperationState) => {
    switch (estado) {
      case 'failed':
        return <AlertTriangle size={16} className="text-status-error shrink-0" />;
      case 'conflict':
        return <AlertOctagon size={16} className="text-purple-600 shrink-0" />;
      case 'processing':
        return <RefreshCw size={16} className="text-brand-primary animate-spin shrink-0" />;
      case 'confirmed':
        return <CheckCircle2 size={16} className="text-status-success shrink-0" />;
      case 'unknown_result':
        return <Info size={16} className="text-status-info shrink-0" />;
      case 'retryable':
      case 'pending':
      default:
        return <Clock size={16} className="text-status-warning shrink-0" />;
    }
  };

  const formattedLastSync = formatLastConfirmedSync(lastCompletedSyncAt);

  const pullAppliedTotal = lastCycleResult
    ? lastCycleResult.pull.reduce((acc, item) => acc + item.appliedCount, 0)
    : 0;
  const pullDeletedTotal = lastCycleResult
    ? lastCycleResult.pull.reduce((acc, item) => acc + item.deletedCount, 0)
    : 0;

  return (
    <div
      data-testid="sync-status-panel"
      data-connectivity-state={connectivityState}
      data-sync-state={syncState}
      className="@container/sync min-w-0 rounded-xl border border-border-light bg-surface-white p-3 shadow-sm space-y-4 sm:p-5"
    >
      {/* Encabezado con estado global real */}
      <div className="flex flex-col justify-between gap-3 border-b border-border-light pb-3 @2xl/sync:flex-row @2xl/sync:items-start">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="font-bold text-[15px] text-brand-slate flex items-center gap-2">
              {isOnline ? (
                <CloudCheck size={18} className="text-brand-primary" />
              ) : (
                <WifiOff size={18} className="text-brand-slate/70" />
              )}
              Centro de Sincronización
            </h3>
            <span
              className={`text-[11px] font-bold uppercase px-2.5 py-0.5 rounded-full ${
                connectivityState === 'online'
                  ? 'bg-status-success/15 text-green-800'
                  : 'bg-brand-slate/15 text-brand-slate'
              }`}
              title="Estado de conectividad de red"
            >
              Red: {connectivityLabel}
            </span>
            <span
              className={`text-[11px] font-bold uppercase px-2.5 py-0.5 rounded-full ${
                state === 'synced'
                  ? 'bg-status-success/15 text-green-800'
                  : state === 'conflict'
                    ? 'bg-purple-500/15 text-purple-700'
                    : state === 'error'
                      ? 'bg-status-error/15 text-status-error'
                      : state === 'syncing'
                        ? 'bg-brand-primary/15 text-brand-primary'
                        : state === 'offline'
                          ? 'bg-brand-slate/15 text-brand-slate'
                          : 'bg-status-warning/15 text-amber-800'
              }`}
              title={`Estado de sincronización: ${syncStateLabel}`}
            >
              {syncStateLabel || stateLabel}
            </span>
          </div>
          <p className="text-[12px] text-brand-slate/75">{statusDetail}</p>
          <p className="text-[11px] text-brand-slate/55">
            Última sincronización completa (Push + Pull): {formattedLastSync}
          </p>
          {lastCycleResult && (
            <p className="text-[11px] text-brand-slate/65">
              Último ciclo · Push: {lastCycleResult.push.confirmedCount} confirmada(s)
              {lastCycleResult.push.alreadyProcessedCount > 0
                ? ` (${lastCycleResult.push.alreadyProcessedCount} duplicada(s))`
                : ''}{' '}
              · Pull: {pullAppliedTotal} actualizada(s), {pullDeletedTotal} eliminada(s)
            </p>
          )}
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2 @2xl/sync:max-w-1/2">
          {(counts.exhaustedOperationsCount ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => void reconcileExhaustedOperations().then(reloadPending)}
              disabled={isSyncing || isRetryingAll || isDiscardingAll || !isOnline}
              className="inline-flex min-h-11 max-w-full items-center justify-center gap-1.5 bg-surface-white border border-status-info/40 text-status-info hover:bg-status-info/10 px-3 py-2 rounded-lg text-[12px] font-semibold transition-colors disabled:opacity-50 cursor-pointer"
              title="Verificar estado en el servidor y reintentar operaciones con reintentos agotados"
            >
              <RotateCcw size={14} />
              Reconciliar agotadas ({counts.exhaustedOperationsCount})
            </button>
          )}
          {counts.failedOperationsCount > 0 && (
            <>
              <button
                type="button"
                onClick={() => void handleRetryAllFailed()}
                disabled={isSyncing || isRetryingAll || isDiscardingAll || !isOnline}
                className="inline-flex min-h-11 max-w-full items-center justify-center gap-1.5 bg-surface-white border border-status-error/40 text-status-error hover:bg-status-error/10 px-3 py-2 rounded-lg text-[12px] font-semibold transition-colors disabled:opacity-50 cursor-pointer"
              >
                <RotateCcw size={14} className={isRetryingAll ? 'animate-spin' : ''} />
                Reintentar fallidas ({counts.failedOperationsCount})
              </button>
              <button
                type="button"
                onClick={() => void handleDiscardAllFailed()}
                disabled={isSyncing || isDiscardingAll || isRetryingAll}
                className="inline-flex min-h-11 max-w-full items-center justify-center gap-1.5 bg-status-error/10 border border-status-error/30 text-status-error hover:bg-status-error/20 px-3 py-2 rounded-lg text-[12px] font-semibold transition-colors disabled:opacity-50 cursor-pointer"
                title="Descartar todas las operaciones fallidas y sus operaciones huérfanas dependientes"
              >
                <Trash2 size={14} />
                Descartar fallidas ({counts.failedOperationsCount})
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void handleManualSync()}
            disabled={isSyncing || !isOnline}
            className="inline-flex min-h-11 max-w-full items-center justify-center gap-1.5 bg-brand-primary hover:bg-brand-dark text-white px-3.5 py-2 rounded-lg text-[12px] font-semibold transition-colors disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw size={14} className={isSyncing ? 'animate-spin' : ''} />
            {isSyncing ? 'Sincronizando...' : 'Sincronizar Ahora'}
          </button>
        </div>
      </div>

      {/* Indicador explícito de sincronización activa */}
      {isSyncing && (
        <div
          role="status"
          aria-live="polite"
          className="p-3 rounded-lg bg-brand-primary/10 border border-brand-primary/30 text-brand-forest text-[12px] font-semibold flex items-center gap-2"
        >
          <RefreshCw size={15} className="animate-spin text-brand-primary shrink-0" />
          <span>
            Sincronización activa en curso: enviando operaciones Push y descargando cambios Pull…
          </span>
        </div>
      )}

      {/* Métricas completas de sincronización (fuente única: useSyncStatus) */}
      <div className="grid grid-cols-2 gap-2 @sm/sync:grid-cols-3 @xl/sync:grid-cols-5">
        <div className="p-3 rounded-lg bg-surface-secondary/50 border border-border-light">
          <p className="text-[11px] text-brand-slate/65 font-medium">Operaciones pendientes</p>
          <p className="text-[18px] font-bold text-brand-slate mt-0.5" data-testid="panel-pending-ops">
            {counts.pendingOperationsCount}
          </p>
          {counts.pendingOperationsCount > 0 && (
            <p className="text-[10px] text-brand-slate/60 mt-0.5 leading-tight">
              {[
                counts.queuedPendingOperationsCount > 0
                  ? `${counts.queuedPendingOperationsCount} en cola`
                  : null,
                counts.processingOperationsCount > 0
                  ? `${counts.processingOperationsCount} en proceso`
                  : null,
                counts.retryableOperationsCount > 0
                  ? `${counts.retryableOperationsCount} reintentable(s)`
                  : null,
                counts.unknownResultOperationsCount > 0
                  ? `${counts.unknownResultOperationsCount} verificando`
                  : null
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </div>

        <div className="p-3 rounded-lg bg-surface-secondary/50 border border-border-light">
          <p className="text-[11px] text-brand-slate/65 font-medium flex items-center gap-1">
            <CheckCircle2 size={12} className="text-status-success" /> Operaciones exitosas
          </p>
          <p className="text-[18px] font-bold text-green-800 mt-0.5" data-testid="panel-confirmed-ops">
            {counts.confirmedOperationsCount}
          </p>
        </div>

        <div className="p-3 rounded-lg bg-surface-secondary/50 border border-border-light">
          <p className="text-[11px] text-brand-slate/65 font-medium">Operaciones fallidas</p>
          <p className="text-[18px] font-bold text-status-error mt-0.5" data-testid="panel-failed-ops">
            {counts.failedOperationsCount + counts.failedFilesCount}
          </p>
        </div>

        <div className="p-3 rounded-lg bg-surface-secondary/50 border border-border-light">
          <p className="text-[11px] text-brand-slate/65 font-medium">Conflictos activos</p>
          <p className="text-[18px] font-bold text-purple-700 mt-0.5" data-testid="panel-conflicts-count">
            {counts.pendingConflictsCount}
          </p>
        </div>

        <div className="p-3 rounded-lg bg-surface-secondary/50 border border-border-light">
          <p className="text-[11px] text-brand-slate/65 font-medium flex items-center gap-1">
            <FileImage size={12} /> Archivos pendientes
          </p>
          <p className="text-[18px] font-bold text-brand-slate mt-0.5" data-testid="panel-pending-files">
            {counts.pendingFilesCount}
          </p>
        </div>
      </div>

      {/* Indicador de datos disponibles localmente en IndexedDB y estado PWA */}
      {inventory && (
        <div className="p-3.5 rounded-lg bg-surface-app/45 border border-border-light space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-[12px] font-bold text-brand-forest uppercase tracking-wider flex items-center gap-1.5">
              <HardDrive size={14} className="text-brand-primary" />
              Datos Disponibles Localmente ({inventory.totalLocalRecords})
            </h4>
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${
                  inventory.isStoragePersisted
                    ? 'bg-status-success/15 text-green-800'
                    : 'bg-brand-slate/10 text-brand-slate/75'
                }`}
              >
                <ShieldCheck size={11} />
                {inventory.isStoragePersisted ? 'Almacenamiento protegido' : 'Almacenamiento disponible'}
              </span>
              {offlineReady && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-brand-primary/10 text-brand-primary">
                  Aplicación disponible sin conexión
                </span>
              )}
              {updateAvailable && (
                <button
                  type="button"
                  onClick={() => applyUpdate(false)}
                  className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-brand-primary text-white hover:bg-brand-dark"
                >
                  Aplicar actualización PWA
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-1.5 @md/sync:grid-cols-4 text-[11px] text-brand-slate/80">
            <span className="px-2 py-1 rounded bg-surface-white border border-border-light">
              Bovinos: <strong>{inventory.counts.cattle}</strong>
            </span>
            <span className="px-2 py-1 rounded bg-surface-white border border-border-light">
              Lotes: <strong>{inventory.counts.lots}</strong>
            </span>
            <span className="px-2 py-1 rounded bg-surface-white border border-border-light">
              Potreros: <strong>{inventory.counts.pastures}</strong>
            </span>
            <span className="px-2 py-1 rounded bg-surface-white border border-border-light">
              Pesajes: <strong>{inventory.counts.weighings}</strong>
            </span>
            <span className="px-2 py-1 rounded bg-surface-white border border-border-light">
              Movimientos: <strong>{inventory.counts.movements}</strong>
            </span>
            <span className="px-2 py-1 rounded bg-surface-white border border-border-light">
              Alimentación: <strong>{inventory.counts.feedingRecords}</strong>
            </span>
            <span className="px-2 py-1 rounded bg-surface-white border border-border-light">
              Salud / Trat.:{' '}
              <strong>
                {inventory.counts.healthRecords + inventory.counts.treatments}
              </strong>
            </span>
            <span className="px-2 py-1 rounded bg-surface-white border border-border-light">
              Reproducción: <strong>{inventory.counts.reproductionRecords}</strong>
            </span>
            <span className="px-2 py-1 rounded bg-surface-white border border-border-light">
              Alertas: <strong>{inventory.counts.alerts}</strong>
            </span>
          </div>

          {inventory.storageWarning && (
            <p className="text-[11px] font-semibold text-status-danger">
              Advertencia: el almacenamiento local supera el {inventory.storageUsagePercentage}% de
              la cuota del navegador.
            </p>
          )}
        </div>
      )}

      {(!availability.pushDisponible || !availability.pullDisponible) && (
        <div className="flex items-start gap-2 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[12px] text-brand-slate">
          <Info size={16} className="text-amber-600 shrink-0 mt-0.5" />
          <span>
            Endpoints incrementales pendientes en el backend (
            {!availability.pushDisponible && !availability.pullDisponible
              ? 'Push y Pull'
              : !availability.pushDisponible
                ? 'Push'
                : 'Pull'}
            ). Los cambios locales y archivos multimedia se conservan en este dispositivo sin marcarse como sincronizados hasta recibir confirmación real.
          </span>
        </div>
      )}

      {checkpoints.length > 0 && (
        <div className="space-y-1.5">
          <h4 className="text-[12px] font-bold text-brand-slate/70 uppercase tracking-wider flex items-center gap-1.5">
            <Database size={13} /> Checkpoints de Descarga ({checkpoints.length})
          </h4>
          <div className="grid grid-cols-1 gap-2 @lg/sync:grid-cols-2">
            {checkpoints.map((cp) => {
              const ranchCount = cp.cursorsByRanch ? Object.keys(cp.cursorsByRanch).length : 0;
              return (
                <div
                  key={cp.entidad}
                  className="px-3 py-2 rounded-lg bg-surface-secondary/40 border border-border-light text-[11px] flex flex-wrap items-center justify-between gap-2"
                >
                  <span className="font-semibold text-brand-slate uppercase">
                    {cp.entidad}
                    {ranchCount > 1 ? ` (${ranchCount} ranchos)` : ''}
                  </span>
                  <span className="font-mono text-brand-slate/65 truncate max-w-[160px]">
                    {cp.cursorOpaco ? `cursor:${cp.cursorOpaco.slice(0, 14)}…` : 'cursor: inicial'}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {entityErrors.length > 0 && (
        <div className="space-y-1.5">
          <h4 className="text-[12px] font-bold text-status-error uppercase tracking-wider flex items-center gap-1.5">
            <AlertTriangle size={13} /> Errores Registrados por Entidad ({entityErrors.length})
          </h4>
          <div className="space-y-1.5">
            {entityErrors.map((meta) => (
              <div
                key={meta.entityName}
                className="px-3 py-2 rounded-lg bg-status-error/5 border border-status-error/25 text-[11px] flex flex-col justify-between gap-1 @md/sync:flex-row @md/sync:items-center"
              >
                <div className="min-w-0">
                  <span className="font-bold text-status-error uppercase">
                    {meta.entityName}
                    {meta.lastErrorPhase ? ` · ${meta.lastErrorPhase}` : ''}
                    {meta.lastErrorCode !== null && meta.lastErrorCode !== undefined
                      ? ` (HTTP ${meta.lastErrorCode})`
                      : ''}
                  </span>
                  <p className="text-brand-slate/80 break-words">{meta.lastError}</p>
                </div>
                <div className="text-[10px] text-brand-slate/60 shrink-0">
                  {meta.consecutiveFailures ? `${meta.consecutiveFailures} fallo(s)` : ''}
                  {meta.lastErrorAt
                    ? ` · ${new Date(meta.lastErrorAt).toLocaleTimeString()}`
                    : ''}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="space-y-2">
        <h4 className="text-[12px] font-bold text-brand-slate/70 uppercase tracking-wider">
          Operaciones en Cola ({pendingOps.length})
        </h4>
        {pendingOps.length === 0 ? (
          <div className="p-4 bg-surface-secondary/40 rounded-lg text-center text-[13px] text-brand-slate/60">
            Sin operaciones pendientes en la cola local.
          </div>
        ) : (
          <ul role="list" aria-label="Operaciones en cola" className="space-y-2 @xl/sync:max-h-64 @xl/sync:overflow-y-auto @xl/sync:pr-1">
            {pendingOps.map((op) => {
              const canRetry = !op.retiroDeRancho &&
                (op.estado === 'failed' || op.estado === 'retryable' || op.estado === 'unknown_result');
              const canDiscard = op.estado === 'failed';
              const showExplanation =
                op.estado === 'failed' ||
                op.estado === 'conflict' ||
                op.estado === 'unknown_result' ||
                op.estado === 'retryable';
              const errorInfo = showExplanation ? explainSyncError(op) : null;
              return (
                <li
                  key={op.idOperacion}
                  className="grid min-w-0 gap-2 rounded-lg border border-border-light bg-surface-secondary/60 p-2.5 text-[13px] @2xl/sync:grid-cols-[minmax(0,1fr)_auto] @2xl/sync:items-start"
                >
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    <div className="mt-0.5">{renderOperationIcon(op.estado)}</div>
                    <div className="min-w-0 flex-1 space-y-1 wrap-anywhere">
                      <p className="font-semibold text-brand-slate uppercase text-[11px]">
                        {op.tipoOperacion} : {op.entidad}
                      </p>
                      {errorInfo && (
                        <div className="text-[11px] space-y-0.5">
                          <p className="font-semibold text-brand-slate">{errorInfo.title}</p>
                          <p className="text-brand-slate/80">{errorInfo.explanation}</p>
                          <p className="text-brand-slate/65 italic">{errorInfo.guidance}</p>
                        </div>
                      )}
                      {op.erroresValidacion && Object.keys(op.erroresValidacion).length > 0 && (
                        <ul className="mt-1 space-y-0.5 text-[10px] text-status-error list-disc list-inside">
                          {Object.entries(op.erroresValidacion).map(([campo, msgs]) => (
                            <li key={campo}>
                              <strong>{campo}:</strong> {msgs.join(', ')}
                            </li>
                          ))}
                        </ul>
                      )}
                      {op.proximoIntento &&
                        (op.estado === 'retryable' || op.estado === 'unknown_result') && (
                          <p className="text-[10px] text-brand-slate/55">
                            Próxima comprobación:{' '}
                            {new Date(op.proximoIntento).toLocaleTimeString()}
                          </p>
                        )}
                      <details className="text-[10px] text-brand-slate/60">
                        <summary className="cursor-pointer font-semibold hover:text-brand-slate">
                          Ver detalle técnico (Op: {op.idOperacion.slice(0, 8)}…)
                        </summary>
                        <div className="mt-1 p-2 rounded bg-surface-white border border-border-light font-mono space-y-0.5 break-all">
                          <p>idOperacion: {op.idOperacion}</p>
                          <p>idEntidad: {op.idEntidad}</p>
                          <p>Creada: {new Date(op.fechaCreacion).toLocaleString()}</p>
                          <p>
                            Intentos: {op.intentos}
                            {op.ultimoCodigoHttp ? ` · HTTP ${op.ultimoCodigoHttp}` : ''}
                            {op.categoriaError ? ` · ${op.categoriaError}` : ''}
                          </p>
                          {op.ultimoError && <p>Detalle servidor: {op.ultimoError}</p>}
                        </div>
                      </details>
                    </div>
                  </div>

                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {canRetry && (
                      <button
                        type="button"
                        onClick={() => void handleManualRetryOp(op.idOperacion)}
                        disabled={
                          retryingOpId === op.idOperacion ||
                          discardingOpId === op.idOperacion ||
                          !isOnline
                        }
                        className="inline-flex min-h-11 items-center gap-1 px-2 py-1 rounded border border-border-light bg-surface-white hover:bg-surface-secondary text-[11px] font-semibold text-brand-slate disabled:opacity-50 cursor-pointer"
                        title={
                          op.estado === 'unknown_result'
                            ? 'Consultar estado en el servidor con el mismo idOperacion'
                            : 'Reintentar operación con el mismo idOperacion'
                        }
                      >
                        <RotateCcw
                          size={12}
                          className={retryingOpId === op.idOperacion ? 'animate-spin' : ''}
                        />
                        {op.estado === 'unknown_result' ? 'Verificar' : 'Reintentar'}
                      </button>
                    )}
                    {canDiscard && (
                      <button
                        type="button"
                        onClick={() => void handleDiscardOp(op.idOperacion)}
                        disabled={
                          discardingOpId === op.idOperacion || retryingOpId === op.idOperacion
                        }
                        className="inline-flex min-h-11 items-center gap-1 px-2 py-1 rounded border border-status-error/30 bg-status-error/5 hover:bg-status-error/15 text-[11px] font-semibold text-status-error disabled:opacity-50 cursor-pointer"
                        title="Descartar operación fallida de la cola local"
                      >
                        <Trash2 size={12} />
                        Descartar
                      </button>
                    )}
                    <span
                      className={`max-w-full wrap-anywhere rounded px-2 py-0.5 text-[10px] font-bold uppercase ${STATE_BADGE_CLASSES[op.estado]}`}
                    >
                      {STATE_LABELS[op.estado]}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <SyncConflictsPanel onConflictResolved={reloadPending} />
    </div>
  );
}
