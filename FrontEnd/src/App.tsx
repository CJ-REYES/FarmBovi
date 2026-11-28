import { useEffect } from 'react';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { CattleProvider } from './context/CattleContext';
import { PlatformBridge } from './platform';
import { APP_ROUTES } from './routes';
import { AuthService } from './services/auth.service';
import { InactivityLockService } from './services/inactivity-lock.service';
import { SyncScheduler } from './services/sync/sync-scheduler';

const router = createBrowserRouter(APP_ROUTES);

export function App() {
  useEffect(() => {
    let cancelled = false;
    const stopAuthListeners = AuthService.startLifecycleListeners();
    const stopInactivityLock = InactivityLockService.start();

    const runBootstrap = async () => {
      await PlatformBridge.initialize().catch(() => undefined);
      if (cancelled) return;

      await AuthService.bootstrapSession().catch(() => null);
      if (cancelled) return;

      SyncScheduler.start();
    };

    void runBootstrap();

    return () => {
      cancelled = true;
      stopAuthListeners();
      stopInactivityLock();
      SyncScheduler.stop();
    };
  }, []);

  return (
    <CattleProvider>
      <RouterProvider router={router} />
    </CattleProvider>
  );
}

export default App;
