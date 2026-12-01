/**
 * Módulo criptográfico local basado en Web Crypto API estándar para GanaBivi PWA.
 *
 * Evaluación de KDF (Argon2id vs PBKDF2):
 * - En entornos web puros sin binarios WASM externos ni dependencias no auditadas,
 *   Web Crypto API provee nativamente `PBKDF2-HMAC-SHA256` ejecutado en código nativo
 *   del navegador. Las envolturas nuevas usan 600,000 iteraciones con salt
 *   criptográfico único de 128 bits (16 bytes)
 *   por cuenta y por rotación.
 * - NUNCA se utiliza SHA-256 simple como sustituto de KDF.
 * - NUNCA se almacena el PIN en texto plano ni claves maestras sin envolver.
 *
 * Cifrado simétrico:
 * - AES-256-GCM con nonce (IV) aleatorio único de 96 bits (12 bytes) por operación
 *   y AAD vinculado a `userId + keyVersion + purpose`.
 */

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const SALT_BYTES = 16;
export const AES_GCM_IV_BYTES = 12;
export const AES_KEY_BITS = 256;

export interface PinWrappedKeyEnvelope {
  algorithm: 'PBKDF2-HMAC-SHA256+AES-256-GCM';
  iterations: number;
  saltB64: string;
  ivB64: string;
  wrappedKeyB64: string;
  keyVersion: number;
  createdAtUtc: string;
}

export interface PrfWrappedKeyEnvelope {
  algorithm: 'HKDF-SHA256+AES-256-GCM';
  prfSaltB64: string;
  hkdfSaltB64: string;
  ivB64: string;
  wrappedKeyB64: string;
  keyVersion: number;
  createdAtUtc: string;
}

export interface EncryptedBlobPayload {
  algorithm: 'AES-256-GCM';
  keyVersion: number;
  purpose: string;
  ivB64: string;
  ciphertextB64: string;
  encryptedAtUtc: string;
}

function getSubtle(): SubtleCrypto {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    throw new Error(
      'Web Crypto API no está disponible en este contexto. Accede mediante HTTPS o localhost.'
    );
  }
  return globalThis.crypto.subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function randomBytes(length: number): Uint8Array {
  if (typeof globalThis.crypto === 'undefined' || typeof globalThis.crypto.getRandomValues !== 'function') {
    throw new Error('crypto.getRandomValues no está disponible en este navegador.');
  }
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(b64url: string): Uint8Array {
  const normalized = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return base64ToBytes(padded);
}

export function utf8ToBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const subtle = getSubtle();
  const digest = await subtle.digest('SHA-256', toArrayBuffer(data));
  return new Uint8Array(digest);
}

function buildAad(userId: string, keyVersion: number, purpose: string): ArrayBuffer {
  return toArrayBuffer(utf8ToBytes(`ganabivi:v1:${userId}:k${keyVersion}:${purpose}`));
}

/**
 * Genera una nueva Data Encryption Key (DEK) AES-256-GCM exclusiva para una cuenta.
 */
export async function generateAccountDataKey(): Promise<CryptoKey> {
  const subtle = getSubtle();
  return await subtle.generateKey(
    { name: 'AES-GCM', length: AES_KEY_BITS },
    true,
    ['encrypt', 'decrypt']
  );
}

export async function exportAccountDataKey(dataKey: CryptoKey): Promise<string> {
  const bytes = new Uint8Array(await getSubtle().exportKey('raw', dataKey));
  try {
    return bytesToBase64(bytes);
  } finally {
    bytes.fill(0);
  }
}

export async function importAccountDataKey(encoded: string): Promise<CryptoKey> {
  const bytes = base64ToBytes(encoded);
  try {
    if (bytes.byteLength !== AES_KEY_BITS / 8) throw new Error('La clave de datos local no es válida.');
    return await getSubtle().importKey('raw', toArrayBuffer(bytes), 'AES-GCM', true, ['encrypt', 'decrypt']);
  } finally {
    bytes.fill(0);
  }
}

export interface EncryptedLocalBytes {
  iv: ArrayBuffer;
  ciphertext: ArrayBuffer;
}

export async function encryptLocalBytes(
  key: CryptoKey, plaintext: ArrayBuffer, userId: string, purpose: string
): Promise<EncryptedLocalBytes> {
  const iv = toArrayBuffer(randomBytes(AES_GCM_IV_BYTES));
  const ciphertext = await getSubtle().encrypt({ name: 'AES-GCM', iv, additionalData: buildAad(userId, 1, purpose) }, key, plaintext);
  return { iv, ciphertext };
}

export function decryptLocalBytes(
  key: CryptoKey, { iv, ciphertext }: EncryptedLocalBytes, userId: string, purpose: string
): Promise<ArrayBuffer> {
  return getSubtle().decrypt({ name: 'AES-GCM', iv, additionalData: buildAad(userId, 1, purpose) }, key, ciphertext);
}

/**
 * Deriva una Key Encryption Key (KEK) AES-256-GCM desde el PIN local usando
 * PBKDF2-HMAC-SHA256 con salt único. La KEK nunca es exportable.
 */
export async function deriveKekFromPin(
  pin: string,
  salt: Uint8Array,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const keyMaterial = await subtle.importKey(
    'raw',
    toArrayBuffer(utf8ToBytes(pin)),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  return await subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(salt),
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: AES_KEY_BITS },
    false,
    ['wrapKey', 'unwrapKey', 'encrypt', 'decrypt']
  );
}

/**
 * Envuelve (cifra) la DEK de la cuenta con la KEK derivada del PIN local.
 */
export async function wrapDataKeyWithPin(
  dataKey: CryptoKey,
  pin: string,
  userId: string,
  keyVersion: number,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<PinWrappedKeyEnvelope> {
  const subtle = getSubtle();
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const kek = await deriveKekFromPin(pin, salt, iterations);

  const rawDek = new Uint8Array(await subtle.exportKey('raw', dataKey));
  const wrappedBuffer = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: buildAad(userId, keyVersion, 'dek-pin-wrap')
    },
    kek,
    toArrayBuffer(rawDek)
  );
  rawDek.fill(0);

  return {
    algorithm: 'PBKDF2-HMAC-SHA256+AES-256-GCM',
    iterations,
    saltB64: bytesToBase64(salt),
    ivB64: bytesToBase64(iv),
    wrappedKeyB64: bytesToBase64(new Uint8Array(wrappedBuffer)),
    keyVersion,
    createdAtUtc: new Date().toISOString()
  };
}

/**
 * Desenvuelve la DEK de la cuenta a partir del PIN.
 * Si el PIN es incorrecto o el sobre fue manipulado, AES-GCM lanza DOMException
 * al fallar la etiqueta de autenticación.
 */
export async function unwrapDataKeyWithPin(
  envelope: PinWrappedKeyEnvelope,
  pin: string,
  userId: string
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const salt = base64ToBytes(envelope.saltB64);
  const iv = base64ToBytes(envelope.ivB64);
  const wrapped = base64ToBytes(envelope.wrappedKeyB64);
  const kek = await deriveKekFromPin(pin, salt, envelope.iterations);

  const rawDekBuffer = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: buildAad(userId, envelope.keyVersion, 'dek-pin-wrap')
    },
    kek,
    toArrayBuffer(wrapped)
  );

  const rawDek = new Uint8Array(rawDekBuffer);
  try {
    return await subtle.importKey(
      'raw',
      toArrayBuffer(rawDek),
      { name: 'AES-GCM', length: AES_KEY_BITS },
      true,
      ['encrypt', 'decrypt']
    );
  } finally {
    rawDek.fill(0);
  }
}

/**
 * Deriva una KEK AES-256-GCM desde el secreto PRF entregado por un autenticador
 * WebAuthn compatible (extensión `prf`), mediante HKDF-SHA256.
 */
async function deriveKekFromPrfSecret(
  prfOutput: Uint8Array,
  hkdfSalt: Uint8Array,
  userId: string,
  keyVersion: number
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const baseKey = await subtle.importKey(
    'raw',
    toArrayBuffer(prfOutput),
    { name: 'HKDF' },
    false,
    ['deriveKey']
  );

  return await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(hkdfSalt),
      info: toArrayBuffer(utf8ToBytes(`ganabivi:webauthn-prf:${userId}:k${keyVersion}`))
    },
    baseKey,
    { name: 'AES-GCM', length: AES_KEY_BITS },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Envuelve una copia de la DEK usando la salida PRF de una Passkey WebAuthn.
 */
export async function wrapDataKeyWithPrf(
  dataKey: CryptoKey,
  prfOutput: Uint8Array,
  prfSalt: Uint8Array,
  userId: string,
  keyVersion: number
): Promise<PrfWrappedKeyEnvelope> {
  const subtle = getSubtle();
  const hkdfSalt = randomBytes(SALT_BYTES);
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const kek = await deriveKekFromPrfSecret(prfOutput, hkdfSalt, userId, keyVersion);

  const rawDek = new Uint8Array(await subtle.exportKey('raw', dataKey));
  const wrappedBuffer = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: buildAad(userId, keyVersion, 'dek-prf-wrap')
    },
    kek,
    toArrayBuffer(rawDek)
  );
  rawDek.fill(0);

  return {
    algorithm: 'HKDF-SHA256+AES-256-GCM',
    prfSaltB64: bytesToBase64(prfSalt),
    hkdfSaltB64: bytesToBase64(hkdfSalt),
    ivB64: bytesToBase64(iv),
    wrappedKeyB64: bytesToBase64(new Uint8Array(wrappedBuffer)),
    keyVersion,
    createdAtUtc: new Date().toISOString()
  };
}

/**
 * Desenvuelve la DEK usando la salida PRF obtenida durante `navigator.credentials.get()`.
 */
export async function unwrapDataKeyWithPrf(
  envelope: PrfWrappedKeyEnvelope,
  prfOutput: Uint8Array,
  userId: string
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const hkdfSalt = base64ToBytes(envelope.hkdfSaltB64);
  const iv = base64ToBytes(envelope.ivB64);
  const wrapped = base64ToBytes(envelope.wrappedKeyB64);
  const kek = await deriveKekFromPrfSecret(prfOutput, hkdfSalt, userId, envelope.keyVersion);

  const rawDekBuffer = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: buildAad(userId, envelope.keyVersion, 'dek-prf-wrap')
    },
    kek,
    toArrayBuffer(wrapped)
  );

  const rawDek = new Uint8Array(rawDekBuffer);
  try {
    return await subtle.importKey(
      'raw',
      toArrayBuffer(rawDek),
      { name: 'AES-GCM', length: AES_KEY_BITS },
      true,
      ['encrypt', 'decrypt']
    );
  } finally {
    rawDek.fill(0);
  }
}

/**
 * Cifra un objeto JSON sensible con AES-256-GCM y nonce aleatorio único.
 */
export async function encryptPrivatePayload<T>(
  dataKey: CryptoKey,
  payload: T,
  userId: string,
  keyVersion: number,
  purpose = 'private-profile'
): Promise<EncryptedBlobPayload> {
  const subtle = getSubtle();
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const plaintext = utf8ToBytes(JSON.stringify(payload));

  const ciphertext = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: buildAad(userId, keyVersion, purpose)
    },
    dataKey,
    toArrayBuffer(plaintext)
  );

  return {
    algorithm: 'AES-256-GCM',
    keyVersion,
    purpose,
    ivB64: bytesToBase64(iv),
    ciphertextB64: bytesToBase64(new Uint8Array(ciphertext)),
    encryptedAtUtc: new Date().toISOString()
  };
}

/**
 * Descifra un objeto JSON protegido con AES-256-GCM validando AAD e integridad.
 */
export async function decryptPrivatePayload<T>(
  dataKey: CryptoKey,
  encrypted: EncryptedBlobPayload,
  userId: string
): Promise<T> {
  const subtle = getSubtle();
  const iv = base64ToBytes(encrypted.ivB64);
  const ciphertext = base64ToBytes(encrypted.ciphertextB64);

  const plaintextBuffer = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: buildAad(userId, encrypted.keyVersion, encrypted.purpose)
    },
    dataKey,
    toArrayBuffer(ciphertext)
  );

  return JSON.parse(bytesToUtf8(new Uint8Array(plaintextBuffer))) as T;
}
