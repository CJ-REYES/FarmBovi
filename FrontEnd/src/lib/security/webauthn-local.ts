import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  bytesToUtf8,
  randomBytes,
  sha256Bytes,
  timingSafeEqual,
  utf8ToBytes
} from './local-crypto';

/**
 * Implementación estándar WebAuthn / Passkeys para desbloqueo local offline en PWA.
 *
 * Garantías:
 * - Jamás extrae ni almacena claves privadas del autenticador.
 * - Almacena únicamente `credentialId`, clave pública SPKI, `rpId`, `origin`, `signCount` y metadatos.
 * - Genera desafíos criptográficos nuevos y aleatorios de 32 bytes mediante Web Crypto.
 * - Valida `clientDataJSON` (`type`, `challenge`, `origin`) y `authenticatorData` (`rpIdHash`, flags `UP`/`UV`, `signCount`).
 * - Verifica criptográficamente las firmas (ES256 P-256 y RS256) mediante `crypto.subtle.verify`.
 * - No sustituye la autenticación JWT del backend.
 */

export const COSE_ALG_ES256 = -7;
export const COSE_ALG_RS256 = -257;

export interface WebAuthnSupportStatus {
  supported: boolean;
  platformAuthenticatorAvailable: boolean;
  isSecureContext: boolean;
  reason: string | null;
  platformLabel: string;
}

export interface StoredPasskeyCredential {
  credentialIdB64Url: string;
  publicKeySpkiB64: string;
  algorithm: number;
  rpId: string;
  origin: string;
  userVerifiedAtRegistration: boolean;
  signCount: number;
  transports: string[];
  prfSupported: boolean;
  registeredAtUtc: string;
  lastVerifiedAtUtc: string | null;
}

export interface PasskeyRegistrationResult {
  credential: StoredPasskeyCredential;
  prfOutput: Uint8Array | null;
  prfSalt: Uint8Array | null;
}

export interface PasskeyVerificationResult {
  verified: boolean;
  userVerified: boolean;
  newSignCount: number;
  prfOutput: Uint8Array | null;
  errorCode: string | null;
  message: string;
}

interface ParsedClientData {
  type?: string;
  challenge?: string;
  origin?: string;
}

interface ParsedAuthenticatorData {
  rpIdHash: Uint8Array;
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  signCount: number;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function resolveCurrentRpId(): string {
  if (typeof window === 'undefined') return 'localhost';
  return window.location.hostname || 'localhost';
}

export function resolveCurrentOrigin(): string {
  if (typeof window === 'undefined') return 'https://localhost';
  return window.location.origin;
}

function detectAuthenticatorLabel(): string {
  if (typeof navigator === 'undefined') return 'Passkey del dispositivo';
  const ua = (navigator.userAgent || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'Face ID / Touch ID (Passkey)';
  if (/mac os x|macintosh/.test(ua)) return 'Touch ID / Passkey de macOS';
  if (/android/.test(ua)) return 'Huella / Biometría Android (Passkey)';
  if (/windows/.test(ua)) return 'Windows Hello / Passkey';
  return 'Passkey / Autenticador WebAuthn';
}

export async function checkWebAuthnSupport(): Promise<WebAuthnSupportStatus> {
  const platformLabel = detectAuthenticatorLabel();
  if (typeof window === 'undefined') {
    return {
      supported: false,
      platformAuthenticatorAvailable: false,
      isSecureContext: false,
      reason: 'WebAuthn requiere un entorno de navegador.',
      platformLabel
    };
  }

  const secure = Boolean(window.isSecureContext);
  if (!secure) {
    return {
      supported: false,
      platformAuthenticatorAvailable: false,
      isSecureContext: false,
      reason:
        'WebAuthn / Passkeys requiere HTTPS (o localhost). En HTTP por IP local solo está disponible el PIN local.',
      platformLabel
    };
  }

  const hostname = window.location.hostname;
  if (/^\d+(?:\.\d+){3}$/.test(hostname) || hostname.startsWith('[')) {
    return {
      supported: false,
      platformAuthenticatorAvailable: false,
      isSecureContext: true,
      reason: 'WebAuthn requiere un dominio HTTPS o localhost. Para acceder mediante una dirección IP, usa el PIN local.',
      platformLabel
    };
  }

  const hasApi =
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.credentials) &&
    typeof navigator.credentials.create === 'function' &&
    typeof navigator.credentials.get === 'function';

  if (!hasApi) {
    return {
      supported: false,
      platformAuthenticatorAvailable: false,
      isSecureContext: true,
      reason: 'Este navegador no expone la API WebAuthn (PublicKeyCredential).',
      platformLabel
    };
  }

  let platformAvailable = false;
  try {
    if (typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
      platformAvailable =
        await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    }
  } catch {
    platformAvailable = false;
  }

  return {
    supported: true,
    platformAuthenticatorAvailable: platformAvailable,
    isSecureContext: true,
    reason: platformAvailable
      ? null
      : 'No se detectó autenticador biométrico integrado en este equipo; puedes usar una llave de seguridad WebAuthn o el PIN local.',
    platformLabel
  };
}

export function parseAuthenticatorData(raw: Uint8Array): ParsedAuthenticatorData {
  if (raw.byteLength < 37) {
    throw new Error('authenticatorData inválido: longitud menor a 37 bytes.');
  }
  const rpIdHash = raw.slice(0, 32);
  const flags = raw[32];
  const view = new DataView(raw.buffer, raw.byteOffset + 33, 4);
  const signCount = view.getUint32(0, false);

  return {
    rpIdHash,
    flags,
    userPresent: (flags & 0x01) !== 0,
    userVerified: (flags & 0x04) !== 0,
    signCount
  };
}

/**
 * Convierte una firma ECDSA en formato ASN.1 DER (emitida por WebAuthn para ES256)
 * al formato IEEE P1363 (r || s de 64 bytes) exigido por `crypto.subtle.verify`.
 */
export function derSignatureToP1363(der: Uint8Array, coordinateBytes = 32): Uint8Array {
  if (der.length === coordinateBytes * 2) {
    return der;
  }
  let offset = 0;
  if (der[offset++] !== 0x30) {
    throw new Error('Firma ECDSA DER inválida: falta secuencia 0x30.');
  }
  let seqLen = der[offset++];
  if (seqLen & 0x80) {
    const lenBytes = seqLen & 0x7f;
    seqLen = 0;
    for (let i = 0; i < lenBytes; i++) {
      seqLen = (seqLen << 8) | der[offset++];
    }
  }

  const readInt = (): Uint8Array => {
    if (der[offset++] !== 0x02) {
      throw new Error('Firma ECDSA DER inválida: falta entero 0x02.');
    }
    const len = der[offset++];
    const rawInt = der.slice(offset, offset + len);
    offset += len;

    // Eliminar cero inicial de signo si existe
    let start = 0;
    while (start < rawInt.length - 1 && rawInt[start] === 0x00) {
      start++;
    }
    const trimmed = rawInt.slice(start);
    if (trimmed.length > coordinateBytes) {
      throw new Error('Coordenada ECDSA excede el tamaño esperado para P-256.');
    }
    const padded = new Uint8Array(coordinateBytes);
    padded.set(trimmed, coordinateBytes - trimmed.length);
    return padded;
  };

  const r = readInt();
  const s = readInt();
  const result = new Uint8Array(coordinateBytes * 2);
  result.set(r, 0);
  result.set(s, coordinateBytes);
  return result;
}

function getCryptoAlgorithmForCose(alg: number): EcKeyImportParams | RsaHashedImportParams {
  if (alg === COSE_ALG_ES256) {
    return { name: 'ECDSA', namedCurve: 'P-256' };
  }
  if (alg === COSE_ALG_RS256) {
    return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  }
  throw new Error(`Algoritmo WebAuthn no soportado localmente (COSE alg=${alg}).`);
}

async function importStoredPublicKey(spkiBytes: Uint8Array, alg: number): Promise<CryptoKey> {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    throw new Error('Web Crypto API no disponible para verificar clave pública WebAuthn.');
  }
  return await globalThis.crypto.subtle.importKey(
    'spki',
    toArrayBuffer(spkiBytes),
    getCryptoAlgorithmForCose(alg),
    false,
    ['verify']
  );
}

function mapWebAuthnError(err: unknown): { code: string; message: string } {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : '';

  switch (name) {
    case 'NotAllowedError':
      return {
        code: 'WEBAUTHN_CANCELLED',
        message:
          'Operación cancelada o tiempo agotado en el autenticador. Puedes reintentar o usar tu PIN local.'
      };
    case 'AbortError':
      return {
        code: 'WEBAUTHN_ABORTED',
        message: 'La verificación con Passkey fue interrumpida.'
      };
    case 'InvalidStateError':
      return {
        code: 'WEBAUTHN_INVALID_STATE',
        message: 'Este autenticador ya tiene registrada una credencial para esta cuenta.'
      };
    case 'SecurityError':
      return {
        code: 'WEBAUTHN_SECURITY_ERROR',
        message:
          'El origen o dominio actual no es válido para WebAuthn. Verifica el acceso por HTTPS.'
      };
    case 'NotSupportedError':
      return {
        code: 'WEBAUTHN_NOT_SUPPORTED',
        message: 'El navegador o dispositivo no soporta el algoritmo de Passkey solicitado.'
      };
    default:
      return {
        code: 'WEBAUTHN_ERROR',
        message: msg || 'No se pudo completar la operación con el autenticador WebAuthn.'
      };
  }
}

function bufferSourceToUint8Array(source: BufferSource): Uint8Array {
  if (source instanceof ArrayBuffer) {
    return new Uint8Array(source);
  }
  return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
}

interface AttestationResponseWithHelpers {
  readonly clientDataJSON: ArrayBuffer;
  getPublicKey?: () => ArrayBuffer | null;
  getPublicKeyAlgorithm?: () => number;
  getAuthenticatorData?: () => ArrayBuffer;
  getTransports?: () => string[];
}

interface ClientExtensionResultsWithPrf {
  prf?: {
    enabled?: boolean;
    results?: {
      first?: BufferSource;
    };
  };
}

/**
 * Registra una Passkey / credencial WebAuthn vinculada a la cuenta local en este dispositivo.
 * Valida `clientDataJSON`, `origin`, `challenge`, `rpIdHash`, flags e importa la clave pública
 * en Web Crypto para garantizar que podrá verificarse localmente sin conexión.
 */
export async function registerLocalPasskey(params: {
  userId: string;
  correo: string;
  nombre: string;
  existingCredentialIds?: string[];
  enablePrf?: boolean;
}): Promise<PasskeyRegistrationResult> {
  const support = await checkWebAuthnSupport();
  if (!support.supported) {
    throw new Error(support.reason || 'WebAuthn no está disponible en este navegador.');
  }

  const rpId = resolveCurrentRpId();
  const origin = resolveCurrentOrigin();
  const challenge = randomBytes(32);
  const prfSalt = params.enablePrf === false ? null : randomBytes(32);

  const excludeCredentials: PublicKeyCredentialDescriptor[] = (
    params.existingCredentialIds ?? []
  ).map((id) => ({
    type: 'public-key',
    id: toArrayBuffer(base64UrlToBytes(id))
  }));

  const extensions: Record<string, unknown> = {};
  if (prfSalt) {
    extensions.prf = {
      eval: {
        first: toArrayBuffer(prfSalt)
      }
    };
  }

  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({
      publicKey: {
        rp: {
          id: rpId,
          name: 'GanaBivi'
        },
        user: {
          id: toArrayBuffer(utf8ToBytes(params.userId)),
          name: params.correo,
          displayName: params.nombre
        },
        challenge: toArrayBuffer(challenge),
        pubKeyCredParams: [
          { type: 'public-key', alg: COSE_ALG_ES256 },
          { type: 'public-key', alg: COSE_ALG_RS256 }
        ],
        timeout: 60_000,
        attestation: 'none',
        excludeCredentials,
        authenticatorSelection: {
          authenticatorAttachment: support.platformAuthenticatorAvailable ? 'platform' : undefined,
          userVerification: 'preferred',
          residentKey: 'preferred'
        },
        extensions: extensions as AuthenticationExtensionsClientInputs
      }
    });
  } catch (err) {
    const mapped = mapWebAuthnError(err);
    throw new Error(mapped.message, { cause: err });
  }

  if (!credential || credential.type !== 'public-key') {
    throw new Error('El autenticador no devolvió una credencial WebAuthn válida.');
  }

  const pkCred = credential as PublicKeyCredential;
  const response = pkCred.response as AttestationResponseWithHelpers;

  // 1. Validar clientDataJSON (type, challenge, origin)
  const clientDataBytes = new Uint8Array(response.clientDataJSON);
  const clientData = JSON.parse(bytesToUtf8(clientDataBytes)) as ParsedClientData;
  const expectedChallenge = bytesToBase64Url(challenge);

  if (clientData.type !== 'webauthn.create') {
    throw new Error('Respuesta WebAuthn inválida: tipo distinto a webauthn.create.');
  }
  if (clientData.challenge !== expectedChallenge) {
    throw new Error('El desafío criptográfico de registro WebAuthn no coincide.');
  }
  if (clientData.origin !== origin) {
    throw new Error(`El origen WebAuthn (${clientData.origin}) no coincide con ${origin}.`);
  }

  // 2. Validar authenticatorData (rpIdHash y flag UP)
  const authDataBuffer =
    typeof response.getAuthenticatorData === 'function'
      ? response.getAuthenticatorData()
      : null;
  if (!authDataBuffer) {
    throw new Error(
      'Este navegador no expone getAuthenticatorData() para verificación local de WebAuthn. Utiliza el PIN local.'
    );
  }
  const authData = parseAuthenticatorData(new Uint8Array(authDataBuffer));
  const expectedRpIdHash = await sha256Bytes(utf8ToBytes(rpId));
  if (!timingSafeEqual(authData.rpIdHash, expectedRpIdHash)) {
    throw new Error('El hash de RP ID en authenticatorData no coincide con el dominio actual.');
  }
  if (!authData.userPresent) {
    throw new Error('El autenticador no confirmó presencia del usuario durante el registro.');
  }

  // 3. Extraer y validar clave pública SPKI (nunca clave privada)
  const publicKeyBuffer =
    typeof response.getPublicKey === 'function' ? response.getPublicKey() : null;
  const algorithm =
    typeof response.getPublicKeyAlgorithm === 'function'
      ? response.getPublicKeyAlgorithm()
      : COSE_ALG_ES256;

  if (!publicKeyBuffer) {
    throw new Error(
      'Este navegador no expone la clave pública SPKI (getPublicKey) necesaria para verificar Passkeys sin conexión. Configura el PIN local.'
    );
  }

  const publicKeySpkiBytes = new Uint8Array(publicKeyBuffer);
  // Verificar inmediatamente que Web Crypto puede importar la clave pública
  await importStoredPublicKey(publicKeySpkiBytes, algorithm);

  const extResults = (
    typeof pkCred.getClientExtensionResults === 'function'
      ? pkCred.getClientExtensionResults()
      : {}
  ) as ClientExtensionResultsWithPrf;
  const prfRaw = extResults.prf?.results?.first;
  const prfOutput = prfRaw ? bufferSourceToUint8Array(prfRaw) : null;
  const prfSupported = Boolean(extResults.prf?.enabled || prfOutput);

  const transports =
    typeof response.getTransports === 'function' ? response.getTransports() : ['internal'];

  return {
    credential: {
      credentialIdB64Url: bytesToBase64Url(new Uint8Array(pkCred.rawId)),
      publicKeySpkiB64: bytesToBase64(publicKeySpkiBytes),
      algorithm,
      rpId,
      origin,
      userVerifiedAtRegistration: authData.userVerified,
      signCount: authData.signCount,
      transports,
      prfSupported,
      registeredAtUtc: new Date().toISOString(),
      lastVerifiedAtUtc: null
    },
    prfOutput,
    prfSalt: prfOutput ? prfSalt : null
  };
}

/**
 * Solicita una assertion WebAuthn offline y verifica localmente:
 * 1. `clientDataJSON` (`type`, `challenge` fresco aleatorio, `origin`).
 * 2. `authenticatorData` (`rpIdHash`, flag `UP`, flag `UV` cuando aplica, `signCount`).
 * 3. Firma criptográfica real mediante `crypto.subtle.verify` con la clave pública registrada.
 */
export async function verifyLocalPasskeyAssertion(params: {
  credential: StoredPasskeyCredential;
  prfSalt?: Uint8Array | null;
}): Promise<PasskeyVerificationResult> {
  const support = await checkWebAuthnSupport();
  if (!support.supported) {
    return {
      verified: false,
      userVerified: false,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_UNSUPPORTED',
      message: support.reason || 'WebAuthn no está disponible en este entorno.'
    };
  }

  const currentOrigin = resolveCurrentOrigin();
  const currentRpId = resolveCurrentRpId();
  if (params.credential.origin !== currentOrigin || params.credential.rpId !== currentRpId) {
    return {
      verified: false,
      userVerified: false,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_ORIGIN_MISMATCH',
      message:
        'La Passkey registrada pertenece a otro origen/dominio. Inicia sesión online o utiliza tu PIN local.'
    };
  }

  const challenge = randomBytes(32);
  const credentialIdBytes = base64UrlToBytes(params.credential.credentialIdB64Url);

  const extensions: Record<string, unknown> = {};
  if (params.prfSalt) {
    extensions.prf = {
      eval: {
        first: toArrayBuffer(params.prfSalt)
      }
    };
  }

  let assertion: Credential | null;
  try {
    assertion = await navigator.credentials.get({
      publicKey: {
        challenge: toArrayBuffer(challenge),
        rpId: params.credential.rpId,
        allowCredentials: [
          {
            type: 'public-key',
            id: toArrayBuffer(credentialIdBytes),
            transports: params.credential.transports as AuthenticatorTransport[]
          }
        ],
        userVerification: params.credential.userVerifiedAtRegistration ? 'required' : 'preferred',
        timeout: 60_000,
        extensions: extensions as AuthenticationExtensionsClientInputs
      }
    });
  } catch (err) {
    const mapped = mapWebAuthnError(err);
    return {
      verified: false,
      userVerified: false,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: mapped.code,
      message: mapped.message
    };
  }

  if (!assertion || assertion.type !== 'public-key') {
    return {
      verified: false,
      userVerified: false,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_INVALID_RESPONSE',
      message: 'No se recibió una respuesta de autenticación válida.'
    };
  }

  const pkAssertion = assertion as PublicKeyCredential;
  const response = pkAssertion.response as AuthenticatorAssertionResponse;

  // 1. Verificar coincidencia exacta del credentialId
  const returnedId = bytesToBase64Url(new Uint8Array(pkAssertion.rawId));
  if (returnedId !== params.credential.credentialIdB64Url) {
    return {
      verified: false,
      userVerified: false,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_CREDENTIAL_MISMATCH',
      message: 'La credencial devuelta no corresponde a la cuenta seleccionada.'
    };
  }

  // 2. Verificar clientDataJSON
  const clientDataBytes = new Uint8Array(response.clientDataJSON);
  let clientData: ParsedClientData;
  try {
    clientData = JSON.parse(bytesToUtf8(clientDataBytes)) as ParsedClientData;
  } catch {
    return {
      verified: false,
      userVerified: false,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_BAD_CLIENT_DATA',
      message: 'clientDataJSON malformado.'
    };
  }

  if (
    clientData.type !== 'webauthn.get' ||
    clientData.challenge !== bytesToBase64Url(challenge) ||
    clientData.origin !== params.credential.origin
  ) {
    return {
      verified: false,
      userVerified: false,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_CLIENT_DATA_MISMATCH',
      message: 'Fallo al validar desafío u origen en la respuesta WebAuthn.'
    };
  }

  // 3. Verificar authenticatorData (rpIdHash, UP, UV, signCount)
  const authDataBytes = new Uint8Array(response.authenticatorData);
  const authData = parseAuthenticatorData(authDataBytes);
  const expectedRpIdHash = await sha256Bytes(utf8ToBytes(params.credential.rpId));
  if (!timingSafeEqual(authData.rpIdHash, expectedRpIdHash)) {
    return {
      verified: false,
      userVerified: false,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_RPID_MISMATCH',
      message: 'El RP ID de la assertion no coincide con GanaBivi.'
    };
  }

  if (!authData.userPresent) {
    return {
      verified: false,
      userVerified: false,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_NO_USER_PRESENCE',
      message: 'El autenticador no confirmó presencia física del usuario.'
    };
  }

  if (params.credential.userVerifiedAtRegistration && !authData.userVerified) {
    return {
      verified: false,
      userVerified: false,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_NO_USER_VERIFICATION',
      message: 'Se requiere verificación biométrica o de dispositivo (UV) para desbloquear.'
    };
  }

  if (
    (authData.signCount > 0 || params.credential.signCount > 0) &&
    authData.signCount <= params.credential.signCount
  ) {
    return {
      verified: false,
      userVerified: authData.userVerified,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_SIGN_COUNT_ANOMALY',
      message:
        'Se detectó una anomalía en el contador de firmas de la Passkey. Inicia sesión online para revalidar tu cuenta.'
    };
  }

  // 4. Verificación criptográfica real de la firma con Web Crypto API
  try {
    const publicKey = await importStoredPublicKey(
      base64ToBytes(params.credential.publicKeySpkiB64),
      params.credential.algorithm
    );
    const clientDataHash = await sha256Bytes(clientDataBytes);
    const signedData = new Uint8Array(authDataBytes.length + clientDataHash.length);
    signedData.set(authDataBytes, 0);
    signedData.set(clientDataHash, authDataBytes.length);

    const rawSig = new Uint8Array(response.signature);
    let signatureForVerify: Uint8Array;
    let verifyAlgorithm: EcdsaParams | AlgorithmIdentifier;

    if (params.credential.algorithm === COSE_ALG_ES256) {
      signatureForVerify = derSignatureToP1363(rawSig, 32);
      verifyAlgorithm = { name: 'ECDSA', hash: 'SHA-256' };
    } else if (params.credential.algorithm === COSE_ALG_RS256) {
      signatureForVerify = rawSig;
      verifyAlgorithm = { name: 'RSASSA-PKCS1-v1_5' };
    } else {
      return {
        verified: false,
        userVerified: authData.userVerified,
        newSignCount: params.credential.signCount,
        prfOutput: null,
        errorCode: 'WEBAUTHN_UNSUPPORTED_ALG',
        message: 'Algoritmo de firma WebAuthn no soportado.'
      };
    }

    const valid = await globalThis.crypto.subtle.verify(
      verifyAlgorithm,
      publicKey,
      toArrayBuffer(signatureForVerify),
      toArrayBuffer(signedData)
    );

    if (!valid) {
      return {
        verified: false,
        userVerified: authData.userVerified,
        newSignCount: params.credential.signCount,
        prfOutput: null,
        errorCode: 'WEBAUTHN_INVALID_SIGNATURE',
        message: 'La firma criptográfica de la Passkey no es válida.'
      };
    }
  } catch (err) {
    return {
      verified: false,
      userVerified: authData.userVerified,
      newSignCount: params.credential.signCount,
      prfOutput: null,
      errorCode: 'WEBAUTHN_VERIFY_EXCEPTION',
      message:
        err instanceof Error ? err.message : 'Error al verificar la firma de la Passkey.'
    };
  }

  const extResults = (
    typeof pkAssertion.getClientExtensionResults === 'function'
      ? pkAssertion.getClientExtensionResults()
      : {}
  ) as ClientExtensionResultsWithPrf;
  const prfRaw = extResults.prf?.results?.first;
  const prfOutput = prfRaw ? bufferSourceToUint8Array(prfRaw) : null;

  return {
    verified: true,
    userVerified: authData.userVerified,
    newSignCount: authData.signCount,
    prfOutput,
    errorCode: null,
    message: 'Passkey verificada localmente.'
  };
}
