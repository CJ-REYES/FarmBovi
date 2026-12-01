import { useEffect, useState } from 'react';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { PlatformBridge } from './platform';
import { isRunningAsInstalledPwa } from './platform/runtime';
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

  if (ready) return <RouterProvider router={router} />;
  if (!isRunningAsInstalledPwa()) return null;
  return (
    <main className="app-page-viewport flex items-center justify-center bg-brand-forest px-6 text-white">
      <div role="status" className="flex flex-col items-center gap-5 text-center">
        <img src="/icons/pwa-192.png" alt="" width={72} height={72} className="rounded-2xl" />
        <span className="font-condensed text-2xl font-bold">Abriendo GanaBivi…</span>
      </div>
    </main>
  );
}

export default App;
