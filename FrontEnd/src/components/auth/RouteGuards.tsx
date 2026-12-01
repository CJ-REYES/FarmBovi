import { useEffect, type ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import { AuthService } from '../../services/auth.service';
import type { SessionStatusLocationState } from '../native/SessionStatusScreen';
import { resolveSafeRedirectPath, type RedirectLocationState } from './redirect.utils';

export interface ProtectedRouteProps {
  children?: ReactNode;
}

/**
 * Guardia de rutas privadas de GanaBivi PWA.
 * - Si existe una cuenta con acceso local offline en estado `locked`, redirige a `/unlock`
 *   para solicitar Passkey/WebAuthn o PIN local (nunca genera un JWT).
 * - Si la autorización offline caducó, fue revocada o falló la integridad de reloj,
 *   redirige a `/session-status` exigiendo inicio de sesión online.
 * - Si no hay cuenta offline vinculada o el JWT expiró, redirige a `/login`.
 */
export function ProtectedRoute({ children }: ProtectedRouteProps) {
  const location = useLocation();
  const { isAuthenticated, isExpired, offlineGateState, offlineSnapshot } = useAuth();

  useEffect(() => {
    if (isExpired) {
      AuthService.logout({ skipServerCall: true });
    }
  }, [isExpired]);

  if (!isAuthenticated) {
    const from = {
      pathname: location.pathname,
      search: location.search,
      hash: location.hash
    };

    if (offlineGateState === 'locked' && offlineSnapshot.hasEnrolledAccount) {
      const state: RedirectLocationState = {
        from,
        reason: 'auth-required'
      };
      return <Navigate to="/unlock" replace state={state} />;
    }

    if (offlineGateState === 'revalidation_required' && offlineSnapshot.hasEnrolledAccount) {
      const localState = offlineSnapshot.activeAccount?.localSessionState;
      const variant = localState === 'revoked' ? 'session-revoked' : 'offline-expired';
      const detail =
        offlineSnapshot.revalidationReason ||
        offlineSnapshot.vaultIntegrityError ||
        (variant === 'session-revoked'
          ? 'Tu sesión local o de dispositivo fue revocada. Inicia sesión online para reautorizar este navegador.'
          : 'Tu autorización de acceso offline ha expirado o requiere revalidación. Conéctate a Internet e inicia sesión.');
      const state: SessionStatusLocationState = {
        from,
        reason: 'revalidation-required',
        variant,
        detail,
        infoMsg: detail
      };
      return <Navigate to="/session-status" replace state={state} />;
    }

    const state: RedirectLocationState = {
      from,
      reason: isExpired ? 'expired' : 'auth-required'
    };
    return <Navigate to="/login" replace state={state} />;
  }

  return children ? <>{children}</> : <Outlet />;
}

export interface PublicOnlyRouteProps {
  children?: ReactNode;
}

/**
 * Guardia para rutas exclusivas de visitantes no autenticados (`/login`, `/register`).
 * Si ya tiene sesión válida -> redirige al destino original o `/dashboard`.
 */
export function PublicOnlyRoute({ children }: PublicOnlyRouteProps) {
  const location = useLocation();
  const { isAuthenticated } = useAuth();

  if (isAuthenticated) {
    const target = resolveSafeRedirectPath(location.state, '/dashboard');
    return <Navigate to={target} replace />;
  }

  return children ? <>{children}</> : <Outlet />;
}
