export type ClientRuntime = 'pwa' | 'mobile-browser' | 'desktop-browser';

export const ACCESS_TOKEN_STORAGE_KEY = 'farmbovi_access_token';
export const LEGACY_ACCESS_TOKEN_STORAGE_KEY = 'auth_token';
export const REFRESH_TOKEN_STORAGE_KEY = 'farmbovi_refresh_token';

let inMemoryToken: string | null = null;
let inMemoryRefreshToken: string | null = null;

/**
 * Detecta si la aplicación corre como PWA instalada (`display-mode: standalone`).
 */
export function isInstalledPwaRuntime(): boolean {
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

/**
 * Clasifica el entorno actual de ejecución web/PWA mediante detección de capacidades:
 * - PWA instalada: detección por media query `display-mode: standalone`.
 * - Navegador móvil vs escritorio: Client Hints (`userAgentData.mobile`) o puntero táctil/viewport.
 */
export function detectClientRuntime(): ClientRuntime {
  if (isInstalledPwaRuntime()) return 'pwa';
  if (typeof navigator !== 'undefined') {
    const uaData = (navigator as Navigator & { userAgentData?: { mobile?: boolean } })
      .userAgentData;
    if (typeof uaData?.mobile === 'boolean') {
      return uaData.mobile ? 'mobile-browser' : 'desktop-browser';
    }
  }
  if (typeof window !== 'undefined') {
    const coarsePointer =
      typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    const narrowViewport = window.innerWidth > 0 && window.innerWidth < 768;
    const hasTouch = typeof navigator !== 'undefined' && (navigator.maxTouchPoints ?? 0) > 0;
    if (coarsePointer || (narrowViewport && hasTouch)) {
      return 'mobile-browser';
    }
  }
  return 'desktop-browser';
}

/**
 * En Web/PWA se utiliza `'include'` para mantener continuidad con la cookie HttpOnly
 * del backend en el mismo origen, complementada por `Authorization: Bearer`.
 */
export function getApiCredentialsMode(): RequestCredentials {
  return 'include';
}

/**
 * Decodifica únicamente el claim `exp` de un JWT en formato estándar `header.payload.signature`
 * para detección temprana de expiración en cliente. Nunca se usa para decisiones de autorización.
 */
export function parseJwtExpirationMs(token: string | null | undefined): number | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    if (typeof atob !== 'function') return null;
    const json = atob(padded);
    const payload = JSON.parse(json) as { exp?: unknown };
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Determina si un token o su fecha `expiraEn` se encuentra vencido.
 */
export function isTokenOrExpiryExpired(
  token: string | null | undefined,
  expiraEn?: string | null,
  skewMs = 0
): boolean {
  const now = Date.now() + skewMs;
  const jwtExpMs = parseJwtExpirationMs(token);
  if (jwtExpMs !== null && jwtExpMs <= now) {
    return true;
  }
  if (expiraEn) {
    const metaExpMs = Date.parse(expiraEn);
    if (!Number.isNaN(metaExpMs) && metaExpMs <= now) {
      return true;
    }
  }
  return false;
}

/**
 * Almacén centralizado del token de acceso JWT en memoria + `sessionStorage` para la PWA.
 * Política de seguridad:
 * - Jamás guarda tokens en `localStorage` ni en `IndexedDB`.
 * - Jamás guarda contraseñas.
 */
export const AuthTokenStore = {
  getAccessToken(): string | null {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      try {
        const stored =
          window.sessionStorage.getItem(ACCESS_TOKEN_STORAGE_KEY) ||
          window.sessionStorage.getItem(LEGACY_ACCESS_TOKEN_STORAGE_KEY);
        if (stored) {
          inMemoryToken = stored;
          return stored;
        }
        inMemoryToken = null;
        return null;
      } catch {
        // Fallback a memoria si sessionStorage está restringido
      }
    }

    return inMemoryToken;
  },

  setAccessToken(token: string | null): void {
    const clean = token && token.trim().length > 0 ? token.trim() : null;
    inMemoryToken = clean;

    if (typeof window !== 'undefined' && window.sessionStorage) {
      try {
        if (clean) {
          window.sessionStorage.setItem(ACCESS_TOKEN_STORAGE_KEY, clean);
        } else {
          window.sessionStorage.removeItem(ACCESS_TOKEN_STORAGE_KEY);
          window.sessionStorage.removeItem(LEGACY_ACCESS_TOKEN_STORAGE_KEY);
        }
      } catch {
        // Ignorar si sessionStorage no está disponible; se conserva en memoria
      }
    }
  },

  clearAccessToken(): void {
    this.setAccessToken(null);
  },

  getRefreshToken(): string | null {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      try {
        const stored = window.sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY);
        if (stored) {
          inMemoryRefreshToken = stored;
          return stored;
        }
        inMemoryRefreshToken = null;
        return null;
      } catch {
        // Fallback a memoria si sessionStorage está restringido
      }
    }
    return inMemoryRefreshToken;
  },

  setRefreshToken(token: string | null): void {
    const clean = token && token.trim().length > 0 ? token.trim() : null;
    inMemoryRefreshToken = clean;

    if (typeof window !== 'undefined' && window.sessionStorage) {
      try {
        if (clean) {
          window.sessionStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, clean);
        } else {
          window.sessionStorage.removeItem(REFRESH_TOKEN_STORAGE_KEY);
        }
      } catch {
        // Ignorar si sessionStorage no está disponible
      }
    }
  },

  clearRefreshToken(): void {
    this.setRefreshToken(null);
  },

  clearAllTokens(): void {
    this.setAccessToken(null);
    this.setRefreshToken(null);
  },

  hasValidAccessToken(): boolean {
    const token = this.getAccessToken();
    if (!token) return false;
    return !isTokenOrExpiryExpired(token);
  }
};
