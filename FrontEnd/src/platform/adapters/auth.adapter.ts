import { AuthTokenStore, getApiCredentialsMode } from '../../lib/auth-storage';
import type { AuthPlatformAdapter } from '../types';

/**
 * Adaptador de autenticación Web/PWA:
 * Bearer en memoria/sessionStorage + continuidad por cookie HttpOnly (`credentials: 'include'`).
 * El servidor .NET 10 y JWT son la única autoridad de autenticación.
 */
export function createAuthPlatformAdapter(): AuthPlatformAdapter {
  return {
    mode: 'bearer-and-cookie-web',

    async initialize(): Promise<void> {
      // Sin estado nativo adicional requerido en entorno Web/PWA.
    },

    getCredentialsMode(): RequestCredentials {
      return getApiCredentialsMode();
    },

    async hydrateStoredToken(): Promise<string | null> {
      return AuthTokenStore.getAccessToken();
    },

    async persistToken(token: string | null): Promise<void> {
      AuthTokenStore.setAccessToken(token);
    },

    async clearToken(): Promise<void> {
      AuthTokenStore.clearAccessToken();
    }
  };
}
