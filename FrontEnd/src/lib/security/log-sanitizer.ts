/**
 * Utilidad de sanitización para impedir que tokens JWT, refresh tokens, contraseñas,
 * PINs o encabezados Authorization aparezcan en logs del cliente o trazas de auditoría.
 */

const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const SECRET_KV_PATTERN =
  /("(?:token|accessToken|refreshToken|contrasena|password|pin|secret|signingKey|authorization)"\s*:\s*)"[^"]*"/gi;
const QUERY_SECRET_PATTERN =
  /((?:access_token|refresh_token|token|password|contrasena|pin)=)[^&\s]+/gi;

export function redactSensitiveText(input: string): string {
  return input
    .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
    .replace(JWT_PATTERN, '[JWT_REDACTED]')
    .replace(SECRET_KV_PATTERN, '$1"[REDACTED]"')
    .replace(QUERY_SECRET_PATTERN, '$1[REDACTED]');
}

export function sanitizeErrorForLog(err: unknown): string {
  if (err instanceof Error) {
    return redactSensitiveText(err.message || err.name);
  }
  if (typeof err === 'string') {
    return redactSensitiveText(err);
  }
  try {
    return redactSensitiveText(JSON.stringify(err));
  } catch {
    return 'Error no serializable';
  }
}
