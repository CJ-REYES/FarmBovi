/* eslint-disable react-refresh/only-export-components */
import { Suspense, lazy, type ComponentType, type ReactNode } from 'react';
import { Navigate, type RouteObject } from 'react-router-dom';
import AppShell from './components/layout/AppShell';
import LandingPage from './components/public/LandingPage';
import AuthPage from './components/auth/AuthPage';
import { ProtectedRoute, PublicOnlyRoute } from './components/auth/RouteGuards';
import { CattleProvider } from './context/CattleContext';
import { useAuth } from './hooks/useAuth';
import { isRunningAsInstalledPwa } from './platform/runtime';

// Rutas secundarias y módulos operativos cargados bajo demanda (code splitting por ruta)
const InstallPage = lazy(() => import('./components/public/InstallPage'));
const OfflineUnlockPage = lazy(() => import('./components/auth/OfflineUnlockPage'));
const HistoricalCustodyPage = lazy(() => import('./components/auth/HistoricalCustodyPage'));
const SessionStatusScreen = lazy(() => import('./components/native/SessionStatusScreen'));
const DashboardPage = lazy(() => import('./components/dashboard/DashboardPage'));

// Módulo Bovinos
const CattleListPage = lazy(() => import('./components/cattle/CattleListPage'));
const CattleForm = lazy(() => import('./components/cattle/CattleForm'));
const CattleDetailPage = lazy(() => import('./components/cattle/CattleDetailPage'));

// Módulos de Manejo Ganadero
const RanchesPage = lazy(() => import('./components/management/RanchesPage'));
const LotsPage = lazy(() => import('./components/management/LotsPage'));
const TraceabilityPage = lazy(() => import('./components/management/TraceabilityPage'));
const FeedingPage = lazy(() => import('./components/management/FeedingPage'));
const WeighingPage = lazy(() => import('./components/management/WeighingPage'));
const HealthPage = lazy(() => import('./components/management/HealthPage'));
const ReproductionPage = lazy(() => import('./components/management/ReproductionPage'));
const GenealogyPage = lazy(() => import('./components/management/GenealogyPage'));
const PlaceholderPage = lazy(() => import('./components/ui/PlaceholderPage'));

const BoviScalePage = lazy(() => import('./components/management/BoviScalePage'));
const AlertsPage = lazy(() => import('./components/management/AlertsPage'));
const ReportsPage = lazy(() => import('./components/management/ReportsPage'));
const SettingsPage = lazy(() => import('./components/management/SettingsPage'));
const ProfilePage = lazy(() => import('./components/management/ProfilePage'));

function RouteLoadingFallback() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex min-h-[220px] items-center justify-center p-8 text-[13px] font-medium text-brand-slate/65"
    >
      Cargando módulo…
    </div>
  );
}

function withRouteSuspense<P extends object>(Component: ComponentType<P>, props?: P): ReactNode {
  return (
    <Suspense fallback={<RouteLoadingFallback />}>
      <Component {...(props as P)} />
    </Suspense>
  );
}

function AccountShell() {
  const { session } = useAuth();
  return session ? (
    <CattleProvider key={session.idUsuario}>
      <AppShell />
    </CattleProvider>
  ) : null;
}

function HomeRoute() {
  const { isAuthenticated } = useAuth();
  if (!isRunningAsInstalledPwa()) return <LandingPage />;
  const destination = isAuthenticated || !navigator.onLine ? '/dashboard' : '/login';
  return <Navigate to={destination} replace />;
}

export const APP_ROUTES: RouteObject[] = [
  // Ruta pública informativa y centro oficial de instalación PWA
  { path: '/', element: <HomeRoute /> },
  { path: '/install', element: withRouteSuspense(InstallPage) },
  { path: '/instalar', element: <Navigate to="/install" replace /> },
  { path: '/download', element: <Navigate to="/install" replace /> },
  { path: '/descargar', element: <Navigate to="/install" replace /> },
  { path: '/descargas', element: <Navigate to="/install" replace /> },

  // Desbloqueo local offline PWA (Passkey/WebAuthn + PIN cifrado AES-256-GCM)
  { path: '/unlock', element: withRouteSuspense(OfflineUnlockPage) },
  { path: '/custodia-historica', element: withRouteSuspense(HistoricalCustodyPage) },

  // Estados nativos de sesión expirada, revocada o servidor no disponible
  { path: '/session-status', element: withRouteSuspense(SessionStatusScreen) },

  // Rutas solo para visitantes sin sesión activa
  {
    element: <PublicOnlyRoute />,
    children: [
      { path: '/login', element: <AuthPage key="login" initialMode="login" /> },
      { path: '/register', element: <AuthPage key="register" initialMode="register" /> }
    ]
  },

  // Rutas privadas de operación: exigen sesión JWT válida
  {
    element: <ProtectedRoute />,
    children: [
      {
        path: '/',
        element: <AccountShell />,
        children: [
          { path: 'dashboard', element: withRouteSuspense(DashboardPage) },
          { path: 'ranches', element: withRouteSuspense(RanchesPage) },

          { path: 'cattle', element: withRouteSuspense(CattleListPage) },
          { path: 'cattle/new', element: withRouteSuspense(CattleForm) },
          { path: 'cattle/:id/edit', element: withRouteSuspense(CattleForm) },
          { path: 'cattle/:id', element: withRouteSuspense(CattleDetailPage) },

          /* MÓDULOS FASE 4: MANEJO GANADERO */
          { path: 'lots', element: withRouteSuspense(LotsPage) },
          { path: 'traceability', element: withRouteSuspense(TraceabilityPage) },
          { path: 'feeding', element: withRouteSuspense(FeedingPage) },
          { path: 'weighing', element: withRouteSuspense(WeighingPage) },
          { path: 'sanidad', element: withRouteSuspense(HealthPage) },
          { path: 'reproduction', element: withRouteSuspense(ReproductionPage) },
          { path: 'genealogy', element: withRouteSuspense(GenealogyPage) },
          { path: 'boviscale', element: withRouteSuspense(BoviScalePage) },
          { path: 'alerts', element: withRouteSuspense(AlertsPage) },
          { path: 'reports', element: withRouteSuspense(ReportsPage) },
          { path: 'settings', element: withRouteSuspense(SettingsPage) },
          { path: 'profile', element: withRouteSuspense(ProfilePage) },

          /* FUTUROS MÓDULOS */
          {
            path: '*',
            element: withRouteSuspense(PlaceholderPage, {
              title: 'Página no encontrada',
              module: 'Error 404'
            })
          }
        ]
      }
    ]
  }
];
