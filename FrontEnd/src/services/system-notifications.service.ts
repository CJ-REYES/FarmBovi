import { generateUuid } from '../lib/uuid';
import { CONNECTIVITY_LABELS, type ConnectivityState } from './connectivity.service';

export type SystemAlertSeverity = 'warning' | 'info' | 'success' | 'danger';
export type SystemAlertCategory = 'offline' | 'sync' | 'update' | 'system';

export interface SystemAlertItem {
  id: string;
  codigo: string;
  titulo: string;
  descripcion: string;
  categoria: SystemAlertCategory;
  severidad: SystemAlertSeverity;
  fecha: string;
  activa: boolean;
}

export interface LiveSystemAlertsContext {
  connectivityState: ConnectivityState;
  pendingOperationsCount: number;
  pendingFilesCount: number;
  pendingConflictsCount: number;
  updateAvailable: boolean;
  swVersion: string | null;
}

type SystemAlertListener = () => void;

const STORAGE_KEY = 'farmbovi_system_alerts_v1';
const MAX_HISTORY_ITEMS = 40;
const DEDUPE_WINDOW_MS = 2000;

const CONNECTIVITY_EVENT_CODES: Record<ConnectivityState, string> = {
  online: 'online-restored',
  offline: 'internet-lost',
  backend_unreachable: 'server-unreachable'
};

const listeners = new Set<SystemAlertListener>();

function readHistoryFromStorage(): SystemAlertItem[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is SystemAlertItem =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as SystemAlertItem).id === 'string' &&
          typeof (item as SystemAlertItem).titulo === 'string' &&
          typeof (item as SystemAlertItem).descripcion === 'string' &&
          typeof (item as SystemAlertItem).fecha === 'string'
      )
      .slice(0, MAX_HISTORY_ITEMS);
  } catch {
    return [];
  }
}

function writeHistoryToStorage(items: SystemAlertItem[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS)));
  } catch {
    // Ignorar errores de cuota de localStorage
  }
}

let historyCache: SystemAlertItem[] | null = null;

function ensureCache(): SystemAlertItem[] {
  if (historyCache === null) {
    historyCache = readHistoryFromStorage();
  }
  return historyCache;
}

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      console.error('Error en suscriptor de alertas del sistema:', err);
    }
  }
}

export const SystemNotificationsService = {
  subscribe(listener: SystemAlertListener): () => void {
    listeners.add(listener);
    const updateFromStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY) return;
      historyCache = null;
      listener();
    };
    window.addEventListener('storage', updateFromStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener('storage', updateFromStorage);
    };
  },

  getHistory(): SystemAlertItem[] {
    return [...ensureCache()];
  },

  recordEvent(input: {
    codigo: string;
    titulo: string;
    descripcion: string;
    categoria: SystemAlertCategory;
    severidad: SystemAlertSeverity;
  }): SystemAlertItem {
    const current = ensureCache();
    const now = Date.now();
    const latest = current[0];

    if (
      latest &&
      latest.codigo === input.codigo &&
      latest.titulo === input.titulo &&
      now - Date.parse(latest.fecha) < DEDUPE_WINDOW_MS
    ) {
      return latest;
    }

    const item: SystemAlertItem = {
      id: generateUuid(),
      codigo: input.codigo,
      titulo: input.titulo,
      descripcion: input.descripcion,
      categoria: input.categoria,
      severidad: input.severidad,
      fecha: new Date(now).toISOString(),
      activa: false
    };

    historyCache = [item, ...current].slice(0, MAX_HISTORY_ITEMS);
    writeHistoryToStorage(historyCache);
    emit();
    return item;
  },

  recordConnectivity(state: ConnectivityState): void {
    // Consultar el historial compartido antes de escribir, también al abrir otra ventana.
    historyCache = readHistoryFromStorage();
    const latest = historyCache.find(({ codigo }) =>
      Object.values(CONNECTIVITY_EVENT_CODES).some((code) => codigo === code)
    );
    const codigo = CONNECTIVITY_EVENT_CODES[state];
    if (latest?.codigo === codigo || (!latest && state === 'online')) return;

    this.recordEvent({
      codigo,
      titulo: state === 'online' ? 'Conexión recuperada' : CONNECTIVITY_LABELS[state],
      descripcion: state === 'online'
        ? 'La API de GanaBivi vuelve a estar disponible.'
        : state === 'offline'
          ? 'El dispositivo perdió la conexión a Internet. Los cambios se guardan localmente.'
          : 'El dispositivo conserva la conexión a Internet, pero la API de GanaBivi no responde. Los cambios se guardan localmente.',
      categoria: 'offline',
      severidad: state === 'online' ? 'success' : 'warning'
    });
  },

  clearHistory(): void {
    historyCache = [];
    writeHistoryToStorage([]);
    emit();
  },

  /**
   * Resetea la caché en memoria (útil en pruebas unitarias cuando se limpia localStorage).
   */
  resetInMemoryCache(): void {
    historyCache = null;
  },

  /**
   * Construye las alertas activas del sistema a partir del estado real de red, cola y PWA.
   */
  getLiveSystemAlerts(ctx: LiveSystemAlertsContext): SystemAlertItem[] {
    const nowIso = new Date().toISOString();
    const live: SystemAlertItem[] = [];

    if (ctx.connectivityState !== 'online') {
      const pendingDetail =
        ctx.pendingOperationsCount > 0 || ctx.pendingFilesCount > 0
          ? ` Pendientes locales: ${ctx.pendingOperationsCount} operación(es) y ${ctx.pendingFilesCount} fotografía(s).`
          : '';
      live.push({
        id: 'live-offline-mode',
        codigo: 'offline-active',
        titulo: CONNECTIVITY_LABELS[ctx.connectivityState],
        descripcion: `${CONNECTIVITY_LABELS[ctx.connectivityState]}. Los registros y fotografías se guardan en este dispositivo y se sincronizarán al recuperar el acceso al servidor.${pendingDetail}`,
        categoria: 'offline',
        severidad: 'warning',
        fecha: nowIso,
        activa: true
      });
    }

    if (ctx.pendingConflictsCount > 0) {
      live.push({
        id: 'live-sync-conflicts',
        codigo: 'sync-conflict',
        titulo: `${ctx.pendingConflictsCount} conflicto(s) de sincronización`,
        descripcion:
          'Existen registros con conflicto de versión entre el dispositivo y el servidor pendientes de revisar.',
        categoria: 'sync',
        severidad: 'danger',
        fecha: nowIso,
        activa: true
      });
    }

    if (ctx.pendingOperationsCount > 0 || ctx.pendingFilesCount > 0) {
      live.push({
        id: 'live-pending-sync',
        codigo: 'pending-sync',
        titulo: 'Operaciones pendientes de sincronización',
        descripcion: `Tienes ${ctx.pendingOperationsCount} operación(es) y ${ctx.pendingFilesCount} fotografía(s) guardadas localmente listas para enviarse al servidor.`,
        categoria: 'sync',
        severidad: 'info',
        fecha: nowIso,
        activa: true
      });
    }

    if (ctx.updateAvailable) {
      live.push({
        id: 'live-pwa-update',
        codigo: 'pwa-update',
        titulo: 'Nueva versión de GanaBivi disponible',
        descripcion: `Hay una actualización lista para aplicarse sin perder tus datos locales${ctx.swVersion ? ` (${ctx.swVersion})` : ''}.`,
        categoria: 'update',
        severidad: 'info',
        fecha: nowIso,
        activa: true
      });
    }

    return live;
  }
};
