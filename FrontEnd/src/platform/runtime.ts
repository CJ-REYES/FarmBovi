import type {
  PlatformDetectionSource,
  PlatformFormFactor,
  PlatformInfo,
  PlatformOs,
  PlatformRuntime
} from './types';

interface NavigatorUserAgentData {
  platform?: string;
  mobile?: boolean;
  getHighEntropyValues?: (
    hints: string[]
  ) => Promise<{ architecture?: string; platform?: string; bitness?: string }>;
}

const APP_VERSION = '0.1.0';
let cachedPlatformInfo: PlatformInfo | null = null;

/**
 * Detecta si la aplicación se está ejecutando como PWA instalada (`display-mode: standalone`).
 */
export function isRunningAsInstalledPwa(): boolean {
  if (typeof window === 'undefined') return false;
  const standaloneMedia =
    typeof window.matchMedia === 'function' &&
    (window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: window-controls-overlay)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches ||
      window.matchMedia('(display-mode: minimal-ui)').matches);
  const iosStandalone =
    typeof navigator !== 'undefined' &&
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  return Boolean(standaloneMedia || iosStandalone);
}

function normalizeOs(raw: string | undefined | null): PlatformOs {
  const value = (raw || '').trim().toLowerCase();
  if (!value) return 'unknown';
  if (value.includes('win')) return 'windows';
  if (value.includes('android')) return 'android';
  if (value.includes('ios') || value.includes('iphone') || value.includes('ipad')) return 'ios';
  if (value.includes('mac') || value.includes('darwin')) return 'macos';
  if (value.includes('linux') || value.includes('cros')) return 'linux';
  return 'unknown';
}

function inferFormFactorFromViewport(os: PlatformOs, isMobileHint?: boolean): PlatformFormFactor {
  if (typeof window === 'undefined') {
    return os === 'android' || os === 'ios' ? 'mobile' : 'desktop';
  }
  const width = window.innerWidth || 0;
  const coarsePointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const touchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints ?? 0 : 0;

  if (isMobileHint === true || (width > 0 && width < 768)) {
    return 'mobile';
  }
  if ((coarsePointer || touchPoints > 1) && width >= 768 && width <= 1180) {
    return 'tablet';
  }
  if (os === 'android' || os === 'ios') {
    return width >= 768 ? 'tablet' : 'mobile';
  }
  return 'desktop';
}

function buildSynchronousFallbackInfo(): PlatformInfo {
  const installedPwa = isRunningAsInstalledPwa();
  const runtime: PlatformRuntime = installedPwa ? 'pwa' : 'web';

  let os: PlatformOs = 'unknown';
  let arch = 'unknown';
  let detectionSource: PlatformDetectionSource = 'feature-detection';
  let mobileHint: boolean | undefined;

  if (typeof navigator !== 'undefined') {
    const uaData = (navigator as Navigator & { userAgentData?: NavigatorUserAgentData })
      .userAgentData;
    if (uaData?.platform) {
      os = normalizeOs(uaData.platform);
      detectionSource = 'client-hints';
    }
    if (typeof uaData?.mobile === 'boolean') {
      mobileHint = uaData.mobile;
    }
    if (os === 'unknown') {
      const legacyPlatform = (navigator.platform || '').toLowerCase();
      if (legacyPlatform.includes('win')) os = 'windows';
      else if (legacyPlatform.includes('mac')) {
        os = (navigator.maxTouchPoints ?? 0) > 1 ? 'ios' : 'macos';
      } else if (legacyPlatform.includes('linux')) {
        os = 'linux';
      }
      if (
        os === 'unknown' &&
        typeof (navigator as Navigator & { standalone?: boolean }).standalone === 'boolean'
      ) {
        os = 'ios';
      }
    }
    if (typeof navigator.hardwareConcurrency === 'number' && arch === 'unknown') {
      arch = 'web';
    }
  }

  const formFactor = inferFormFactorFromViewport(os, mobileHint);

  return {
    runtime,
    os,
    arch,
    formFactor,
    isInstalled: installedPwa,
    isMobile: formFactor === 'mobile' || formFactor === 'tablet',
    isDesktop: formFactor === 'desktop',
    detectionSource,
    appVersion: APP_VERSION
  };
}

export function getCachedPlatformInfo(): PlatformInfo {
  if (!cachedPlatformInfo) {
    cachedPlatformInfo = buildSynchronousFallbackInfo();
  }
  return cachedPlatformInfo;
}

export async function resolvePlatformInfo(forceRefresh = false): Promise<PlatformInfo> {
  if (cachedPlatformInfo && !forceRefresh) {
    return cachedPlatformInfo;
  }

  const base = buildSynchronousFallbackInfo();

  if (typeof navigator !== 'undefined') {
    const uaData = (navigator as Navigator & { userAgentData?: NavigatorUserAgentData })
      .userAgentData;
    if (uaData?.getHighEntropyValues) {
      try {
        const high = await uaData.getHighEntropyValues(['platform', 'architecture', 'bitness']);
        const os = normalizeOs(high.platform) !== 'unknown' ? normalizeOs(high.platform) : base.os;
        const arch = high.architecture
          ? `${high.architecture}${high.bitness ? `-${high.bitness}` : ''}`
          : base.arch;
        const formFactor = inferFormFactorFromViewport(os, uaData.mobile);
        cachedPlatformInfo = {
          ...base,
          os,
          arch,
          formFactor,
          isMobile: formFactor === 'mobile' || formFactor === 'tablet',
          isDesktop: formFactor === 'desktop',
          detectionSource: 'client-hints'
        };
        return cachedPlatformInfo;
      } catch {
        // Algunos navegadores restringen Client Hints de alta entropía
      }
    }
  }

  cachedPlatformInfo = base;
  return cachedPlatformInfo;
}

export function resetCachedPlatformInfo(): void {
  cachedPlatformInfo = null;
}
