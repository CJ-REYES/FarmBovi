import { v4 as uuidv4, validate as validateUuid } from 'uuid';

/**
 * Error explícito cuando el entorno no expone ninguna fuente criptográfica segura
 * (`crypto.randomUUID` ni `crypto.getRandomValues`). GanaBivi nunca degrada a `Math.random()`.
 */
export class UuidGenerationError extends Error {
  readonly code = 'UUID_CSPRNG_UNAVAILABLE';

  constructor(
    message = 'No se pudo generar un identificador UUID seguro porque el dispositivo no dispone de Web Crypto (CSPRNG).',
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'UuidGenerationError';
  }
}

export interface UuidEnvironmentDiagnostics {
  isSecureContext: boolean;
  hasCrypto: boolean;
  hasRandomUUID: boolean;
  hasGetRandomValues: boolean;
  strategy: 'crypto-random-uuid' | 'crypto-get-random-values' | 'unavailable';
}

/**
 * Inspecciona las capacidades Web Crypto y el estado de Contexto Seguro del entorno actual.
 * Útil para diagnóstico en móviles HTTP LAN (`isSecureContext === false`) y PWA HTTPS.
 */
export function getUuidEnvironmentDiagnostics(): UuidEnvironmentDiagnostics {
  const isSecureContext =
    typeof globalThis !== 'undefined' && 'isSecureContext' in globalThis
      ? Boolean(globalThis.isSecureContext)
      : true;
  const hasCrypto = typeof globalThis !== 'undefined' && typeof globalThis.crypto !== 'undefined';
  const hasRandomUUID = hasCrypto && typeof globalThis.crypto.randomUUID === 'function';
  const hasGetRandomValues = hasCrypto && typeof globalThis.crypto.getRandomValues === 'function';

  const strategy = hasRandomUUID
    ? 'crypto-random-uuid'
    : hasGetRandomValues
      ? 'crypto-get-random-values'
      : 'unavailable';

  return {
    isSecureContext,
    hasCrypto,
    hasRandomUUID,
    hasGetRandomValues,
    strategy
  };
}

/**
 * Genera un UUID v4 estándar (RFC 9562 / RFC 4122) delegando en la biblioteca mantenida `uuid`:
 * - En contextos seguros (HTTPS, localhost, PWA): `uuid.v4()` utiliza `crypto.randomUUID()`.
 * - En contextos HTTP por IP local (móviles Android/iOS en LAN donde `crypto.randomUUID` no existe):
 *   `uuid.v4()` utiliza `crypto.getRandomValues()` (CSPRNG disponible incluso sin HTTPS).
 * - Nunca utiliza `Math.random()` ni implementaciones criptográficas propias.
 */
export function generateUuid(): string {
  const diagnostics = getUuidEnvironmentDiagnostics();
  if (diagnostics.strategy === 'unavailable') {
    throw new UuidGenerationError();
  }

  try {
    const generated = uuidv4();
    if (!validateUuid(generated)) {
      throw new UuidGenerationError('El generador UUID produjo un identificador inválido.');
    }
    return generated;
  } catch (err) {
    if (err instanceof UuidGenerationError) {
      throw err;
    }
    throw new UuidGenerationError(
      'No se pudo generar un identificador UUID criptográficamente seguro en este entorno.',
      { cause: err }
    );
  }
}

/** Valida que un valor cumpla el formato estándar UUID (compatible con los UUID existentes). */
export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && validateUuid(value);
}

export const UuidService = {
  generate: generateUuid,
  isValid: isValidUuid,
  getEnvironmentDiagnostics: getUuidEnvironmentDiagnostics
};
