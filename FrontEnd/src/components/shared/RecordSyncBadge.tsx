import {
  AlertCircle,
  AlertOctagon,
  CloudCheck,
  CloudUpload,
  Info,
  RefreshCw
} from 'lucide-react';
import type { OutboxOperationState, SyncStatus } from '../../lib/database/schema';
import { resolveRecordSyncPresentation } from '../../services/sync/sync-status-presenter';

export interface RecordSyncBadgeProps {
  syncStatus: SyncStatus | undefined;
  outboxState?: OutboxOperationState | null;
  labelPrefix?: string;
  className?: string;
}

/**
 * Insignia unificada de estado de sincronización por registro.
 * Garantiza consistencia visual y semántica en todas las pantallas internas y nunca
 * marca un registro como sincronizado si tiene una operación Outbox sin confirmar.
 */
export default function RecordSyncBadge({
  syncStatus,
  outboxState,
  labelPrefix,
  className = ''
}: RecordSyncBadgeProps) {
  const info = resolveRecordSyncPresentation(syncStatus, outboxState);

  const renderIcon = () => {
    switch (info.status) {
      case 'synced':
        return <CloudCheck size={12} className="shrink-0" aria-hidden="true" />;
      case 'processing':
        return <RefreshCw size={12} className="shrink-0 animate-spin" aria-hidden="true" />;
      case 'reconciling':
        return <Info size={12} className="shrink-0" aria-hidden="true" />;
      case 'conflict':
        return <AlertOctagon size={12} className="shrink-0" aria-hidden="true" />;
      case 'error':
        return <AlertCircle size={12} className="shrink-0" aria-hidden="true" />;
      case 'pending':
      default:
        return <CloudUpload size={12} className="shrink-0" aria-hidden="true" />;
    }
  };

  return (
    <span
      title={info.title}
      data-record-sync-status={info.status}
      className={`inline-flex items-center gap-1 text-[11px] font-sans font-semibold px-2 py-0.5 rounded-full border ${info.badgeClass} ${className}`.trim()}
    >
      {renderIcon()}
      <span>{labelPrefix ? `${labelPrefix} ${info.label}` : info.label}</span>
    </span>
  );
}
