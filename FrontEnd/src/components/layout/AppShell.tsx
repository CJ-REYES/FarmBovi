import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Outlet } from 'react-router-dom';
import Sidebar from './Sidebar';
import Topbar from './Topbar';
import NativeStatusBanners from '../native/NativeStatusBanners';
import PwaStatus from '../shared/PwaStatus';
import ModalOverlay from '../ui/ModalOverlay';

const SyncStatusPanel = lazy(() => import('../shared/SyncStatusPanel'));

export default function AppShell() {
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [syncDrawerOpen, setSyncDrawerOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const closeMenuButton = useRef<HTMLButtonElement>(null);

  const handleCloseMobile = useCallback(() => {
    setIsMobileMenuOpen(false);
  }, []);

  useEffect(() => {
    if (!isMobileMenuOpen) return;

    const trigger = menuButton.current;
    closeMenuButton.current?.focus();
    const desktop = window.matchMedia('(min-width: 64rem)');
    const handleDesktop = () => {
      if (desktop.matches) handleCloseMobile();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleCloseMobile();
      }
    };

    desktop.addEventListener('change', handleDesktop);
    window.addEventListener('popstate', handleCloseMobile);
    window.addEventListener('keydown', handleEscape);
    return () => {
      desktop.removeEventListener('change', handleDesktop);
      window.removeEventListener('popstate', handleCloseMobile);
      window.removeEventListener('keydown', handleEscape);
      if (!desktop.matches) queueMicrotask(() => trigger?.focus());
    };
  }, [handleCloseMobile, isMobileMenuOpen]);

  const handleOpenSyncPanel = useCallback(() => {
    setSyncDrawerOpen(true);
  }, []);

  return (
    <div className="app-shell-viewport flex w-full overflow-hidden">
      {isMobileMenuOpen && (
        <div
          aria-hidden="true"
          className="fixed inset-0 z-30 bg-brand-slate/55 lg:hidden"
          onClick={handleCloseMobile}
        />
      )}

      {syncDrawerOpen && (
        <ModalOverlay labelledBy="sync-dialog-title" onDismiss={() => setSyncDrawerOpen(false)}>
          <div className="w-full max-w-2xl rounded-xl bg-surface-white text-brand-slate shadow-xl">
            <div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-surface-white border-b border-border-light px-4 py-2 sm:px-5">
              <h2 id="sync-dialog-title" className="text-[15px] font-bold text-brand-slate">
                Centro de sincronización
              </h2>
              <button
                type="button"
                onClick={() => setSyncDrawerOpen(false)}
                className="grid size-11 shrink-0 place-items-center rounded-lg text-brand-slate/70 hover:text-brand-slate hover:bg-surface-secondary"
                aria-label="Cerrar panel de sincronización"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div className="p-3 sm:p-4">
              <Suspense
                fallback={
                  <div role="status" className="py-10 text-center text-[13px] text-brand-slate/70">
                    Cargando centro de sincronización…
                  </div>
                }
              >
                <SyncStatusPanel />
              </Suspense>
            </div>
          </div>
        </ModalOverlay>
      )}

      <div
        id="mobile-navigation-drawer"
        role={isMobileMenuOpen ? 'dialog' : undefined}
        aria-modal={isMobileMenuOpen || undefined}
        aria-label={isMobileMenuOpen ? 'Menú de navegación' : undefined}
        className={`app-navigation-drawer fixed z-40 lg:static lg:visible ${
          isMobileMenuOpen ? 'visible' : 'invisible'
        }`}
      >
        <Sidebar closeButtonRef={closeMenuButton} onCloseMobile={handleCloseMobile} />
      </div>

      <div inert={isMobileMenuOpen} className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-app">
        <a
          href="#main-content"
          className="app-skip-link sr-only focus:not-sr-only focus:absolute focus:z-30 focus:bg-surface-white focus:px-4 focus:py-2"
        >
          Saltar al contenido
        </a>
        <Topbar
          menuButtonRef={menuButton}
          isMobileMenuOpen={isMobileMenuOpen}
          onMenuClick={() => setIsMobileMenuOpen(true)}
          onOpenSyncPanel={handleOpenSyncPanel}
        />
        <main id="main-content" tabIndex={-1} data-viewport-scroll className="min-h-0 flex-1 overflow-auto overscroll-y-contain p-3 sm:p-4 md:p-6 lg:p-8">
          <div className="mx-auto max-w-7xl">
            <PwaStatus />
            <NativeStatusBanners onOpenSyncPanel={handleOpenSyncPanel} />
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
