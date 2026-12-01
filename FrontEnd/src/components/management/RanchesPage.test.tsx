import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { CattleProvider } from '../../context/CattleContext';
import * as connectivity from '../../hooks/useConnectivity';
import { DatabaseManager, db } from '../../lib/database/db';
import { AuthService } from '../../services/auth.service';
import { RanchService } from '../../services/ranch.service';
import type { AuthSession, UsuarioRanchoDto } from '../../types/auth';
import RanchesPage from './RanchesPage';

describe('RanchesPage — Sección dedicada para registrar y administrar múltiples ranchos', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    AuthService.logout();
    DatabaseManager.resetToDefaultDatabase();
    await db.ranches.clear();
    await db.outbox.clear();
  });

  it('permite registrar múltiples ranchos, listarlos, buscarlos y editarlos', async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

    render(
      <MemoryRouter>
        <CattleProvider>
          <RanchesPage />
        </CattleProvider>
      </MemoryRouter>
    );

    expect(
      await screen.findByText(/Aún no tienes ranchos registrados/i)
    ).toBeInTheDocument();

    // Registrar primer rancho
    await user.type(screen.getByLabelText(/Nombre del rancho/i), 'Rancho El Encino');
    await user.type(screen.getByLabelText(/Ubicación general/i), 'Candelaria, Campeche');
    await user.click(screen.getByRole('button', { name: /Registrar Rancho/i }));

    expect(await screen.findByText('Rancho El Encino')).toBeInTheDocument();
    expect(screen.getByTestId('ranches-total-count')).toHaveTextContent('1');

    // Registrar segundo rancho
    await user.type(screen.getByLabelText(/Nombre del rancho/i), 'Rancho Santa Clara');
    await user.type(screen.getByLabelText(/Ubicación general/i), 'Palenque, Chiapas');
    await user.click(screen.getByRole('button', { name: /Registrar Rancho/i }));

    expect(await screen.findByText('Rancho Santa Clara')).toBeInTheDocument();
    expect(screen.getByTestId('ranches-total-count')).toHaveTextContent('2');
    expect(await db.ranches.count()).toBe(2);

    // Buscar por nombre
    await user.type(screen.getByLabelText(/Buscar rancho/i), 'Santa Clara');
    await waitFor(() => {
      expect(screen.queryByText('Rancho El Encino')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Rancho Santa Clara')).toBeInTheDocument();

    // Editar rancho encontrado
    await user.click(screen.getByRole('button', { name: /Editar/i }));
    const nameInput = screen.getByLabelText(/Nombre del rancho/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Rancho Santa Clara Norte');
    await user.click(screen.getByRole('button', { name: /Guardar Cambios/i }));

    expect(await screen.findByText('Rancho Santa Clara Norte')).toBeInTheDocument();
  });

  it('gestiona las membresías con el contrato REST del rancho administrado y conserva los errores del servidor', async () => {
    const user = userEvent.setup();
    const date = '2026-11-01T12:00:00Z';
    const ownerId = 'f0000000-0000-4000-8000-000000000001';
    const operatorId = 'f0000000-0000-4000-8000-000000000002';
    const visitorId = 'f0000000-0000-4000-8000-000000000003';
    const ranchId = 'f0000000-0000-4000-8000-000000000004';
    const otherRanchId = 'f0000000-0000-4000-8000-000000000005';
    const membershipId = 'f0000000-0000-4000-8000-000000000006';
    const session: AuthSession = {
      token: '', authMode: 'cookie', expiraEn: new Date(Date.now() + 3_600_000).toISOString(),
      idUsuario: ownerId, nombre: 'Dueña', correo: 'duena@example.invalid', ranchos: [
        { idRancho: ranchId, nombre: 'Monte', rol: 'Propietario' },
        { idRancho: otherRanchId, nombre: 'Valle', rol: 'Consulta' }
      ]
    };
    vi.spyOn(AuthService, 'getSnapshot').mockReturnValue(session);
    vi.spyOn(connectivity, 'useConnectivity').mockReturnValue({
      isOnline: true, status: 'online', connectivityState: 'online', connectivityLabel: 'En línea',
      recheck: async () => true
    });
    vi.spyOn(RanchService, 'listWithStatus').mockResolvedValue({
      ranches: session.ranchos.map((ranch) => ({
        id: ranch.idRancho, remoteId: ranch.idRancho, nombre: ranch.nombre, ubicacionGeneral: '', estado: 'Activo',
        syncStatus: 'synced', createdAt: date, updatedAt: date
      })),
      apiWarning: null
    });
    const member: UsuarioRanchoDto = {
      idUsuarioRancho: membershipId, idUsuario: operatorId, idRancho: ranchId,
      rol: 'Operador', estado: 'Activo', fechaAlta: date, fechaBaja: null, versionRegistro: 1
    };
    const owner = { ...member, idUsuarioRancho: ownerId, idUsuario: ownerId, rol: 'Propietario' };
    const profiles = [
      { idUsuario: ownerId, nombre: 'Dueña', correo: 'duena@example.invalid', estado: 'Activo' },
      { idUsuario: operatorId, nombre: 'Operador de Monte', correo: 'operador@example.invalid', estado: 'Activo' },
      { idUsuario: visitorId, nombre: 'Cuenta de otro rancho administrado', correo: 'visitante@example.invalid', estado: 'Activo' }
    ];
    const writes: { method: string; path: string; version: string | null; body?: unknown }[] = [];
    let newMembership: UsuarioRanchoDto | null = null;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      const method = init?.method ?? 'GET';
      if (method === 'GET' && path === '/api/usuario-ranchos') {
        return Response.json([owner, member, ...(newMembership ? [newMembership] : []),
          { ...member, idUsuarioRancho: otherRanchId, idRancho: otherRanchId, rol: 'Vaquero' }]);
      }
      if (method === 'GET' && path === '/api/usuarios') return Response.json(profiles);
      if (method === 'GET' && path === `/api/personal-rancho/${ranchId}/elegibles`) {
        return Response.json(newMembership ? [] : [profiles[2]]);
      }
      if (method === 'GET' && path === `/api/personal-rancho/${ranchId}/invitaciones`) return Response.json([]);
      if (path.startsWith('/api/usuario-ranchos')) {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        writes.push({ method, path, body, version: new Headers(init?.headers).get('If-Match') });
        if (method === 'POST') {
          newMembership = { ...body, idUsuarioRancho: visitorId, fechaAlta: date, fechaBaja: null, versionRegistro: 1 };
          return Response.json(newMembership, { status: 201 });
        }
        const target = path.endsWith(ownerId) ? owner : member;
        if (new Headers(init?.headers).get('If-Match') !== `"${target.versionRegistro}"`) {
          return Response.json({ detail: 'Vuelve a consultar la membresía antes de guardar cambios.' }, { status: 412 });
        }
        if (method === 'PUT') Object.assign(member, body, { fechaBaja: null, versionRegistro: member.versionRegistro + 1 });
        if (method === 'DELETE' && path.endsWith(ownerId)) {
          return Response.json({ detail: 'El rancho requiere un administrador activo.' }, { status: 409 });
        }
        if (method === 'DELETE') Object.assign(member, {
          estado: 'Inactivo', fechaBaja: date, versionRegistro: member.versionRegistro + 1
        });
        return new Response(null, { status: 204 });
      }
      throw new Error(`Ruta inesperada ${method} ${path}`);
    });

    render(<MemoryRouter><CattleProvider><RanchesPage /></CattleProvider></MemoryRouter>);
    expect(await screen.findByText('Valle')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Administrar personal de Valle' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Administrar personal de Monte' }));
    const dialog = await screen.findByRole('dialog', { name: 'Personal del rancho' });
    const operatorRow = (await within(dialog).findByText('Operador de Monte')).closest('li')!;
    expect(within(dialog).queryByText('Activa · Vaquero')).not.toBeInTheDocument();
    await user.selectOptions(within(operatorRow).getByLabelText('Rol'), 'Veterinario');
    await user.click(within(operatorRow).getByRole('button', { name: 'Guardar rol' }));
    expect(await within(operatorRow).findByText('Activa · Veterinario')).toBeInTheDocument();
    await user.click(within(operatorRow).getByRole('button', { name: 'Retirar acceso' }));
    expect(writes).toHaveLength(1);
    await user.click(within(operatorRow).getByRole('button', { name: 'Confirmar retiro' }));
    expect(await within(operatorRow).findByText('Inactiva · Veterinario')).toBeInTheDocument();
    await user.click(within(operatorRow).getByRole('button', { name: 'Restablecer acceso' }));
    expect(await within(operatorRow).findByText('Activa · Veterinario')).toBeInTheDocument();

    const linkForm = within(dialog).getByRole('heading', { name: 'Vincular una cuenta existente' }).closest('form')!;
    await user.selectOptions(within(linkForm).getByLabelText('Cuenta'), visitorId);
    await user.selectOptions(within(linkForm).getByLabelText('Rol'), 'Consulta');
    await user.click(within(linkForm).getByRole('button', { name: 'Vincular' }));
    expect(await within(dialog).findByText('Activa · Consulta')).toBeInTheDocument();

    Object.assign(member, { estado: 'Inactivo', fechaBaja: date, versionRegistro: 5 });
    await user.selectOptions(within(operatorRow).getByLabelText('Rol'), 'Auditor');
    await user.click(within(operatorRow).getByRole('button', { name: 'Guardar rol' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Vuelve a consultar la membresía');
    expect(within(dialog).queryByRole('button', { name: 'Guardar rol' })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Volver a consultar' }));
    expect(await within(dialog).findByText('Inactiva · Veterinario')).toBeInTheDocument();

    const ownerRow = within(dialog).getByText('Dueña (tú)').closest('li')!;
    await user.click(within(ownerRow).getByRole('button', { name: 'Retirar acceso' }));
    await user.click(within(ownerRow).getByRole('button', { name: 'Confirmar retiro' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('El rancho requiere un administrador activo.');
    expect(within(ownerRow).getByText('Activa · Propietario')).toBeInTheDocument();
    expect(writes).toEqual([
      { method: 'PUT', path: `/api/usuario-ranchos/${membershipId}`, version: '"1"',
        body: { idUsuario: operatorId, idRancho: ranchId, rol: 'Veterinario', estado: 'Activo' } },
      { method: 'DELETE', path: `/api/usuario-ranchos/${membershipId}`, version: '"2"' },
      { method: 'PUT', path: `/api/usuario-ranchos/${membershipId}`, version: '"3"',
        body: { idUsuario: operatorId, idRancho: ranchId, rol: 'Veterinario', estado: 'Activo' } },
      { method: 'POST', path: '/api/usuario-ranchos', version: null,
        body: { idUsuario: visitorId, idRancho: ranchId, rol: 'Consulta', estado: 'Activo' } },
      { method: 'PUT', path: `/api/usuario-ranchos/${membershipId}`, version: '"4"',
        body: { idUsuario: operatorId, idRancho: ranchId, rol: 'Auditor', estado: 'Activo' } },
      { method: 'DELETE', path: `/api/usuario-ranchos/${ownerId}`, version: '"1"' }
    ]);
    expect(await db.outbox.count()).toBe(0);
    expect(fetchMock.mock.calls.every(([input]) => /\/api\/(usuario-ranchos|usuarios|personal-rancho)/.test(String(input)))).toBe(true);
  });
});
