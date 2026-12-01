import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../lib/database/db';
import {
  bytesToBase64Url,
  decryptPrivatePayload,
  encryptPrivatePayload,
  generateAccountDataKey,
  sha256Bytes,
  unwrapDataKeyWithPin,
  utf8ToBytes,
  wrapDataKeyWithPin
} from '../lib/security/local-crypto';
import { securityVaultDb } from '../lib/security/pwa-vault.db';
import { COSE_ALG_ES256 } from '../lib/security/webauthn-local';
import { AuthService } from './auth.service';
import { OfflineUnlockService, buildOfflineLocalSession } from './offline-unlock.service';
import type { AuthSession } from '../types/auth';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const RANCH_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeOnlineSession(overrides: Partial<AuthSession> = {}): AuthSession {
  return {
    token: 'header.payload.signature',
    expiraEn: new Date(Date.now() + 3_600_000).toISOString(),
    idUsuario: USER_ID,
    nombre: 'Productor Ganadero',
    correo: 'productor@ganabivi.mx',
    ranchos: [{ idRancho: RANCH_ID, nombre: 'Rancho La Palma', rol: 'Admin' }],
    fotoPerfilUrl: null,
    authMode: 'bearer',
    ...overrides
  };
}

function buildAuthenticatorData(rpIdHash: Uint8Array, flags: number, signCount: number): Uint8Array {
  const buf = new Uint8Array(37);
  buf.set(rpIdHash, 0);
  buf[32] = flags;
  new DataView(buf.buffer).setUint32(33, signCount, false);
  return buf;
}

describe('Seguridad de Autenticación Local Offline PWA (WebAuthn Passkeys + PIN PBKDF2 + AES-256-GCM)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    AuthService.logout({ skipServerCall: true });
    await OfflineUnlockService.__resetForTests();
    // Usar iteraciones reducidas solo en tests unitarios para velocidad, manteniendo el algoritmo PBKDF2-HMAC-SHA256 real
    OfflineUnlockService.__setPbkdf2IterationsForTests(5_000);
    DatabaseManager.activateForUser(USER_ID);
  });

  afterEach(async () => {
    await OfflineUnlockService.__resetForTests();
    DatabaseManager.resetToDefaultDatabase();
  });

  it('1. Cifra DEK con PBKDF2-HMAC-SHA256 + salt único y cifra datos con AES-256-GCM + nonce único por operación', async () => {
    const dek = await generateAccountDataKey();
    const env1 = await wrapDataKeyWithPin(dek, '482917', USER_ID, 1, 5_000);
    const env2 = await wrapDataKeyWithPin(dek, '482917', USER_ID, 1, 5_000);

    // Cada envoltura genera salt e IV criptográficos distintos
    expect(env1.saltB64).not.toBe(env2.saltB64);
    expect(env1.ivB64).not.toBe(env2.ivB64);
    expect(env1.wrappedKeyB64).not.toBe(env2.wrappedKeyB64);

    // PIN correcto desenvuelve la DEK; PIN incorrecto falla criptográficamente en AES-GCM
    const unwrapped = await unwrapDataKeyWithPin(env1, '482917', USER_ID);
    await expect(unwrapDataKeyWithPin(env1, '999999', USER_ID)).rejects.toThrow();

    // Nonce único por operación de cifrado y descifrado íntegro con AAD
    const enc1 = await encryptPrivatePayload(unwrapped, { rancho: 'El Encino' }, USER_ID, 1);
    const enc2 = await encryptPrivatePayload(unwrapped, { rancho: 'El Encino' }, USER_ID, 1);
    expect(enc1.ivB64).not.toBe(enc2.ivB64);
    expect(enc1.ciphertextB64).not.toBe(enc2.ciphertextB64);

    const dec = await decryptPrivatePayload<{ rancho: string }>(unwrapped, enc1, USER_ID);
    expect(dec.rancho).toBe('El Encino');

    // AAD impide descifrar el registro bajo otra cuenta
    await expect(decryptPrivatePayload(unwrapped, enc1, 'other-user-id')).rejects.toThrow();
  });

  it('2. Impide configurar acceso offline sin sesión online previa y jamás guarda el PIN en texto plano ni en localStorage', async () => {
    const offlineOnlySession = makeOnlineSession({ authMode: 'offline-local', token: '' });
    await expect(
      OfflineUnlockService.enrollPinForOnlineSession(offlineOnlySession, '482917')
    ).rejects.toThrow(/autenticación online exitosa/i);

    // Rechaza PIN débil (menor a 6 dígitos o repetitivo)
    const online = makeOnlineSession();
    await expect(OfflineUnlockService.enrollPinForOnlineSession(online, '12345')).rejects.toThrow(
      /6 y 12 dígitos/i
    );
    await expect(OfflineUnlockService.enrollPinForOnlineSession(online, '111111')).rejects.toThrow(
      /repetir el mismo dígito/i
    );

    const summary = await OfflineUnlockService.enrollPinForOnlineSession(online, '482917', {
      offlineTtlHours: 72
    });
    expect(summary.userId).toBe(USER_ID);
    expect(summary.keyVersion).toBe(1);

    // Verificar que nada sensible quedó en localStorage y el PIN no está en IndexedDB
    expect(window.localStorage.length).toBe(0);
    const stored = await securityVaultDb.accounts.get(USER_ID);
    expect(stored).toBeDefined();
    expect(JSON.stringify(stored)).not.toContain('482917');
    expect(JSON.stringify(stored?.encryptedPrivatePayload)).not.toContain('Rancho La Palma');
  });

  it('3. Desbloqueo offline con PIN descifra datos locales, nunca genera JWT, y aplica retraso progresivo persistido en IndexedDB', async () => {
    const online = makeOnlineSession();
    await OfflineUnlockService.enrollPinForOnlineSession(online, '739154', {
      offlineTtlHours: 48
    });
    await OfflineUnlockService.lockSession(USER_ID);

    // 3 intentos fallidos disparan cooldown progresivo persistido en IndexedDB (15s)
    const fail1 = await OfflineUnlockService.unlockWithPin('000111', USER_ID);
    expect(fail1.unlocked).toBe(false);
    expect(fail1.errorCode).toBe('INVALID_PIN');

    const fail2 = await OfflineUnlockService.unlockWithPin('000222', USER_ID);
    expect(fail2.unlocked).toBe(false);

    const fail3 = await OfflineUnlockService.unlockWithPin('000333', USER_ID);
    expect(fail3.unlocked).toBe(false);
    expect(fail3.retryAfterSeconds).toBe(15);

    // Limpiar localStorage NO omite el bloqueo porque vive en IndexedDB
    window.localStorage.clear();
    const blocked = await OfflineUnlockService.unlockWithPin('739154', USER_ID);
    expect(blocked.unlocked).toBe(false);
    expect(blocked.errorCode).toBe('TEMPORARILY_LOCKED');

    // Simular vencimiento del cooldown y desbloquear con PIN correcto
    await securityVaultDb.accounts.update(USER_ID, { lockoutUntilMs: Date.now() - 1000 });
    const ok = await OfflineUnlockService.unlockWithPin('739154', USER_ID);
    expect(ok.unlocked).toBe(true);
    expect(ok.account?.authorizedRanches).toHaveLength(1);
    expect(ok.account?.authorizedRanches[0].nombre).toBe('Rancho La Palma');

    // La sesión offline JAMÁS emite un JWT
    const localSession = buildOfflineLocalSession(ok.account!);
    expect(localSession.authMode).toBe('offline-local');
    expect(localSession.token).toBe('');
  });

  it('4. Soporta rotación de clave AES-256-GCM manteniendo acceso con el PIN actual', async () => {
    const online = makeOnlineSession();
    await OfflineUnlockService.enrollPinForOnlineSession(online, '518294');
    const rotated = await OfflineUnlockService.rotateDataKey(USER_ID, '518294');
    expect(rotated.keyVersion).toBe(2);

    await OfflineUnlockService.lockSession(USER_ID);
    const unlocked = await OfflineUnlockService.unlockWithPin('518294', USER_ID);
    expect(unlocked.unlocked).toBe(true);
    expect(unlocked.account?.keyVersion).toBe(2);
    expect(unlocked.account?.authorizedRanches[0].nombre).toBe('Rancho La Palma');
  });

  it.each([true, false])('5. Verifica WebAuthn con PRF=%s y exige PIN cuando la firma carece de clave', async (hasPrf) => {
    // Generar par real de claves ECDSA P-256 mediante Web Crypto API
    const keyPair = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const spkiBuffer = await globalThis.crypto.subtle.exportKey('spki', keyPair.publicKey);
    const credRawId = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]).buffer;
    const rpId = window.location.hostname || 'localhost';
    const origin = window.location.origin;
    const rpIdHash = await sha256Bytes(utf8ToBytes(rpId));
    const prfResult = new Uint8Array(32).fill(7);
    const clientExtensions = () => hasPrf ? { prf: { enabled: true, results: { first: prfResult.slice().buffer } } } : {};

    // Habilitar contexto seguro + PublicKeyCredential + mock de autenticador con firma criptográfica REAL
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      value: {
        isUserVerifyingPlatformAuthenticatorAvailable: vi.fn().mockResolvedValue(true)
      }
    });

    let tamperNextSignature = false;
    let currentSignCount = 1;

    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        create: vi.fn(async (opts: CredentialCreationOptions) => {
          const pk = opts.publicKey!;
          const challengeB64Url = bytesToBase64Url(new Uint8Array(pk.challenge as ArrayBuffer));
          const clientDataJSON = utf8ToBytes(
            JSON.stringify({
              type: 'webauthn.create',
              challenge: challengeB64Url,
              origin
            })
          ).buffer;
          const authData = buildAuthenticatorData(rpIdHash, 0x05 /* UP + UV */, currentSignCount);

          return {
            type: 'public-key',
            rawId: credRawId,
            response: {
              clientDataJSON,
              getAuthenticatorData: () => authData.buffer,
              getPublicKey: () => spkiBuffer,
              getPublicKeyAlgorithm: () => COSE_ALG_ES256,
              getTransports: () => ['internal']
            },
            getClientExtensionResults: clientExtensions
          };
        }),
        get: vi.fn(async (opts: CredentialRequestOptions) => {
          const pk = opts.publicKey!;
          const challengeB64Url = bytesToBase64Url(new Uint8Array(pk.challenge as ArrayBuffer));
          const clientDataBytes = utf8ToBytes(
            JSON.stringify({
              type: 'webauthn.get',
              challenge: challengeB64Url,
              origin
            })
          );
          currentSignCount += 1;
          const authData = buildAuthenticatorData(rpIdHash, 0x05 /* UP + UV */, currentSignCount);
          const clientDataHash = await sha256Bytes(clientDataBytes);
          const signedPayload = new Uint8Array(authData.length + clientDataHash.length);
          signedPayload.set(authData, 0);
          signedPayload.set(clientDataHash, authData.length);

          const sigBuf = await globalThis.crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            keyPair.privateKey,
            signedPayload
          );
          const sigBytes = new Uint8Array(sigBuf);
          if (tamperNextSignature) {
            sigBytes[0] ^= 0xff;
          }

          return {
            type: 'public-key',
            rawId: credRawId,
            response: {
              clientDataJSON: clientDataBytes.buffer,
              authenticatorData: authData.buffer,
              signature: sigBytes.buffer
            },
            getClientExtensionResults: clientExtensions
          };
        })
      }
    });

    const online = makeOnlineSession();
    await OfflineUnlockService.enrollPinForOnlineSession(online, '628391');
    const withPasskey = await OfflineUnlockService.enablePasskey(USER_ID, online);
    expect(withPasskey.passkeyEnabled).toBe(true);
    expect(withPasskey.passkeyPrfBacked).toBe(hasPrf);
    const stored = (await securityVaultDb.accounts.get(USER_ID))!;
    expect(stored.passkeyFallbackSnapshot).toBeNull();
    if (!hasPrf) {
      await securityVaultDb.accounts.update(USER_ID, {
        passkeyFallbackSnapshot: {
          userId: USER_ID, correo: online.correo, nombre: 'Respaldo histórico', fotoPerfilUrl: null,
          authorizedRanches: [{ idRancho: RANCH_ID, nombre: 'Rancho de respaldo', rol: 'Admin' }],
          configuracionJson: null
        }
      });
    }

    // Bloquear y desbloquear offline con firma criptográfica válida
    await OfflineUnlockService.lockSession(USER_ID);
    const unlocked = await OfflineUnlockService.unlockWithPasskey(USER_ID);
    expect(unlocked.unlocked).toBe(hasPrf);
    if (hasPrf) {
      expect(unlocked.account?.authorizedRanches[0].nombre).toBe('Rancho La Palma');
    } else {
      expect(unlocked.errorCode).toBe('PIN_REQUIRED_FOR_DECRYPT');
      expect(DatabaseManager.isLocked()).toBe(true);
      expect(OfflineUnlockService.getActiveDataKey(USER_ID)).toBeNull();
      const withPin = await OfflineUnlockService.unlockWithPin('628391', USER_ID);
      expect(withPin.unlocked).toBe(true);
      expect(withPin.account?.authorizedRanches[0].nombre).toBe('Rancho La Palma');
    }

    // Bloquear e intentar con firma alterada -> debe ser rechazada por crypto.subtle.verify
    await OfflineUnlockService.lockSession(USER_ID);
    tamperNextSignature = true;
    const tampered = await OfflineUnlockService.unlockWithPasskey(USER_ID);
    expect(tampered.unlocked).toBe(false);
    expect(tampered.errorCode).toBe('WEBAUTHN_INVALID_SIGNATURE');
  });

  it('conserva el vencimiento del perfil cifrado si la sesión online no dispone de la clave de datos', async () => {
    const online = makeOnlineSession();
    await OfflineUnlockService.enrollPinForOnlineSession(online, '628391');
    const before = (await securityVaultDb.accounts.get(USER_ID))!;
    OfflineUnlockService.clearUnlockedAccountData();
    await OfflineUnlockService.refreshOnlineAuthorization({ ...online, ranchos: [] });
    const after = (await securityVaultDb.accounts.get(USER_ID))!;
    expect(after.offlineExpiresAtUtc).toBe(before.offlineExpiresAtUtc);
    expect(after.encryptedPrivatePayload).toEqual(before.encryptedPrivatePayload);
    expect(after.passkeyFallbackSnapshot).toBeNull();
  });

  it('6. Detecta caducidad offline y retroceso del reloj exigiendo revalidación online', async () => {
    const online = makeOnlineSession();
    await OfflineUnlockService.enrollPinForOnlineSession(online, '847261', {
      offlineTtlHours: 24
    });
    await OfflineUnlockService.lockSession(USER_ID);

    // Simular caducidad vencida
    await securityVaultDb.accounts.update(USER_ID, {
      offlineExpiresAtUtc: new Date(Date.now() - 60_000).toISOString()
    });
    const expired = await OfflineUnlockService.unlockWithPin('847261', USER_ID);
    expect(expired.unlocked).toBe(false);
    expect(expired.requiresOnlineRevalidation).toBe(true);

    // Restaurar vigencia pero simular retroceso de reloj (2 horas hacia atrás)
    await securityVaultDb.accounts.update(USER_ID, {
      offlineExpiresAtUtc: new Date(Date.now() + 86_400_000).toISOString(),
      lastMonotonicClockMs: Date.now() + 2 * 3_600_000,
      localSessionState: 'enrolled_locked',
      revocationReason: null
    });
    const clockTampered = await OfflineUnlockService.unlockWithPin('847261', USER_ID);
    expect(clockTampered.unlocked).toBe(false);
    expect(clockTampered.errorCode).toBe('CLOCK_TAMPERED');
    expect(clockTampered.requiresOnlineRevalidation).toBe(true);
  });
});
