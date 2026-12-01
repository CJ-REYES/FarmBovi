import { createAuthPlatformAdapter } from './adapters/auth.adapter';
import { createBiometricAdapter } from './adapters/biometric.adapter';
import { createConnectivityAdapter } from './adapters/connectivity.adapter';
import { createFileSystemAdapter } from './adapters/filesystem.adapter';
import { createSecureStorageAdapter } from './adapters/secure-storage.adapter';
import { createUpdateAdapter } from './adapters/update.adapter';
import {
  getCachedPlatformInfo,
  isRunningAsInstalledPwa,
  resetCachedPlatformInfo,
  resolvePlatformInfo
} from './runtime';
import type {
  AuthPlatformAdapter,
  BiometricAdapter,
  ConnectivityAdapter,
  FileSystemAdapter,
  PlatformInfo,
  SecureStorageAdapter,
  UpdateAdapter
} from './types';

export type {
  AppUpdateStatus,
  AuthPlatformAdapter,
  BiometricAdapter,
  BiometricAuthResult,
  BiometricAvailability,
  ConnectivityAdapter,
  ConnectivityStateSnapshot,
  FileSystemAdapter,
  PlatformDetectionSource,
  PlatformFormFactor,
  PlatformInfo,
  PlatformOs,
  PlatformRuntime,
  SaveFileResult,
  SecureStorageAdapter,
  SecureStorageStatusInfo,
  UpdateAdapter
} from './types';

export { getCachedPlatformInfo, isRunningAsInstalledPwa, resetCachedPlatformInfo, resolvePlatformInfo };

interface PlatformAdaptersBundle {
  secureStorage: SecureStorageAdapter;
  auth: AuthPlatformAdapter;
  biometrics: BiometricAdapter;
  connectivity: ConnectivityAdapter;
  updates: UpdateAdapter;
  filesystem: FileSystemAdapter;
}

let activeBundle: PlatformAdaptersBundle | null = null;

function ensureBundle(): PlatformAdaptersBundle {
  if (!activeBundle) {
    const secureStorage = createSecureStorageAdapter();
    const auth = createAuthPlatformAdapter();
    activeBundle = {
      secureStorage,
      auth,
      biometrics: createBiometricAdapter(),
      connectivity: createConnectivityAdapter(),
      updates: createUpdateAdapter(),
      filesystem: createFileSystemAdapter()
    };
  }
  return activeBundle;
}

/**
 * Fachada de plataforma PWA-First que encapsula capacidades web estándar
 * (WebAuthn, Web Crypto, Service Worker, conectividad, descargas y almacenamiento).
 */
export const PlatformBridge = {
  async initialize(): Promise<PlatformInfo> {
    const bundle = ensureBundle();
    const [info] = await Promise.all([resolvePlatformInfo(), bundle.auth.initialize()]);
    return info;
  },

  getInfo(): PlatformInfo {
    return getCachedPlatformInfo();
  },

  get secureStorage(): SecureStorageAdapter {
    return ensureBundle().secureStorage;
  },

  get auth(): AuthPlatformAdapter {
    return ensureBundle().auth;
  },

  get biometrics(): BiometricAdapter {
    return ensureBundle().biometrics;
  },

  get connectivity(): ConnectivityAdapter {
    return ensureBundle().connectivity;
  },

  get updates(): UpdateAdapter {
    return ensureBundle().updates;
  },

  get filesystem(): FileSystemAdapter {
    return ensureBundle().filesystem;
  },

  resetForTests(): void {
    activeBundle = null;
    resetCachedPlatformInfo();
  }
};
