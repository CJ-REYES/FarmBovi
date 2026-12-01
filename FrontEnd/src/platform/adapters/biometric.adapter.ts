import { checkWebAuthnSupport } from '../../lib/security/webauthn-local';
import type { BiometricAdapter, BiometricAuthResult, BiometricAvailability } from '../types';

/**
 * Adaptador de autenticación biométrica / Passkey para PWA basado en WebAuthn estándar.
 */
class WebPasskeyBiometricAdapter implements BiometricAdapter {
  async checkAvailability(): Promise<BiometricAvailability> {
    const support = await checkWebAuthnSupport();
    if (!support.supported) {
      return {
        available: false,
        biometryType: 'none',
        reason: support.reason ?? 'WebAuthn / Passkeys no disponible en este navegador.'
      };
    }

    return {
      available: support.platformAuthenticatorAvailable,
      biometryType: support.platformAuthenticatorAvailable ? 'platform-webauthn' : 'none',
      reason: support.reason ?? undefined
    };
  }

  async authenticate(): Promise<BiometricAuthResult> {
    const support = await checkWebAuthnSupport();
    if (!support.supported) {
      return {
        authenticated: false,
        error: support.reason ?? 'WebAuthn no está disponible en este navegador.'
      };
    }
    return {
      authenticated: false,
      error:
        'Utiliza OfflineUnlockService.unlockWithPasskey() para ejecutar una verificación criptográfica WebAuthn completa.'
    };
  }
}

export function createBiometricAdapter(): BiometricAdapter {
  return new WebPasskeyBiometricAdapter();
}
