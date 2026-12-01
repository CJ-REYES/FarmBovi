import {
  WifiOff,
  RefreshCw,
  CloudCheck,
  Clock,
  AlertOctagon,
  AlertTriangle,
  Wifi
} from 'lucide-react';
import { useSyncStatus } from '../../hooks/useSyncStatus';
import type { DetailedSyncState } from '../../services/sync/sync-scheduler';
import { formatSyncTooltip } from '../../services/sync/sync-status-presenter';

const SYNC_BADGE_STYLES: Record<DetailedSyncState, string> = {
  idle: 'bg-surface-secondary text-brand-slate border-border-light',
  syncing: 'bg-brand-primary/10 text-brand-primary border-brand-primary/30',
  pending: 'bg-status-warning/15 text-amber-800 border-amber-500/30',
  retrying: 'bg-amber-500/15 text-amber-800 border-amber-500/30',
  reconciling: 'bg-status-info/15 text-status-info border-status-info/30',
  auth_required: 'bg-status-error/10 text-status-error border-status-error/30',
  intervention_required: 'bg-status-error/10 text-status-error border-status-error/30',
  conflict: 'bg-purple-500/10 text-purple-700 border-purple-500/30',
  error: 'bg-status-error/10 text-status-error border-status-error/30',
  synced: 'bg-status-success/10 text-status-success border-status-success/30'
};

export interface SyncStatusBadgeProps {
  onOpenPanel?: () => void;
}

export default function SyncStatusBadge({ onOpenPanel }: SyncStatusBadgeProps) {
  const sync = useSyncStatus();
  const {
    connectivityState,
    connectivityLabel,
    syncState,
    syncStateLabel,
    counts,
    totalPendingWork,
    isSyncing,
    isOnline
  } = sync;

  const failedTotal = counts.failedOperationsCount + counts.failedFilesCount;

  const renderSyncIcon = () => {
    switch (syncState) {
      case 'syncing':
        return <RefreshCw size={14} className="animate-spin shrink-0" aria-hidden="true" />;
      case 'conflict':
        return <AlertOctagon size={14} className="shrink-0" aria-hidden="true" />;
      case 'error':
      case 'auth_required':
      case 'intervention_required':
        return <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />;
      case 'synced':
        return <CloudCheck size={14} className="shrink-0" aria-hidden="true" />;
      default:
        return <Clock size={14} className="shrink-0" aria-hidden="true" />;
    }
  };

  return (
    <button
      type="button"
      onClick={onOpenPanel}
      disabled={!onOpenPanel}
      data-testid="sync-status-badge"
      data-connectivity-state={connectivityState}
      data-sync-state={syncState}
      aria-label={`Conectividad: ${connectivityLabel}. Sincronización: ${syncStateLabel}`}
      className={`inline-flex items-center flex-wrap gap-2 px-3 py-1.5 rounded-full border text-[12px] font-semibold transition-all hover:opacity-90 cursor-pointer disabled:cursor-default ${SYNC_BADGE_STYLES[syncState]}`}
      title={formatSyncTooltip(sync)}
    >
      {/* Indicador explícito de conectividad separado del estado de sincronización */}
      <span
        className={`inline-flex items-center gap-1 pr-2 border-r border-current/20 text-[11px] ${
          isOnline ? 'opacity-85' : 'text-amber-900 font-bold'
        }`}
      >
        {isOnline ? (
          <Wifi size={12} className="shrink-0" aria-hidden="true" />
        ) : (
          <WifiOff size={12} className="shrink-0" aria-hidden="true" />
        )}
        <span>{connectivityLabel}</span>
      </span>

      {/* Estado propio de sincronización */}
      <span className="inline-flex items-center gap-1.5">
        {renderSyncIcon()}
        <span>{isSyncing ? 'Sincronizando…' : syncStateLabel}</span>
      </span>

      {/* Contadores reales desde la fuente única de verdad */}
      {totalPendingWork > 0 && (
        <span className="inline-flex items-center gap-1.5 pl-1.5 border-l border-current/20 text-[11px] font-bold">
          {counts.pendingOperationsCount > 0 && (
            <span title="Operaciones pendientes o recuperables">
              {counts.pendingOperationsCount} op.
            </span>
          )}
          {counts.pendingFilesCount > 0 && (
            <span title="Archivos multimedia pendientes">
              {counts.pendingFilesCount} arch.
            </span>
          )}
        </span>
      )}

      {failedTotal > 0 && (
        <span
          className="px-1.5 py-0.5 rounded-full bg-status-error text-white text-[10px] font-bold leading-none"
          title="Operaciones o archivos fallidos"
        >
          {failedTotal} err.
        </span>
      )}

      {counts.pendingConflictsCount > 0 && (
        <span
          className="px-1.5 py-0.5 rounded-full bg-purple-600 text-white text-[10px] font-bold leading-none"
          title="Conflictos de versión pendientes"
        >
          {counts.pendingConflictsCount} conf.
        </span>
      )}
    </button>
  );
}
