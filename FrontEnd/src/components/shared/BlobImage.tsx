import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { DatabaseManager } from '../../lib/database/db';
import { MediaRepository } from '../../lib/database/repositories/media.repository';
import { apiFetchBlob, hasActiveAuthSession, resolveMediaUrl } from '../../lib/api';

interface BlobImageProps {
  blob?: Blob;
  remoteUrl?: string | null;
  alt: string;
  className?: string;
  fallback?: ReactNode;
}

function isProtectedMediaContentUrl(url: string): boolean {
  return /\/api\/media\/archivos\/[^/]+\/contenido(?:$|\?)/i.test(url);
}

/**
 * Renderiza un `Blob` binario local mediante `URL.createObjectURL` (sin tráfico de red y liberando
 * la referencia con `URL.revokeObjectURL`) o, si el archivo proviene de otro dispositivo sin copia
 * Blob local, carga bajo demanda (solo al acercarse al viewport vía `IntersectionObserver`) y
 * la URL privada (`/api/media/archivos/{id}/contenido`).
 */
function BlobImageComponent({
  blob,
  remoteUrl,
  alt,
  className,
  fallback
}: BlobImageProps) {
  const holderRef = useRef<HTMLDivElement | null>(null);
  const [isVisible, setIsVisible] = useState<boolean>(
    () => typeof IntersectionObserver === 'undefined'
  );
  const [remoteBlobState, setRemoteBlobState] = useState<{
    url: string;
    objectUrl: string | null;
    failed: boolean;
  } | null>(null);
  const [imgErrorSrc, setImgErrorSrc] = useState<string | null>(null);

  // Creación y revocación directa sin `setTimeout(0)` por imagen
  const localObjectUrl = useMemo(() => {
    if (!blob || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return null;
    }
    return URL.createObjectURL(blob);
  }, [blob]);

  useEffect(() => {
    if (!localObjectUrl) return;
    return () => {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(localObjectUrl);
      }
    };
  }, [localObjectUrl]);

  const resolvedRemoteUrl = !blob ? resolveMediaUrl(remoteUrl) : null;
  const isProtected = Boolean(resolvedRemoteUrl && isProtectedMediaContentUrl(resolvedRemoteUrl));
  const needsAuthorizedFetch = isProtected && hasActiveAuthSession();

  // Observar visibilidad solo cuando se requiere descarga remota autorizada
  useEffect(() => {
    if (!needsAuthorizedFetch || isVisible) return;
    const node = holderRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' }
    );

    observer.observe(node);
    return () => observer.disconnect();
  }, [needsAuthorizedFetch, isVisible]);

  useEffect(() => {
    if (!needsAuthorizedFetch || !resolvedRemoteUrl || !isVisible) {
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return;
    }

    const isCurrent = DatabaseManager.captureContext();
    const controller = new AbortController();
    let createdUrl: string | null = null;
    let active = true;

    void (async () => {
      try {
        const fetchedBlob = await apiFetchBlob(resolvedRemoteUrl, { headers: { Accept: 'image/*' }, signal: controller.signal });
        if (!active || !isCurrent() || fetchedBlob.size === 0) return;
        const mediaId = /\/api\/media\/archivos\/([^/]+)\/contenido(?:$|\?)/i.exec(resolvedRemoteUrl)?.[1];
        if (mediaId) await MediaRepository.storeDownloadedPhoto(mediaId, fetchedBlob).catch(() => undefined);
        if (!active || !isCurrent()) return;
        if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          createdUrl = URL.createObjectURL(fetchedBlob);
          setRemoteBlobState({
            url: resolvedRemoteUrl,
            objectUrl: createdUrl,
            failed: false
          });
        }
      } catch {
        if (active) {
          setRemoteBlobState({
            url: resolvedRemoteUrl,
            objectUrl: null,
            failed: true
          });
        }
      }
    })();

    return () => {
      active = false;
      controller.abort();
      if (createdUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [needsAuthorizedFetch, resolvedRemoteUrl, isVisible]);

  const activeRemoteState =
    remoteBlobState && remoteBlobState.url === resolvedRemoteUrl ? remoteBlobState : null;

  const resolvedSrc =
    localObjectUrl || (isProtected ? activeRemoteState?.objectUrl ?? null : resolvedRemoteUrl);

  const loadFailed =
    Boolean(activeRemoteState?.failed) ||
    Boolean(resolvedSrc && imgErrorSrc === resolvedSrc) ||
    (needsAuthorizedFetch && typeof navigator !== 'undefined' && !navigator.onLine);

  if (!resolvedSrc || loadFailed) {
    if (fallback !== undefined) {
      return needsAuthorizedFetch && !isVisible ? <div ref={holderRef}>{fallback}</div> : <>{fallback}</>;
    }
    return (
      <div
        ref={holderRef}
        className="w-full h-full flex items-center justify-center bg-surface-secondary/50 text-brand-slate/45 text-[11px]"
      >
        <ImageIcon size={20} />
      </div>
    );
  }

  return (
    <img
      src={resolvedSrc}
      alt={alt}
      className={className}
      loading="lazy"
      decoding="async"
      onError={() => setImgErrorSrc(resolvedSrc)}
    />
  );
}

const BlobImage = memo(BlobImageComponent);
export default BlobImage;
