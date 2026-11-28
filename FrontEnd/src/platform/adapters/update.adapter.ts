import { PwaUpdateManager } from '../../pwa/update-manager';
import type { AppUpdateStatus, UpdateAdapter } from '../types';

/**
 * Adaptador de actualizaciones PWA gestionado exclusivamente mediante el Service Worker.
 */
class WebPwaUpdateAdapter implements UpdateAdapter {
  async checkForUpdates(): Promise<AppUpdateStatus> {
    await PwaUpdateManager.checkForUpdates();
    const snapshot = PwaUpdateManager.getSnapshot();
    return {
      supported: snapshot.swState !== 'unsupported',
      available: snapshot.updateAvailable,
      version: snapshot.swVersion ?? undefined,
      reason:
        snapshot.errorMessage ??
        (snapshot.swState === 'unsupported'
          ? 'El navegador no soporta Service Workers.'
          : undefined)
    };
  }

  async applyUpdate(): Promise<{ applied: boolean; message: string }> {
    const applied = PwaUpdateManager.applyPendingUpdate(false);
    return {
      applied,
      message: applied
        ? 'Aplicando nueva versión de la PWA conservando IndexedDB y Outbox...'
        : 'No hay actualización pendiente del Service Worker.'
    };
  }
}

export function createUpdateAdapter(): UpdateAdapter {
  return new WebPwaUpdateAdapter();
}
