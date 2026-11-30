import { useEffect, useState } from 'react';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { PlatformBridge } from './platform';
import { APP_ROUTES } from './routes';
import { AuthService } from './services/auth.service';
import { InactivityLockService } from './services/inactivity-lock.service';
import { SyncScheduler } from './services/sync/sync-scheduler';

const router = createBrowserRouter(APP_ROUTES);

export function App() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const stopAuthListeners = AuthService.startLifecycleListeners();
    const stopInactivityLock = InactivityLockService.start();

    const runBootstrap = async () => {
      await PlatformBridge.initialize().catch(() => undefined);
      if (cancelled) return;

      await AuthService.bootstrapSession().catch(() => null);
      if (cancelled) return;
      await InactivityLockService.checkInactivity().catch(() => false);
      if (cancelled) return;

      SyncScheduler.start();
      setReady(true);
    };

    void runBootstrap();

    return () => {
      cancelled = true;
      stopAuthListeners();
      stopInactivityLock();
      SyncScheduler.stop();
    };
  }, []);

  return ready ? <RouterProvider router={router} /> : null;
}

export default App;
