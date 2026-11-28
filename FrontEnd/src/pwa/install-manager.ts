export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[];
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
}

export type PwaInstallStatus =
  | 'installed'
  | 'prompt-available'
  | 'ios-safari-manual'
  | 'manual-browser'
  | 'insecure-context';

export type BrowserFamilyHint =
  | 'chromium'
  | 'safari-ios'
  | 'safari-macos'
  | 'firefox'
  | 'samsung'
  | 'other';

export interface PwaInstallSnapshot {
  status: PwaInstallStatus;
  isInstalled: boolean;
  canPrompt: boolean;
  isIOS: boolean;
  isSecureContext: boolean;
  browserFamily: BrowserFamilyHint;
  lastOutcome: 'accepted' | 'dismissed' | null;
}

type Listener = () => void;

const listeners = new Set<Listener>();
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let initialized = false;
let lastOutcome: 'accepted' | 'dismissed' | null = null;

function checkIsStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const mq = typeof window.matchMedia === 'function';
  const displayStandalone =
    mq &&
    (window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: window-controls-overlay)').matches ||
      window.matchMedia('(display-mode: minimal-ui)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches);
  const iosStandalone =
    typeof navigator !== 'undefined' &&
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  return Boolean(displayStandalone || iosStandalone);
}

function detectIsIosLike(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = (navigator.userAgent || '').toLowerCase();
  const isClassicIos = /iphone|ipad|ipod/.test(ua);
  // iPadOS 13+ se identifica como Macintosh pero posee pantalla multitáctil
  const isIpadOs =
    /macintosh/.test(ua) && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1;
  return isClassicIos || isIpadOs;
}

function detectBrowserFamily(isIOS: boolean): BrowserFamilyHint {
  if (typeof navigator === 'undefined') return 'other';
  const ua = (navigator.userAgent || '').toLowerCase();
  if (isIOS) return 'safari-ios';
  if (ua.includes('samsungbrowser')) return 'samsung';
  if (ua.includes('firefox') || ua.includes('fxios')) return 'firefox';
  if (ua.includes('edg/') || ua.includes('chrome') || ua.includes('chromium') || ua.includes('crios')) {
    return 'chromium';
  }
  if (ua.includes('safari') && ua.includes('mac')) return 'safari-macos';
  return 'other';
}

function computeSnapshot(): PwaInstallSnapshot {
  const isInstalled = checkIsStandalone();
  const isIOS = detectIsIosLike();
  const isSecureContext =
    typeof window === 'undefined' ? true : Boolean(window.isSecureContext);
  const browserFamily = detectBrowserFamily(isIOS);
  const canPrompt = Boolean(deferredPrompt && !isInstalled);

  let status: PwaInstallStatus;
  if (isInstalled) {
    status = 'installed';
  } else if (!isSecureContext) {
    status = 'insecure-context';
  } else if (canPrompt) {
    status = 'prompt-available';
  } else if (isIOS) {
    status = 'ios-safari-manual';
  } else {
    status = 'manual-browser';
  }

  return {
    status,
    isInstalled,
    canPrompt,
    isIOS,
    isSecureContext,
    browserFamily,
    lastOutcome
  };
}

let currentSnapshot: PwaInstallSnapshot = computeSnapshot();

function refreshAndNotify(): void {
  const next = computeSnapshot();
  const changed =
    next.status !== currentSnapshot.status ||
    next.isInstalled !== currentSnapshot.isInstalled ||
    next.canPrompt !== currentSnapshot.canPrompt ||
    next.isIOS !== currentSnapshot.isIOS ||
    next.isSecureContext !== currentSnapshot.isSecureContext ||
    next.browserFamily !== currentSnapshot.browserFamily ||
    next.lastOutcome !== currentSnapshot.lastOutcome;

  if (!changed) return;
  currentSnapshot = next;
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      console.error('Error en suscriptor de instalación PWA:', err);
    }
  }
}

export const PwaInstallManager = {
  init(): void {
    if (initialized || typeof window === 'undefined') return;
    initialized = true;

    window.addEventListener('beforeinstallprompt', (event: Event) => {
      event.preventDefault();
      deferredPrompt = event as BeforeInstallPromptEvent;
      refreshAndNotify();
    });

    window.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      lastOutcome = 'accepted';
      refreshAndNotify();
    });

    if (typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(display-mode: standalone)');
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', () => refreshAndNotify());
      }
    }

    refreshAndNotify();
  },

  subscribe(listener: Listener): () => void {
    this.init();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  getSnapshot(): PwaInstallSnapshot {
    return currentSnapshot;
  },

  async promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    if (!deferredPrompt) {
      return 'unavailable';
    }
    const promptEvent = deferredPrompt;
    await promptEvent.prompt();
    const { outcome } = await promptEvent.userChoice;
    lastOutcome = outcome;
    if (outcome === 'accepted') {
      deferredPrompt = null;
    }
    refreshAndNotify();
    return outcome;
  },

  __setDeferredPromptForTests(event: BeforeInstallPromptEvent | null): void {
    deferredPrompt = event;
    refreshAndNotify();
  },

  __resetForTests(): void {
    deferredPrompt = null;
    lastOutcome = null;
    currentSnapshot = computeSnapshot();
    for (const listener of listeners) {
      listener();
    }
  }
};
