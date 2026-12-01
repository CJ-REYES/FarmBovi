import { useCallback, useSyncExternalStore } from 'react';
import { PwaInstallManager, type PwaInstallSnapshot } from '../pwa/install-manager';

export function useInstallPrompt(): PwaInstallSnapshot & {
  canInstall: boolean;
  installed: boolean;
  promptInstall: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
  install: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
} {
  const state = useSyncExternalStore(
    (cb) => PwaInstallManager.subscribe(cb),
    () => PwaInstallManager.getSnapshot(),
    () => PwaInstallManager.getSnapshot()
  );

  const promptInstall = useCallback(() => PwaInstallManager.promptInstall(), []);

  return {
    ...state,
    canInstall: state.canPrompt,
    installed: state.isInstalled,
    promptInstall,
    install: promptInstall
  };
}
