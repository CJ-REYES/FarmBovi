import { useState, type Ref } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { GanaBiviLogo } from '../brand/GanaBiviLogo';
import {
  Search,
  Plus,
  Bell,
  MapPin,
  Database,
  Wifi,
  WifiOff,
  RefreshCw,
  Menu,
  LogIn,
  AlertTriangle,
  AlertOctagon
} from 'lucide-react';
import { useSharedCattle } from '../../hooks/useCattle';
import { useSyncStatus } from '../../hooks/useSyncStatus';
import { useAuth } from '../../hooks/useAuth';
import { useUnreadAlerts } from '../../hooks/useUnreadAlerts';
import { resolveMediaUrl } from '../../lib/api';
import { getUserInitials } from '../../services/auth.service';
import { formatSyncTooltip } from '../../services/sync/sync-status-presenter';

export interface TopbarProps {
  onMenuClick: () => void;
  isMobileMenuOpen?: boolean;
  menuButtonRef?: Ref<HTMLButtonElement>;
  onOpenSyncPanel?: () => void;
}

export default function Topbar({
  onMenuClick,
  isMobileMenuOpen = false,
  menuButtonRef,
  onOpenSyncPanel
}: TopbarProps) {
  const navigate = useNavigate();
  const { cattle, ranches } = useSharedCattle();
  const sync = useSyncStatus();
  const {
    isOnline,
    isSyncing,
    connectivityState,
    connectivityLabel,
    syncState,
    syncStateLabel,
    totalBadgeCount,
    hasActionableIssue,
    triggerManualSync
  } = sync;
  const { session, isAuthenticated, activeRanch, activeRanchId, setActiveRanchId } = useAuth();
  const { hasUnread: hasUnreadAlerts, unreadCount: unreadAlertsCount } = useUnreadAlerts();
  const [failedPhotoUrl, setFailedPhotoUrl] = useState<string | null>(null);
  const [globalSearch, setGlobalSearch] = useState('');
  const resolvedAvatarUrl = resolveMediaUrl(session?.fotoPerfilUrl);
  const showAvatarImage = Boolean(resolvedAvatarUrl && failedPhotoUrl !== resolvedAvatarUrl);

  const authorizedRanches = session?.ranchos ?? [];
  const resolvedActiveRanch =
    activeRanch ??
    (session?.configuracion?.ranchoPredeterminadoId
      ? authorizedRanches.find((r) => r.idRancho === session.configuracion?.ranchoPredeterminadoId)
      : undefined) ??
    authorizedRanches[0];
  const localFallbackRanch =
    (activeRanchId ? ranches.find((r) => r.id === activeRanchId) : undefined) ??
    (session?.configuracion?.ranchoPredeterminadoId
      ? ranches.find((r) => r.id === session.configuracion?.ranchoPredeterminadoId)
      : undefined) ??
    ranches[0];
  const activeRanchName =
    resolvedActiveRanch?.nombre ||
    localFallbackRanch?.nombre ||
    'Sin rancho asignado';

  const handleSyncButtonClick = async () => {
    if (!isOnline || hasActionableIssue) {
      if (onOpenSyncPanel) {
        onOpenSyncPanel();
        return;
      }
      navigate('/settings?tab=sincronizacion');
      return;
    }
    await triggerManualSync();
  };

  return (
    <header className="app-safe-header app-topbar shrink-0 bg-surface-white border-b border-border-light px-2 sm:px-4 md:px-6 flex flex-wrap content-center items-center justify-between z-20 gap-1 sm:gap-2">
      <div className="flex min-w-0 items-center gap-1 sm:gap-3">
        {/* Hamburger y símbolo compacto de marca para móvil */}
        <button
          ref={menuButtonRef}
          type="button"
          onClick={onMenuClick}
          aria-label="Abrir menú de navegación"
          aria-expanded={isMobileMenuOpen}
          aria-controls={menuButtonRef ? 'mobile-navigation-drawer' : undefined}
          className="grid size-11 shrink-0 place-items-center rounded-md text-brand-slate hover:bg-surface-secondary lg:hidden"
        >
          <Menu size={22} aria-hidden="true" />
        </button>
        <Link to="/dashboard" className="hidden size-11 shrink-0 place-items-center min-[360px]:grid lg:hidden" aria-label="GanaBivi">
          <GanaBiviLogo variant="compact" tone="color" size={30} />
        </Link>

        {/* Contexto de Rancho */}
        {authorizedRanches.length > 1 ? (
          <div className="hidden sm:flex items-center gap-2 px-3 py-1.5 bg-surface-secondary rounded-md border border-border-light/50">
            <MapPin size={16} className="text-brand-primary shrink-0" />
            <div className="min-w-0">
              <label
                htmlFor="topbar-active-ranch-select"
                className="block text-[10px] font-bold text-brand-slate/60 uppercase leading-none"
              >
                Rancho Activo
              </label>
              <select
                id="topbar-active-ranch-select"
                aria-label="Seleccionar rancho activo"
                value={resolvedActiveRanch?.idRancho ?? ''}
                onChange={(e) => {
                  if (e.target.value) {
                    setActiveRanchId(e.target.value);
                  }
                }}
                className="bg-transparent text-[13px] font-semibold text-brand-slate leading-tight mt-0.5 max-w-[170px] truncate cursor-pointer"
              >
                {authorizedRanches.map((r) => (
                  <option key={r.idRancho} value={r.idRancho}>
                    {r.nombre}
                  </option>
                ))}
              </select>
            </div>
          </div>
        ) : (
          <Link
            to="/ranches"
            title="Administrar o registrar ranchos"
            className="hidden sm:flex items-center gap-2 px-3 py-1.5 bg-surface-secondary hover:bg-brand-primary/10 rounded-md border border-border-light/50 transition-colors"
          >
            <MapPin size={16} className="text-brand-primary shrink-0" />
            <div className="min-w-0">
              <p className="text-[10px] font-bold text-brand-slate/60 uppercase leading-none">
                Rancho Activo
              </p>
              <p className="text-[14px] font-semibold text-brand-slate leading-none mt-1 truncate max-w-[160px]">
                {activeRanchName}
              </p>
            </div>
          </Link>
        )}
      </div>

      {/* Búsqueda Universal */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = globalSearch.trim();
          navigate(trimmed ? `/cattle?q=${encodeURIComponent(trimmed)}` : '/cattle');
        }}
        className="hidden xl:flex min-w-0 flex-1 max-w-sm mx-2 relative"
      >
        <Search
          size={18}
          className="absolute left-3 top-1/2 -translate-y-1/2 text-brand-slate/40 pointer-events-none"
        />
        <input
          type="search"
          value={globalSearch}
          onChange={(e) => setGlobalSearch(e.target.value)}
          placeholder="Buscar por arete, raza..."
          aria-label="Buscar bovinos"
          className="w-full h-[38px] pl-10 pr-4 bg-surface-app border border-border-light rounded-md text-[14px] text-brand-slate placeholder:text-brand-slate/40 focus:outline-none focus:border-brand-primary"
        />
      </form>

      <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1 md:gap-2">
        {/* Indicador real de conectividad y sincronización (fuente única: useSyncStatus) */}
        <div className="flex items-center gap-2 text-[12px] font-medium">
          <button
            type="button"
            data-testid="topbar-sync-status"
            data-connectivity-state={connectivityState}
            data-sync-state={syncState}
            onClick={() =>
              onOpenSyncPanel ? onOpenSyncPanel() : navigate('/settings?tab=sincronizacion')
            }
            className="grid min-h-11 min-w-11 place-items-center rounded-full cursor-pointer"
            title={formatSyncTooltip(sync)}
            aria-label={`Centro de sincronización. ${connectivityLabel}, ${syncStateLabel}`}
          >
            <span
              role="status"
              className={`flex min-h-8 items-center gap-1.5 px-2 sm:px-2.5 py-1 rounded-full font-semibold border ${
                !isOnline
                  ? 'text-amber-900 bg-status-warning/20 border-status-warning/40'
                  : syncState === 'conflict'
                    ? 'text-purple-700 bg-purple-500/10 border-purple-500/30'
                    : hasActionableIssue
                      ? 'text-status-error bg-status-error/10 border-status-error/30'
                      : isSyncing
                        ? 'text-brand-primary bg-brand-primary/10 border-brand-primary/30'
                        : syncState === 'synced'
                          ? 'text-green-800 bg-status-success/10 border-status-success/25'
                          : 'text-amber-800 bg-status-warning/15 border-amber-500/30'
              }`}
            >
              {!isOnline ? (
                <WifiOff size={14} aria-hidden="true" />
              ) : isSyncing ? (
                <RefreshCw size={13} className="animate-spin" aria-hidden="true" />
              ) : syncState === 'conflict' ? (
                <AlertOctagon size={14} aria-hidden="true" />
              ) : hasActionableIssue ? (
                <AlertTriangle size={14} aria-hidden="true" />
              ) : (
                <Wifi size={14} aria-hidden="true" />
              )}
              <span className="hidden lg:inline">{connectivityLabel}</span>
              <span className="hidden opacity-50 lg:inline">·</span>
              <span className="sr-only sm:not-sr-only">{isSyncing ? 'Sincronizando' : syncStateLabel}</span>
            </span>
          </button>

          <span
            className="hidden 2xl:inline-flex items-center gap-1 text-[11px] text-brand-slate/70 bg-surface-secondary/70 border border-border-light px-2 py-1 rounded-full"
            title="Registros disponibles localmente en este dispositivo para uso sin conexión"
          >
            <Database size={12} className="text-brand-primary" />
            {cattle.length} local
          </span>
        </div>

        {/* Botón siempre visible para Sincronizar datos */}
        <button
          type="button"
          onClick={() => void handleSyncButtonClick()}
          disabled={isSyncing}
          aria-label="Sincronizar datos"
          title={
            !isOnline
              ? 'Ver cola pendiente y estado offline'
              : hasActionableIssue
                ? 'Revisar errores o conflictos de sincronización'
                : 'Sincronizar cambios pendientes'
          }
          className={`relative flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-md px-2 font-semibold text-[12px] md:text-[13px] transition-colors border cursor-pointer disabled:opacity-60 sm:px-3 ${
            hasActionableIssue
              ? 'bg-status-danger/10 border-status-danger/35 text-status-danger hover:bg-status-danger/15'
              : totalBadgeCount > 0
                ? 'bg-brand-yellow/20 border-brand-yellow/60 text-brand-dark hover:bg-brand-yellow/30'
                : 'bg-surface-white border-border-light text-brand-slate hover:border-brand-primary hover:text-brand-primary'
          }`}
        >
          <RefreshCw size={15} className={isSyncing ? 'animate-spin' : ''} />
          <span className="hidden sm:inline">
            {isSyncing ? 'Sincronizando...' : 'Sincronizar'}
          </span>
          {totalBadgeCount > 0 && (
            <span
              data-testid="topbar-sync-count"
              aria-label={`${totalBadgeCount} pendientes o incidencias`}
              className={`absolute -top-1 -right-1 rounded-full px-1 py-0.5 text-[10px] font-bold text-white leading-none sm:static sm:px-1.5 ${
                hasActionableIssue ? 'bg-status-error' : 'bg-brand-forest'
              }`}
            >
              {totalBadgeCount > 99 ? '99+' : totalBadgeCount}
            </span>
          )}
        </button>

        {/* Nuevo Bovino */}
        <button
          type="button"
          onClick={() => navigate('/cattle/new')}
          aria-label="Nuevo Bovino"
          className="flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md bg-brand-primary px-2 font-semibold text-[13px] text-white shadow-sm transition-colors hover:bg-brand-dark cursor-pointer xl:px-4 xl:text-[14px]"
        >
          <Plus size={18} aria-hidden="true" />
          <span className="hidden xl:inline">Nuevo Bovino</span>
        </button>

        <div className="w-px h-6 bg-border-light hidden sm:block" />

        <button
          type="button"
          onClick={() => navigate('/alerts')}
          aria-label="Ir a alertas y recordatorios"
          title={
            hasUnreadAlerts
              ? `Tienes ${unreadAlertsCount} aviso(s) o notificación(es) por ver`
              : 'Alertas y recordatorios (sin avisos nuevos)'
          }
          className="relative grid size-11 shrink-0 place-items-center rounded-md text-brand-slate/70 hover:text-brand-primary transition-colors cursor-pointer"
        >
          <Bell size={20} aria-hidden="true" />
          {hasUnreadAlerts && (
            <span
              data-testid="topbar-alerts-dot"
              className="absolute top-2 right-2 w-2.5 h-2.5 bg-status-error border-2 border-white rounded-full"
            />
          )}
        </button>

        {isAuthenticated && session ? (
          <button
            type="button"
            onClick={() => navigate('/profile')}
            aria-label={`Perfil de ${session.nombre}`}
            title={`${session.nombre} (${session.correo})`}
            className="size-11 shrink-0 rounded-full bg-brand-forest text-white flex items-center justify-center font-bold text-[13px] uppercase overflow-hidden border border-border-light cursor-pointer"
          >
            {showAvatarImage && resolvedAvatarUrl ? (
              <img
                src={resolvedAvatarUrl}
                alt={`Foto de perfil de ${session.nombre}`}
                loading="lazy"
                decoding="async"
                onError={() => setFailedPhotoUrl(resolvedAvatarUrl)}
                className="w-full h-full object-cover"
              />
            ) : (
              getUserInitials(session.nombre)
            )}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => navigate('/login')}
            aria-label="Iniciar sesión"
            title="Iniciar sesión para sincronizar con el Backend"
            className="inline-flex items-center gap-1.5 px-2.5 min-h-11 min-w-11 justify-center rounded-md bg-surface-secondary hover:bg-brand-primary hover:text-white text-brand-forest text-[12px] font-semibold transition-colors cursor-pointer"
          >
            <LogIn size={14} />
            <span className="hidden sm:inline">Entrar</span>
          </button>
        )}
      </div>
    </header>
  );
}
