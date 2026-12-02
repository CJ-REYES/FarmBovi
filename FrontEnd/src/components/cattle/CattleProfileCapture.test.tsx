import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../lib/database/db';
import { MediaRepository } from '../../lib/database/repositories/media.repository';
import { PermissionsManagerService } from '../../services/permissions/permissions-manager.service';
import CattleProfileCapture from './CattleProfileCapture';

const cattleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ranchId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const date = '2026-11-10';
const image = new File(['new profile'], 'perfil-nuevo.png', { type: 'image/png' });

describe('Foto de perfil en la ficha', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([db.cattle.clear(), db.media.clear(), db.outbox.clear()]);
  });

  it('mantiene la foto previa y su operación si falla la transacción del reemplazo', async () => {
    await db.cattle.put({
      id: cattleId, ranchId, arete: 'FOTO-01', areteSiniiga: 'FOTO-01', raza: 'Angus',
      sexo: 'Hembra', gender: 'Hembra', estado: 'Activo', procedencia: 'PROPIO',
      fechaIngreso: date, createdAt: date, updatedAt: date, syncStatus: 'synced'
    });
    const original = await MediaRepository.saveCapture({
      fileOrBlob: new File(['prior profile'], 'perfil-previo.png', { type: 'image/png' }),
      tipo: 'FotoPerfil', cattleId, ranchId
    });
    const originalOperations = await db.outbox.toArray();
    vi.spyOn(db.outbox, 'add').mockRejectedValueOnce(new Error('No se pudo escribir la operación'));
    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(<CattleProfileCapture cattleId={cattleId} ranchId={ranchId} onSaved={onSaved} />);
    await user.upload(screen.getByLabelText('Seleccionar foto de perfil'), image);
    await user.click(screen.getByRole('button', { name: 'Confirmar foto de perfil' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo escribir la operación');
    expect(await db.media.toArray()).toEqual([expect.objectContaining({ id: original.media.id })]);
    expect(await db.outbox.toArray()).toEqual(originalOperations);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('cierra una cámara que llega después de salir del expediente', async () => {
    let finish!: (outcome: Awaited<ReturnType<typeof PermissionsManagerService.requestCameraStream>>) => void;
    vi.spyOn(PermissionsManagerService, 'requestCameraStream').mockReturnValue(new Promise((resolve) => {
      finish = resolve;
    }));
    const stop = vi.fn();
    const user = userEvent.setup();
    const view = render(<CattleProfileCapture cattleId={cattleId} ranchId={ranchId} onSaved={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Tomar foto de perfil' }));
    expect(screen.getByText('Abriendo cámara…')).toBeInTheDocument();
    view.unmount();
    await act(async () => {
      finish({ state: 'granted', stream: { getTracks: () => [{ stop }] } as unknown as MediaStream });
    });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('explica la denegación de cámara y mantiene disponible el archivo', async () => {
    vi.spyOn(PermissionsManagerService, 'requestCameraStream').mockResolvedValue({
      state: 'denied', stream: null, userMessage: 'Permiso de cámara denegado.'
    });
    const user = userEvent.setup();
    render(<CattleProfileCapture cattleId={cattleId} ranchId={ranchId} onSaved={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Tomar foto de perfil' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Permiso de cámara denegado.');
    expect(screen.getByRole('button', { name: 'Subir foto' })).toBeEnabled();
    await user.upload(screen.getByLabelText('Seleccionar foto de perfil'), image);
    expect(screen.getByRole('button', { name: 'Confirmar foto de perfil' })).toBeEnabled();
  });
});
