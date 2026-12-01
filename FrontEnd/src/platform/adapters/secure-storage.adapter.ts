import type { SecureStorageAdapter, SecureStorageStatusInfo } from '../types';

/**
 * Adaptador de almacenamiento seguro en entorno Web/PWA.
 * Mantiene secretos temporales únicamente en memoria volátil (RAM) durante la sesión;
 * los datos persistentes protegidos residen cifrados con AES-256-GCM en `GanaBiviSecurityVault`
 * (IndexedDB), jamás en `localStorage`.
 */
class WebSecureStorageAdapter implements SecureStorageAdapter {
  private readonly memoryFallback = new Map<string, string>();

  async getStatus(): Promise<SecureStorageStatusInfo> {
    const hasWebCrypto =
      typeof globalThis.crypto !== 'undefined' && Boolean(globalThis.crypto.subtle);
    return {
      supported: hasWebCrypto,
      backend: hasWebCrypto
        ? 'web-memory+webcrypto-indexeddb'
        : 'web-memory-only',
      hardwareBacked: false,
      detail: hasWebCrypto
        ? 'Tokens de sesión en RAM/sessionStorage y bóveda offline cifrada con Web Crypto (AES-256-GCM + PBKDF2-SHA256) en IndexedDB.'
        : 'Almacenamiento volátil en memoria (Web Crypto requiere HTTPS o localhost).'
    };
  }

  async getItem(key: string): Promise<string | null> {
    return this.memoryFallback.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.memoryFallback.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    this.memoryFallback.delete(key);
  }
}

export function createSecureStorageAdapter(): SecureStorageAdapter {
  return new WebSecureStorageAdapter();
}
