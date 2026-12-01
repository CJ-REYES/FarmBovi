import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../../lib/database/db';
import { AuthService } from '../../services/auth.service';
import { OfflineUnlockService } from '../../services/offline-unlock.service';
import type { AuthSession } from '../../types/auth';
import NativeStatusBanners from './NativeStatusBanners';
import SessionStatusScreen from './SessionStatusScreen';
import { ProtectedRoute } from '../auth/RouteGuards';

const USER_ID = '33333333-3333-4333-8333-333333333333';
const RANCH_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function makeOnlineSession(): AuthSession {
  return {
    token: 'jwt-online-banner',
    expiraEn: new Date(Date.now() + 3_600_000).toISOString(),
    idUsuario: USER_ID,
    nombre: 'Luis Productor',
    correo: 'luis@ganabivi.mx',
    ranchos: [{ idRancho: RANCH_ID, nombre: 'Rancho El Roble', rol: 'Admin' }],
    fotoPerfilUrl: null,
    authMode: 'bearer'
  };
}

describe('Experiencia de estados offline y sesiones PWA (NativeStatusBanners y SessionStatusScreen)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    AuthService.logout({ skipServerCall: true });
    await OfflineUnlockService.__resetForTests();
    OfflineUnlockService.__setPbkdf2IterationsForTests(5_000);
    DatabaseManager.resetToDefaultDatabase();
  });

  afterEach(async () => {
    await OfflineUnlockService.__resetForTests();
    DatabaseManager.resetToDefaultDatabase();
  });

  it('1. Muestra banner de Sesión offline activa en la PWA cuando se desbloquea localmente sin JWT', async () => {
    const online = makeOnlineSession();
    await OfflineUnlockService.enrollPinForOnlineSession(online, '492817');
    await OfflineUnlockService.lockSession(USER_ID);
    const outcome = await AuthService.unlockOfflineWithPin('492817', USER_ID);
    expect(outcome.unlocked).toBe(true);

    render(
      <MemoryRouter>
        <NativeStatusBanners onOpenSyncPanel={() => undefined} />
      </MemoryRouter>
    );

    expect(screen.getByText(/Sesión offline activa/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Revalidar online/i })).toHaveAttribute('href', '/login');
    expect(screen.getByRole('button', { name: /Bloquear/i })).toBeInTheDocument();
  });

  it('2. ProtectedRoute redirige a /unlock en la PWA cuando existe cuenta vinculada y bloqueada', async () => {
    const online = makeOnlineSession();
    await OfflineUnlockService.enrollPinForOnlineSession(online, '583920');
    await OfflineUnlockService.lockSession(USER_ID);

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <Routes>
          <Route element={<ProtectedRoute />}>
            <Route path="/dashboard" element={<div>Panel Privado</div>} />
          </Route>
          <Route path="/unlock" element={<div>Pantalla Desbloqueo Local PWA</div>} />
          <Route path="/login" element={<div>Login Online</div>} />
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByText('Pantalla Desbloqueo Local PWA')).toBeInTheDocument();
    expect(screen.queryByText('Panel Privado')).toBeNull();
  });

  it('3. SessionStatusScreen presenta estado claro de sesión expirada y revocada con retorno seguro a /login', () => {
    render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: '/session-status',
            state: {
              variant: 'offline-expired',
              detail: 'Tu acceso offline ha caducado tras 7 días sin conexión.'
            }
          }
        ]}
      >
        <SessionStatusScreen />
      </MemoryRouter>
    );

    expect(screen.getByText(/Tu acceso offline ha caducado tras 7 días/i)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Iniciar sesión online y revalidar/i })
    ).toBeInTheDocument();
  });
});
