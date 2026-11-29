/**
 * Políticas puras de clasificación de solicitudes para el Service Worker de GanaBivi.
 * Centralizadas en un módulo reutilizable para que `src/pwa/sw.ts` y las pruebas
 * automatizadas verifiquen exactamente las mismas reglas sin divergencias.
 */

const PRIVATE_PATH_PREFIXES = ['/api/', '/auth/', '/uploads/', '/private/'] as const;
const PRIVATE_EXACT_PATHS = new Set<string>(['/health', '/api', '/auth']);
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

  const pathname = desc.url.pathname;
  if (PRIVATE_EXACT_PATHS.has(pathname)) return true;
  if (PRIVATE_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return true;
  }

  for (const key of desc.url.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      return true;
    }
  }

  return false;
}

/**
 * Fuentes tipográficas públicas elegibles para estrategia `CacheFirst` (solo HTTP 200).
 */
export function isCacheableFontRequest(desc: SwRequestDescriptor): boolean {
  return !isPrivateOrApiRequest(desc) && desc.destination === 'font';
}

/**
 * Recursos estáticos públicos del mismo origen (imágenes y hojas de estilo) elegibles
 * para `StaleWhileRevalidate` (solo HTTP 200).
 */
export function isCacheablePublicStaticAsset(
  desc: SwRequestDescriptor,
  swOrigin: string
): boolean {
  return (
    desc.url.origin === swOrigin &&
    !isPrivateOrApiRequest(desc) &&
    (desc.destination === 'image' || desc.destination === 'style')
  );
}
