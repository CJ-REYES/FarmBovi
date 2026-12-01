import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import manifestRaw from '../../public/manifest.webmanifest?raw';
import indexHtmlRaw from '../../index.html?raw';
import packageJsonRaw from '../../package.json?raw';
import {
  isCacheableFontRequest,
  isCacheablePublicStaticAsset,
  isPrivateOrApiRequest
} from './cache-policy';
import { PwaInstallManager } from './install-manager';
import { PwaUpdateManager } from './update-manager';
import { SyncScheduler } from '../services/sync/sync-scheduler';

describe('PWA Production Readiness — Manifiesto, Iconos, Caché, Actualizaciones Seguras y Multiplataforma', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    PwaUpdateManager.__resetForTests();
    PwaInstallManager.__resetForTests();
  });

  afterEach(() => {
    PwaUpdateManager.__resetForTests();
    PwaInstallManager.__resetForTests();
    vi.restoreAllMocks();
  });

  it('1. Manifiesto válido, iconos declarados (any + maskable 192/512 + SVG) y cero dependencias Tauri/Electron', () => {
    const manifest = JSON.parse(manifestRaw) as {
      id: string;
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      orientation: string;
      theme_color: string;
      background_color: string;
      prefer_related_applications?: boolean;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
      shortcuts?: Array<{ name: string; url: string }>;
    };

    expect(manifest.id).toBe('/');
    expect(manifest.name).toBe('GanaBivi');
    expect(manifest.short_name).toBe('GanaBivi');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.orientation).toBe('any');
    expect(manifest.theme_color).toBe('#143A2E');
    expect(manifest.background_color).toBe('#143A2E');
    expect(manifest.prefer_related_applications).toBe(false);

    const requiredIcons = [
      { src: '/favicon.svg', sizes: 'any', purpose: 'any' },
      { src: '/icons/pwa-192.png', sizes: '192x192', purpose: 'any' },
      { src: '/icons/pwa-maskable-192.png', sizes: '192x192', purpose: 'maskable' },
      { src: '/icons/pwa-512.png', sizes: '512x512', purpose: 'any' },
      { src: '/icons/pwa-maskable-512.png', sizes: '512x512', purpose: 'maskable' }
    ];

    for (const req of requiredIcons) {
      const entry = manifest.icons.find(
        (i) => i.src === req.src && i.sizes === req.sizes && i.purpose === req.purpose
      );
      expect(entry, `Falta icono ${req.src} (${req.purpose}) en manifest`).toBeDefined();
    }

    // Confirmar que no existen wrappers nativos innecesarios (Tauri / Electron) en package.json
    expect(packageJsonRaw.toLowerCase()).not.toContain('@tauri-apps');
    expect(packageJsonRaw.toLowerCase()).not.toContain('"electron"');
  });

  it('2. index.html incluye metadatos de iOS/Android, viewport-fit=cover, manifiesto y splash inicial de marca', () => {
    expect(indexHtmlRaw).toContain('viewport-fit=cover');
    expect(indexHtmlRaw).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(indexHtmlRaw).toContain(
      'rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"'
    );
    expect(indexHtmlRaw).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(indexHtmlRaw).toContain('name="theme-color" content="#143A2E"');
    expect(indexHtmlRaw).toContain('pwa-boot-splash');
  });

  it('3. Políticas de caché mantienen API, auth, mutaciones y datos privados estrictamente en NetworkOnly', () => {
    const origin = 'https://app.ganabivi.mx';

    const privateCases = [
      { url: `${origin}/api/animales`, method: 'GET', destination: '', hasAuthorizationHeader: false },
      { url: `${origin}/api/sync/operaciones`, method: 'POST', destination: '', hasAuthorizationHeader: true },
      { url: `${origin}/auth/login`, method: 'GET', destination: '', hasAuthorizationHeader: false },
      { url: `${origin}/API?x=1`, method: 'GET', destination: 'document', hasAuthorizationHeader: false },
      { url: `${origin}/private`, method: 'GET', destination: 'document', hasAuthorizationHeader: false },
      { url: `${origin}/health`, method: 'GET', destination: '', hasAuthorizationHeader: false },
      { url: `${origin}/uploads/fotos/perfil-1.jpg`, method: 'GET', destination: 'image', hasAuthorizationHeader: false },
      { url: `${origin}/brand/ganabivi-symbol.png`, method: 'GET', destination: 'image', hasAuthorizationHeader: true },
      { url: `${origin}/brand/ganabivi-symbol.png?token=abc123`, method: 'GET', destination: 'image', hasAuthorizationHeader: false },
      { url: `${origin}/assets/data.json`, method: 'DELETE', destination: '', hasAuthorizationHeader: false }
    ];

    for (const c of privateCases) {
      const desc = { ...c, url: new URL(c.url) };
      expect(isPrivateOrApiRequest(desc)).toBe(true);
      expect(isCacheableFontRequest(desc, origin)).toBe(false);
      expect(isCacheablePublicStaticAsset(desc, origin)).toBe(false);
    }

    const fontDesc = {
      url: new URL(`${origin}/assets/barlow-condensed-latin-700-normal.woff2`),
      method: 'GET',
      destination: 'font',
      hasAuthorizationHeader: false
    };
    expect(isPrivateOrApiRequest(fontDesc)).toBe(false);
    expect(isCacheableFontRequest(fontDesc, origin)).toBe(true);

    const publicImg = {
      url: new URL(`${origin}/brand/ganabivi-symbol.png`),
      method: 'GET',
      destination: 'image',
      hasAuthorizationHeader: false
    };
    expect(isCacheablePublicStaticAsset(publicImg, origin)).toBe(true);

    const foreignImg = {
      url: new URL('https://cdn-externo.ejemplo.com/banner.png'),
      method: 'GET',
      destination: 'image',
      hasAuthorizationHeader: false
    };
    expect(isCacheablePublicStaticAsset(foreignImg, origin)).toBe(false);

    const nonpublicImg = { ...publicImg, url: new URL(`${origin}/account/profile.jpg`) };
    expect(isCacheablePublicStaticAsset(nonpublicImg, origin)).toBe(false);
    expect(isCacheableFontRequest({
      ...fontDesc,
      url: new URL('https://cdn-externo.ejemplo.com/assets/font.woff2')
    }, origin)).toBe(false);
  });

  it('4. PwaUpdateManager difiere SKIP_WAITING si hay una sincronización activa y aplica automáticamente al finalizar sin interrumpir operaciones', () => {
    const postMessageSpy = vi.fn();
    const updateSpy = vi.fn().mockResolvedValue(undefined);
    const fakeRegistration = {
      waiting: { postMessage: postMessageSpy },
      update: updateSpy
    } as unknown as ServiceWorkerRegistration;

    PwaUpdateManager.setUpdateAvailable(fakeRegistration);
    expect(PwaUpdateManager.getSnapshot().updateAvailable).toBe(true);

    const baseSnapshot = SyncScheduler.getSnapshot();
    let fakeSyncing = true;
    const syncListeners = new Set<() => void>();
    vi.spyOn(SyncScheduler, 'getSnapshot').mockImplementation(() => ({
      ...baseSnapshot,
      isSyncing: fakeSyncing
    }));
    vi.spyOn(SyncScheduler, 'subscribe').mockImplementation((listener) => {
      syncListeners.add(listener);
      return () => {
        syncListeners.delete(listener);
      };
    });

    // Solicitar actualización mientras se sincroniza -> NO envía SKIP_WAITING todavía
    const applied = PwaUpdateManager.applyPendingUpdate(true);
    expect(applied).toBe(true);
    expect(postMessageSpy).not.toHaveBeenCalled();
    expect(PwaUpdateManager.getSnapshot().pendingApplyAfterSync).toBe(true);

    // Al concluir la sincronización -> dispara SKIP_WAITING automáticamente
    fakeSyncing = false;
    for (const listener of syncListeners) {
      listener();
    }

    expect(postMessageSpy).toHaveBeenCalledTimes(1);
    expect(postMessageSpy).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(PwaUpdateManager.getSnapshot().pendingApplyAfterSync).toBe(false);
  });

  it('5. PwaInstallManager identifica correctamente navegadores de escritorio, iOS/iPadOS, Firefox y modo standalone', () => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        media: '',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    });

    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0'
    });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 0 });
    PwaInstallManager.__resetForTests();
    expect(PwaInstallManager.getSnapshot().browserFamily).toBe('firefox');
    expect(PwaInstallManager.getSnapshot().status).toBe('manual-browser');

    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'
    });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
    PwaInstallManager.__resetForTests();
    expect(PwaInstallManager.getSnapshot().isIOS).toBe(true);
    expect(PwaInstallManager.getSnapshot().status).toBe('ios-safari-manual');
  });
});
