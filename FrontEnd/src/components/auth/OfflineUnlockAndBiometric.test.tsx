import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../../lib/database/db';
import { AuthService } from '../../services/auth.service';
import { OfflineUnlockService } from '../../services/offline-unlock.service';
import type { AuthSession } from '../../types/auth';
import OfflineUnlockPage from './OfflineUnlockPage';
import OfflineUnlockSetupCard from './OfflineUnlockSetupCard';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const RANCH_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeOnlineSession(): AuthSession {
  return {
    token: 'jwt-online-test',
    expiraEn: new Date(Date.now() + 3_600_000).toISOString(),
    idUsuario: USER_ID,
    nombre: 'María Ganadera',
    correo: 'maria@ganabivi.mx',
    ranchos: [{ idRancho: RANCH_ID, nombre: 'Rancho Santa Fe', rol: 'Admin' }],
    fotoPerfilUrl: null,
    authMode: 'bearer'
  };
}

describe('UI de Desbloqueo Offline PWA (OfflineUnlockPage y OfflineUnlockSetupCard)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    AuthService.logout({ skipServerCall: true });
    await OfflineUnlockService.__resetForTests();
    OfflineUnlockService.__setPbkdf2IterationsForTests(5_000);
    DatabaseManager.activateForUser(USER_ID);
  });

  afterEach(async () => {
    await OfflineUnlockService.__resetForTests();
    DatabaseManager.resetToDefaultDatabase();
  });

  it('1. OfflineUnlockPage NO muestra botón de Passkey cuando no hay Passkey registrada y desbloquea con PIN correcto', async () => {
    const user = userEvent.setup();
    const online = makeOnlineSession();
    await OfflineUnlockService.enrollPinForOnlineSession(online, '394821');
    await OfflineUnlockService.lockSession(USER_ID);

    render(
      <MemoryRouter initialEntries={['/unlock']}>
        <Routes>
          <Route path="/unlock" element={<OfflineUnlockPage />} />
          <Route path="/dashboard" element={<div>Dashboard Desbloqueado Offline</div>} />
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByText(/Desbloquear GanaBivi/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Passkey/i })).toBeNull();

    // Intento erróneo muestra alerta
    const input = screen.getByLabelText(/PIN local/i);
    await user.type(input, '999888');
    await user.click(screen.getByRole('button', { name: /Desbloquear datos locales/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/PIN incorrecto/i);

    // Intento correcto desbloquea y navega a /dashboard sin emitir JWT
    await user.type(screen.getByLabelText(/PIN local/i), '394821');
    await user.click(screen.getByRole('button', { name: /Desbloquear datos locales/i }));

    expect(await screen.findByText('Dashboard Desbloqueado Offline')).toBeInTheDocument();
    expect(AuthService.getSnapshot()?.authMode).toBe('offline-local');
    expect(AuthService.getSnapshot()?.token).toBe('');
  });

  it('2. OfflineUnlockSetupCard permite configurar PIN local cifrado en la PWA para una sesión online activa', async () => {
    const user = userEvent.setup();
    vi.spyOn(AuthService, 'getSnapshot').mockReturnValue(makeOnlineSession());

    render(
      <MemoryRouter>
        <OfflineUnlockSetupCard />
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { name: 'Acceso sin conexión' })).toBeInTheDocument();

    await user.type(screen.getByLabelText(/PIN local \(6-12 dígitos\)/i), '817263');
    await user.type(screen.getByLabelText(/Confirmar PIN/i), '817263');
    await user.click(screen.getByRole('button', { name: /Activar desbloqueo offline/i }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Acceso sin conexión activado.');
      expect(screen.queryByText(/PBKDF2-HMAC-SHA256|AES-256-GCM/i)).not.toBeInTheDocument();
    });
  });
});
