import type { Ref } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { GanaBiviLogo } from '../brand/GanaBiviLogo';
import {
  LayoutDashboard, Building2, Map, MapPin, Activity,
  Beef, Wheat, Scale, Syringe, HeartPulse, Dna, Camera,
  Bell, FileText, Settings, UserCircle, Download, X, type LucideIcon
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useUnreadAlerts } from '../../hooks/useUnreadAlerts';
import { useInstallPrompt } from '../../hooks/useInstallPrompt';

interface MenuItem {
  id: string;
  path: string;
  label: string;
  icon: LucideIcon;
  count?: number | null;
}

interface MenuGroup {
  category: string;
  items: MenuItem[];
}

const MENU_GROUPS: MenuGroup[] = [
  {
    category: "GENERAL",
    items: [
      { id: 'dashboard', path: '/dashboard', label: 'Panel Principal', icon: LayoutDashboard },
      { id: 'ranchos', path: '/ranches', label: 'Ranchos', icon: Building2 }
    ]
  },
  {
    category: "GANADO",
    items: [
      { id: 'bovinos', path: '/cattle', label: 'Bovinos', icon: Beef, count: null },
      { id: 'lotes', path: '/lots', label: 'Lotes y Potreros', icon: Map, count: null },
      { id: 'trazabilidad', path: '/traceability', label: 'Trazabilidad', icon: Activity, count: null }
    ]
  },
  {
    category: "MANEJO GANADERO",
    items: [
      { id: 'alimentacion', path: '/feeding', label: 'Alimentación', icon: Wheat },
      { id: 'pesajes', path: '/weighing', label: 'Pesajes', icon: Scale },
      { id: 'salud', path: '/sanidad', label: 'Salud y Tratamientos', icon: Syringe },
      { id: 'reproduccion', path: '/reproduction', label: 'Reproducción', icon: HeartPulse },
      { id: 'genealogia', path: '/genealogy', label: 'Genealogía', icon: Dna },
      { id: 'captura', path: '/boviscale', label: 'Captura Fotográfica', icon: Camera }
    ]
  },
  {
    category: "SEGUIMIENTO",
    items: [
      { id: 'alertas', path: '/alerts', label: 'Alertas', icon: Bell },
      { id: 'reportes', path: '/reports', label: 'Reportes', icon: FileText }
    ]
  }
];

interface SidebarProps {
  closeButtonRef?: Ref<HTMLButtonElement>;
  onCloseMobile: () => void;
}

export default function Sidebar({ closeButtonRef, onCloseMobile }: SidebarProps) {
  const { session, activeRanch, setActiveRanchId } = useAuth();
  const { hasUnread, unreadCount } = useUnreadAlerts();
  const { isInstalled, canInstall, promptInstall } = useInstallPrompt();
  const authorizedRanches = session?.ranchos ?? [];

  return (
    <aside className="flex h-full w-[min(260px,100vw)] flex-col overflow-y-auto overscroll-y-contain bg-surface-white lg:w-[260px] border-r border-border-light shadow-[1px_0_4px_rgba(0,0,0,0.02)]">
      <div className="h-[64px] min-h-[64px] flex items-center justify-between px-4 lg:px-6 border-b border-border-light">
        <Link
          to="/dashboard"
          onClick={onCloseMobile}
          title="Ir al Panel Principal de GanaBivi"
          className="hover:opacity-90 transition-opacity"
        >
          <GanaBiviLogo variant="horizontal" tone="color" size={34} />
        </Link>
        <button
          ref={closeButtonRef}
          type="button"
          onClick={onCloseMobile}
          aria-label="Cerrar menú de navegación"
          className="grid size-11 shrink-0 place-items-center rounded text-brand-slate/75 hover:text-brand-slate bg-surface-secondary lg:hidden"
        >
          <X size={20} aria-hidden="true" />
        </button>
      </div>

      {/* Selector de rancho activo en dispositivos móviles donde el Topbar lo oculta */}
      {authorizedRanches.length > 0 && (
        <div className="sm:hidden shrink-0 px-4 py-3 border-b border-border-light bg-surface-secondary/40">
          <label
            htmlFor="sidebar-active-ranch-select"
            className="flex items-center gap-1.5 text-[10px] font-bold text-brand-slate/60 uppercase tracking-wider mb-1"
          >
            <MapPin size={12} className="text-brand-primary" /> Rancho Activo
          </label>
          {authorizedRanches.length > 1 ? (
            <select
              id="sidebar-active-ranch-select"
              value={activeRanch?.idRancho ?? authorizedRanches[0]?.idRancho ?? ''}
              onChange={(e) => {
                if (e.target.value) {
                  setActiveRanchId(e.target.value);
                }
              }}
              className="w-full min-h-11 px-2.5 bg-surface-white border border-border-light rounded-md text-base font-semibold text-brand-slate"
            >
              {authorizedRanches.map((r) => (
                <option key={r.idRancho} value={r.idRancho}>
                  {r.nombre}
                </option>
              ))}
            </select>
          ) : (
            <Link
              to="/ranches"
              onClick={onCloseMobile}
              className="block text-[13px] font-semibold text-brand-forest truncate hover:underline"
            >
              {activeRanch?.nombre ?? authorizedRanches[0]?.nombre}
            </Link>
          )}
        </div>
      )}

      <nav aria-label="Navegación principal" className="py-4 lg:flex-1 lg:overflow-y-auto scrollbar-thin">
        {MENU_GROUPS.map((group, idx) => (
          <div key={idx} className="mb-6">
            <h3 className="px-6 mb-2 text-[11px] font-bold text-brand-slate/70 uppercase tracking-wider">
              {group.category}
            </h3>
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                return (
                  <li key={item.id}>
                    <NavLink
                      to={item.path}
                      onClick={onCloseMobile}
                      className={({ isActive }) => `
                        flex min-h-11 w-full items-center justify-between px-6 py-2.5 transition-colors
                        ${isActive
                          ? 'bg-brand-primary/10 border-l-4 border-brand-primary text-brand-primary'
                          : 'border-l-4 border-transparent text-brand-slate hover:bg-surface-secondary/50'
                        }
                      `}
                    >
                      {({ isActive }) => (
                        <>
                          <div className="flex items-center gap-3">
                            <Icon size={18} className={isActive ? 'text-brand-primary' : 'text-brand-slate/70'} strokeWidth={isActive ? 2.5 : 2} />
                            <span className={`text-[14px] ${isActive ? 'font-semibold' : 'font-medium'}`}>
                              {item.label}
                            </span>
                          </div>
                          {item.id === 'alertas' && hasUnread && (
                            <span
                              data-testid="sidebar-alerts-dot"
                              title={`${unreadCount} aviso(s) o notificación(es) por ver`}
                              aria-label={`${unreadCount} aviso(s) o notificación(es) por ver`}
                              className="w-2 h-2 rounded-full bg-status-error"
                            />
                          )}
                        </>
                      )}
                    </NavLink>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      {/* Footer Instalación PWA/Settings/Profile adaptados al router */}
      <div className="mt-auto shrink-0 p-4 border-t border-border-light space-y-1">
        {!isInstalled && canInstall ? (
          <button
            type="button"
            onClick={() => {
              void promptInstall();
              onCloseMobile();
            }}
            className="min-h-11 w-full flex items-center gap-3 px-2.5 py-2 text-[14px] font-semibold rounded-md bg-brand-primary text-white hover:bg-brand-dark transition-colors cursor-pointer"
          >
            <Download size={18} /> Instalar GanaBivi
          </button>
        ) : (
          <NavLink
            to="/install"
            onClick={onCloseMobile}
            className={({ isActive }) =>
              `min-h-11 w-full flex items-center gap-3 px-2 py-2 text-[14px] font-medium rounded-md transition-colors ${
                isActive ? 'bg-surface-secondary text-brand-primary' : 'text-brand-slate hover:bg-surface-secondary'
              }`
            }
          >
            <Download size={18} /> {isInstalled ? 'Estado de la App' : 'Instalar GanaBivi'}
          </NavLink>
        )}
        <NavLink to="/settings" onClick={onCloseMobile} className={({ isActive }) => `min-h-11 w-full flex items-center gap-3 px-2 py-2 text-[14px] font-medium rounded-md transition-colors ${isActive ? 'bg-surface-secondary text-brand-primary' : 'text-brand-slate hover:bg-surface-secondary'}`}>
          <Settings size={18} /> Configuración
        </NavLink>
        <NavLink to="/profile" onClick={onCloseMobile} className={({ isActive }) => `min-h-11 w-full flex items-center gap-3 px-2 py-2 text-[14px] font-medium rounded-md transition-colors ${isActive ? 'bg-surface-secondary text-brand-primary' : 'text-brand-slate hover:bg-surface-secondary'}`}>
          <UserCircle size={18} /> Mi Perfil
        </NavLink>
      </div>
    </aside>
  );
}
