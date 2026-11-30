/**
 * Políticas puras de clasificación de solicitudes para el Service Worker de GanaBivi.
 * Centralizadas en un módulo reutilizable para que `src/pwa/sw.ts` y las pruebas
 * automatizadas verifiquen exactamente las mismas reglas sin divergencias.
 */

const PRIVATE_ROUTES = ['/api', '/auth', '/uploads', '/private', '/app_data', '/health'] as const;
const PUBLIC_ASSET_PREFIXES = ['/assets/', '/brand/', '/icons/'] as const;
const PUBLIC_ASSET_PATHS = new Set(['/boot.css', '/favicon.svg', '/apple-touch-icon.png']);
const SENSITIVE_QUERY_KEYS = new Set<string>([
  'token',
  'access_token',
  'refresh_token',
  'sig',
  'signature',
  'code'
]);

export interface SwRequestDescriptor {
  url: URL;
  method: string;
  destination: string;
  hasAuthorizationHeader: boolean;
}

/**
 * Determina si una solicitud corresponde a la API, autenticación, mutaciones o datos privados
 * que DEBEN ejecutarse estrictamente con `NetworkOnly` y JAMÁS almacenarse en Cache Storage.
 */
export function isPrivateOrApiRequest(desc: SwRequestDescriptor): boolean {
  if (desc.method.toUpperCase() !== 'GET') return true;
  if (desc.hasAuthorizationHeader) return true;

  const pathname = desc.url.pathname.toLowerCase();
  if (PRIVATE_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`))) {
    return true;
  }

  for (const key of desc.url.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      return true;
    }
  }

  return false;
}

/** Fuentes tipográficas del build. */
export function isCacheableFontRequest(desc: SwRequestDescriptor, swOrigin: string): boolean {
  return (
    desc.url.origin === swOrigin &&
    !isPrivateOrApiRequest(desc) &&
    desc.destination === 'font' &&
    desc.url.pathname.startsWith('/assets/')
  );
}

/** Imágenes y estilos explícitamente públicos del build. */
export function isCacheablePublicStaticAsset(
  desc: SwRequestDescriptor,
  swOrigin: string
): boolean {
  return (
    desc.url.origin === swOrigin &&
    !isPrivateOrApiRequest(desc) &&
    (desc.destination === 'image' || desc.destination === 'style') &&
    (PUBLIC_ASSET_PATHS.has(desc.url.pathname) ||
      PUBLIC_ASSET_PREFIXES.some((prefix) => desc.url.pathname.startsWith(prefix)))
  );
}
