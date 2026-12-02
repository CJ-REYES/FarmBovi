export type PlatformRuntime = 'pwa' | 'web';
export type PlatformOs = 'windows' | 'linux' | 'macos' | 'android' | 'ios' | 'unknown';
export type PlatformFormFactor = 'desktop' | 'tablet' | 'mobile';
export type PlatformDetectionSource = 'client-hints' | 'feature-detection';

export interface PlatformInfo {
  runtime: PlatformRuntime;
  os: PlatformOs;
  arch: string;
  formFactor: PlatformFormFactor;
  isInstalled: boolean;
  isMobile: boolean;
  isDesktop: boolean;
  detectionSource: PlatformDetectionSource;
  appVersion: string;
}

export interface SecureStorageStatusInfo {
  supported: boolean;
  backend: string;
  hardwareBacked: boolean;
  detail: string;
}

export interface SecureStorageAdapter {
  getStatus(): Promise<SecureStorageStatusInfo>;
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface AuthPlatformAdapter {
  readonly mode: 'bearer-and-cookie-web';
  initialize(): Promise<void>;
  getCredentialsMode(): RequestCredentials;
  hydrateStoredToken(): Promise<string | null>;
  persistToken(token: string | null): Promise<void>;
  clearToken(): Promise<void>;
}

export interface BiometricAvailability {
  available: boolean;
  biometryType: 'none' | 'platform-webauthn';
  reason?: string;
}

export interface BiometricAuthResult {
  authenticated: boolean;
  error?: string;
}

export interface BiometricAdapter {
  checkAvailability(): Promise<BiometricAvailability>;
  authenticate(reason: string): Promise<BiometricAuthResult>;
}

export interface ConnectivityStateSnapshot {
  /** Conectividad de red que informa el dispositivo. */
  isOnline: boolean;
  backendReachable: boolean;
  httpStatus: number | null;
  checkedAt: string | null;
}

export interface ConnectivityAdapter {
  getNavigatorOnline(): boolean;
  checkBackendAvailability(timeoutMs?: number): Promise<ConnectivityStateSnapshot>;
  subscribe(listener: (state: ConnectivityStateSnapshot) => void): () => void;
}

export interface AppUpdateStatus {
  supported: boolean;
  available: boolean;
  version?: string;
  notes?: string;
  reason?: string;
}

export interface UpdateAdapter {
  checkForUpdates(): Promise<AppUpdateStatus>;
  applyUpdate(): Promise<{ applied: boolean; message: string }>;
}

export interface SaveFileResult {
  saved: boolean;
  cancelled?: boolean;
  path?: string;
  method: 'web-download';
}

export interface FileSystemAdapter {
  readonly supportsNativeSaveDialog: boolean;
  saveBlobFile(
    blob: Blob,
    defaultFileName: string,
    filters?: Array<{ name: string; extensions: string[] }>
  ): Promise<SaveFileResult>;
}
