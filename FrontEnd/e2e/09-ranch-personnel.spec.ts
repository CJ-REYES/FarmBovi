import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E_API_URL, E2E_APP_URL, loginViaUi, provisionIsolatedAccount, queryIsolatedE2EDatabase } from './support/e2e-helpers';

test('una cuenta nueva acepta su invitación y el administrador controla solo su permiso de rancho', async ({ page, browser, request }) => {
  test.setTimeout(105_000);
  const admin = await provisionIsolatedAccount(request, { prefix: 'personal-admin' });
  const external = await provisionIsolatedAccount(request, { prefix: 'personal-other' });
  const correo = `trabajador-${randomUUID().slice(0, 8)}@example.test`;
  const contrasena = 'Synthetic-Worker-72!';
  const registered = await request.post(`${E2E_API_URL}/api/auth/register`, {
    headers: { Origin: E2E_APP_URL },
    data: { nombre: 'Trabajador nuevo de prueba', correo, contrasena }
  });
  expect(registered.status(), await registered.text()).toBe(201);
  const { idUsuario } = await registered.json() as { idUsuario: string };
  expect(idUsuario).toMatch(/^[a-f0-9-]{36}$/);
  const membership = () => queryIsolatedE2EDatabase(`SELECT Rol, Estado, VersionRegistro FROM UsuarioRancho WHERE IdUsuario='${idUsuario}' AND IdRancho='${admin.idRancho}'`);

  await loginViaUi(page, admin.correo, admin.contrasena);
  await page.goto('/ranches');
  await page.getByRole('button', { name: `Administrar personal de ${admin.nombreRancho}` }).click();
  const panel = page.getByRole('dialog', { name: 'Personal del rancho' });
  const inviteForm = panel.getByRole('heading', { name: 'Agregar trabajador' }).locator('..');
  await inviteForm.getByLabel('Identificador de cuenta del trabajador').fill(idUsuario);
  await inviteForm.getByLabel('Rol').selectOption('Operador');
  await inviteForm.getByRole('button', { name: 'Generar invitación' }).click();
  await expect(panel.getByLabel('Código generado')).toHaveValue(/^[a-f0-9]{64}$/);
  const code = await panel.getByLabel('Código generado').inputValue();
  expect(code).toMatch(/^[a-f0-9]{64}$/);
  expect(membership()).toBe('');
  const wrong = await request.post(`${E2E_API_URL}/api/personal-rancho/invitaciones/aceptar`, {
    headers: { Authorization: `Bearer ${external.token}` }, data: { codigo: code }
  });
  expect(wrong.status()).toBe(404);

  const second = await browser.newContext({ baseURL: E2E_APP_URL });
  try {
    const worker = await second.newPage();
    await loginViaUi(worker, correo, contrasena);
    await worker.goto('/profile');
    await expect(worker.getByLabel('Identificador de mi cuenta')).toHaveValue(idUsuario);
    await worker.goto('/ranches');
    await worker.getByText('Tengo una invitación', { exact: true }).click();
    await worker.getByLabel('Código de invitación').fill(code);
    await worker.getByRole('button', { name: 'Consultar invitación' }).click();
    await expect(worker.getByText(admin.nombreRancho, { exact: true })).toBeVisible();
    expect(membership()).toBe('');
    await worker.getByRole('button', { name: 'Aceptar acceso al rancho' }).click();
    await expect(worker.getByText('Invitación aceptada.')).toBeVisible();
    await expect(worker.getByRole('heading', { name: admin.nombreRancho, exact: true })).toBeVisible();
    expect(membership()).toBe('Operador\tActivo\t1');
    await expect(worker.getByText(external.nombreRancho, { exact: true })).toHaveCount(0);

    await panel.getByRole('button', { name: 'Cerrar', exact: true }).click();
    await page.getByRole('button', { name: `Administrar personal de ${admin.nombreRancho}` }).click();
    const row = panel.getByRole('listitem').filter({ hasText: correo });
    await row.getByLabel('Rol').selectOption('Consulta');
    await row.getByRole('button', { name: 'Guardar rol' }).click();
    await expect(row.getByText('Activa · Consulta')).toBeVisible();
    expect(membership()).toBe('Consulta\tActivo\t2');

    await row.getByRole('button', { name: 'Retirar acceso' }).click();
    await row.getByRole('button', { name: 'Confirmar retiro' }).click();
    const revoked = panel.getByRole('listitem').filter({ hasText: 'Inactiva · Consulta' });
    await expect(revoked).toBeVisible();
    expect(membership()).toBe('Consulta\tInactivo\t3');
    await revoked.getByRole('button', { name: 'Restablecer acceso' }).click();
    await expect(inviteForm.getByLabel('Identificador de cuenta del trabajador')).toHaveValue(idUsuario);
    await expect(inviteForm.getByLabel('Rol')).toHaveValue('Consulta');
    await inviteForm.getByRole('button', { name: 'Generar invitación' }).click();
    const restoreCodeInput = panel.getByLabel('Código generado');
    await expect(restoreCodeInput).toHaveValue(/^[a-f0-9]{64}$/);
    const restoreCode = await restoreCodeInput.inputValue();
    expect(restoreCode).not.toBe(code);
    expect(membership()).toBe('Consulta\tInactivo\t3');

    await worker.goto('/ranches');
    await worker.getByText('Tengo una invitación', { exact: true }).click();
    await worker.getByLabel('Código de invitación').fill(restoreCode);
    await worker.getByRole('button', { name: 'Consultar invitación' }).click();
    await worker.getByRole('button', { name: 'Aceptar acceso al rancho' }).click();
    await expect(worker.getByText('Invitación aceptada.')).toBeVisible();
    await panel.getByRole('button', { name: 'Cerrar', exact: true }).click();
    await page.getByRole('button', { name: `Administrar personal de ${admin.nombreRancho}` }).click();
    await expect(row.getByText('Activa · Consulta')).toBeVisible();
    expect(membership()).toBe('Consulta\tActivo\t4');
    expect(queryIsolatedE2EDatabase(`SELECT COUNT(*) FROM InvitacionPersonalRancho WHERE IdDestinatario='${idUsuario}' AND IdAceptadaPor='${idUsuario}' AND AceptadaEn IS NOT NULL`)).toBe('2');
  } finally {
    await second.close();
  }
});
