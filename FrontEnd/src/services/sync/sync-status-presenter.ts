import type {
  LocalOutboxQueue,
  OutboxOperationState,
  SyncStatus
} from '../../lib/database/schema';
import type { SyncSchedulerSnapshot } from './sync-scheduler';

export interface SyncErrorExplanation {
  title: string;
  explanation: string;
  guidance: string;
}

export type RecordSyncVisualStatus =
  | 'synced'
  | 'processing'
  | 'reconciling'
  | 'pending'
  | 'conflict'
  | 'error';

export interface RecordSyncPresentation {
  status: RecordSyncVisualStatus;
  label: string;
  title: string;
  badgeClass: string;
}

/**
 * Formatea de manera uniforme la última sincronización completa (Push + Pull) confirmada
 * por el servidor en todas las pantallas (Topbar, Dashboard, SyncStatusBadge, SyncStatusPanel).
 */
export function formatLastConfirmedSync(lastCompletedSyncAt: string | null): string {
  if (!lastCompletedSyncAt) {
    return 'Aún sin sincronización confirmada';
  }
  const parsed = Date.parse(lastCompletedSyncAt);
  if (Number.isNaN(parsed)) {
    return 'Aún sin sincronización confirmada';
  }
  return new Date(parsed).toLocaleString();
}

/**
 * Traduce códigos HTTP y categorías técnicas de error de una operación Outbox a
 * una explicación comprensible y accionable para el usuario, reafirmando que
 * los datos locales permanecen resguardados.
 */
export function explainSyncError(
  op: Pick<
    LocalOutboxQueue,
    | 'estado'
    | 'categoriaError'
    | 'ultimoCodigoHttp'
    | 'ultimoError'
    | 'reintentosAgotados'
    | 'erroresValidacion'
    | 'retiroDeRancho'
  >
): SyncErrorExplanation {
  const code = op.ultimoCodigoHttp ?? null;
  const cat = op.categoriaError ?? null;

  if (op.retiroDeRancho) {
    return {
      title: 'Bovino trasladado · Requiere revisión',
      explanation: op.ultimoError || 'El expediente cambió de rancho y el cambio sigue guardado en este dispositivo.',
      guidance: 'Revisa la operación en la cola local.'
    };
  }

  if (op.estado === 'conflict' || cat === 'CONFLICT' || code === 409) {
    return {
      title: 'Conflicto de versión con el servidor',
      explanation:
        'Otro dispositivo modificó este mismo registro antes de que se enviara tu cambio local.',
      guidance:
        'Abre el panel de conflictos para elegir si conservar tu versión local o aceptar la del servidor.'
    };
  }

  if (op.estado === 'unknown_result') {
    return {
      title: 'Confirmación pendiente con el servidor',
      explanation:
        'La operación se envió pero se interrumpió la respuesta. El servidor podría haberla guardado ya.',
      guidance:
        'No se duplicará el registro: usa "Verificar" o espera al siguiente ciclo automático para confirmar su estado.'
    };
  }

  if (cat === 'AUTH_EXPIRED' || code === 401) {
    return {
      title: 'Sesión expirada',
      explanation:
        'Tu sesión caducó antes de completar el envío. El registro sigue guardado de forma segura en este dispositivo.',
      guidance: 'Inicia sesión nuevamente para reanudar la sincronización automática.'
    };
  }

  if (cat === 'FORBIDDEN' || code === 403) {
    return {
      title: 'Sin permisos para completar la operación',
      explanation:
        'Tu cuenta no cuenta con permisos suficientes en este rancho para aplicar este cambio en el servidor.',
      guidance:
        'Verifica el rancho activo o solicita permisos al administrador; tus cambios locales no se eliminaron.'
    };
  }

  if (cat === 'NOT_FOUND' || code === 404) {
    return {
      title: 'Registro no encontrado en el servidor',
      explanation:
        'El registro relacionado ya no existe en el servidor (pudo haberse eliminado desde otro dispositivo).',
      guidance:
        'Revisa el expediente local y decide si descartar esta operación o volver a crear el registro.'
    };
  }

  if (
    cat === 'VALIDATION_ERROR' ||
    code === 422 ||
    code === 400 ||
    (op.erroresValidacion && Object.keys(op.erroresValidacion).length > 0)
  ) {
    return {
      title: 'Datos rechazados por validación',
      explanation:
        'El servidor rechazó uno o más campos del registro por no cumplir las reglas de validación.',
      guidance:
        'Revisa el detalle de campos observados, corrige el registro en su módulo y vuelve a sincronizar.'
    };
  }

  if (cat === 'RATE_LIMITED' || code === 429) {
    return {
      title: 'Demasiadas solicitudes al servidor',
      explanation:
        'El servidor solicitó una pausa temporal antes de recibir más operaciones.',
      guidance:
        'El reintento se programó automáticamente respetando el tiempo de espera del servidor.'
    };
  }

  if (op.reintentosAgotados) {
    return {
      title: 'Reintentos automáticos agotados',
      explanation:
        'Hubo varios intentos fallidos por red o servidor temporal. Tu operación no se descartó.',
      guidance:
        'Usa "Reconciliar agotadas" o "Reintentar" cuando la conexión sea estable para verificar y enviar.'
    };
  }

  if (cat === 'TIMEOUT' || code === 408 || code === 504) {
    return {
      title: 'Tiempo de espera agotado',
      explanation:
        'El servidor tardó demasiado en responder por señal inestable o congestión temporal.',
      guidance: 'La aplicación verificará el estado en el servidor y reintentará automáticamente.'
    };
  }

  if (cat === 'NETWORK_ERROR' || code === 0) {
    return {
      title: 'Error de conexión de red',
      explanation:
        'No se pudo contactar al servidor al enviar este cambio. Tus datos permanecen en IndexedDB.',
      guidance: 'Al recuperar conexión a Internet se sincronizará automáticamente.'
    };
  }

  if (cat === 'SERVER_ERROR' || (code !== null && code >= 500)) {
    return {
      title: 'Servidor temporalmente no disponible',
      explanation:
        'El servidor devolvió un error interno temporal al procesar esta operación.',
      guidance:
        'Se reintentará automáticamente con espera progresiva; también puedes reintentar manualmente.'
    };
  }

  return {
    title: op.estado === 'failed' ? 'Operación detenida con error' : 'Sincronización pendiente',
    explanation:
      op.ultimoError?.trim() ||
      'No fue posible confirmar esta operación en el intento anterior. El cambio local sigue resguardado.',
    guidance:
      'Puedes reintentar manualmente cuando recuperes señal o revisar el detalle técnico debajo.'
  };
}

/**
 * Regla única para el estado visual de cualquier registro individual (bovino, pesaje, alerta,
 * evento reproductivo, genealogía, rancho).
 * INVARIANTE: nunca marca un registro como "Sincronizado" si todavía existe una operación
 * Outbox no confirmada o si `syncStatus !== 'synced'`.
 */
export function resolveRecordSyncPresentation(
  syncStatus: SyncStatus | undefined,
  outboxState?: OutboxOperationState | null
): RecordSyncPresentation {
  if (outboxState === 'conflict' || syncStatus === 'conflict') {
    return {
      status: 'conflict',
      label: 'Conflicto',
      title: 'Conflicto de versión pendiente de resolver en el Centro de Sincronización',
      badgeClass: 'bg-purple-500/15 text-purple-700 border-purple-500/30'
    };
  }

  if (outboxState === 'failed' || syncStatus === 'error') {
    return {
      status: 'error',
      label: 'Error sync',
      title: 'Error al sincronizar este registro; abre el Centro de Sincronización para ver el detalle',
      badgeClass: 'bg-status-error/10 text-status-error border-status-error/30'
    };
  }

  if (outboxState === 'processing') {
    return {
      status: 'processing',
      label: 'Enviando…',
      title: 'Operación enviándose actualmente al servidor',
      badgeClass: 'bg-brand-primary/10 text-brand-primary border-brand-primary/30'
    };
  }

  if (outboxState === 'unknown_result') {
    return {
      status: 'reconciling',
      label: 'Verificando',
      title: 'Verificando confirmación en el servidor antes de marcar como sincronizado',
      badgeClass: 'bg-status-info/15 text-status-info border-status-info/30'
    };
  }

  if (outboxState === 'retryable') {
    return {
      status: 'pending',
      label: 'Reintento prog.',
      title: 'Reintento automático programado; todavía sin confirmación del servidor',
      badgeClass: 'bg-amber-500/15 text-amber-800 border-amber-500/30'
    };
  }

  if (outboxState === 'pending' || syncStatus !== 'synced') {
    return {
      status: 'pending',
      label: 'Pendiente sync',
      title: 'Guardado localmente; pendiente de confirmación del servidor',
      badgeClass: 'bg-status-warning/15 text-amber-800 border-amber-500/30'
    };
  }

  return {
    status: 'synced',
    label: 'Sincronizado',
    title: 'Confirmado en el servidor',
    badgeClass: 'bg-status-success/10 text-status-success border-status-success/30'
  };
}

export function formatSyncTooltip(snap: SyncSchedulerSnapshot): string {
  const parts = [
    `Red: ${snap.connectivityLabel}`,
    `Sincronización: ${snap.syncStateLabel}`,
    `Pendientes: ${snap.totalPendingWork}`
  ];
  if (snap.totalAttentionCount > 0) {
    parts.push(`Requieren atención: ${snap.totalAttentionCount}`);
  }
  parts.push(`Última confirmada: ${formatLastConfirmedSync(snap.lastCompletedSyncAt)}`);
  return parts.join(' · ');
}
