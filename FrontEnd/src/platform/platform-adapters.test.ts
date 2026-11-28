import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformBridge, resolvePlatformInfo } from './index';

describe('PlatformBridge PWA-First', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    PlatformBridge.resetForTests();
  });

  afterEach(() => {
    PlatformBridge.resetForTests();
  });

  it('opera en modo Web/PWA y resuelve capacidades por feature detection', async () => {
    const info = await resolvePlatformInfo(true);
    expect(info.runtime === 'web' || info.runtime === 'pwa').toBe(true);
    expect(PlatformBridge.auth.mode).toBe('bearer-and-cookie-web');
    expect(PlatformBridge.auth.getCredentialsMode()).toBe('include');
    expect(PlatformBridge.filesystem.supportsNativeSaveDialog).toBe(false);
  });

  it('el adaptador de almacenamiento seguro en memoria guarda/lee sin exponer datos en localStorage', async () => {
    const status = await PlatformBridge.secureStorage.getStatus();
    expect(status.backend).toContain('web-memory');

    await PlatformBridge.secureStorage.setItem('ephemeral-test', 'valor-ram');
    expect(await PlatformBridge.secureStorage.getItem('ephemeral-test')).toBe('valor-ram');
    expect(window.localStorage.getItem('ephemeral-test')).toBeNull();

    await PlatformBridge.secureStorage.removeItem('ephemeral-test');
    expect(await PlatformBridge.secureStorage.getItem('ephemeral-test')).toBeNull();
  });

  it('el adaptador de actualizaciones delega en el Service Worker de la PWA', async () => {
    const status = await PlatformBridge.updates.checkForUpdates();
    expect(typeof status.available).toBe('boolean');
  });
});
