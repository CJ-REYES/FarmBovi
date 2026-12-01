import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  E2E_API_URL,
  loginViaUi,
  provisionIsolatedAccount,
  queryIsolatedE2EDatabase,
  triggerManualSyncUi,
  waitForZeroPendingOutbox
} from './support/e2e-helpers';

const photo = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

test('sin proveedor de estimación conserva la foto y permite registrar un pesaje de báscula', async ({ page, request }) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'boviscale-offline-provider' });
  const headers = { Authorization: `Bearer ${account.token}` };
  const animalId = randomUUID();
  const arete = `BS-${animalId.slice(0, 8)}`;
  const created = await request.post(`${E2E_API_URL}/api/animales`, {
    headers,
    data: {
      idAnimal: animalId, idRancho: account.idRancho, arete, sexo: 'Hembra',
      raza: 'Angus', procedencia: 'PROPIO', estado: 'Activo', fechaIngreso: '2026-11-29'
    }
  });
  expect(created.status(), await created.text()).toBe(201);

  await loginViaUi(page, account.correo, account.contrasena);
  await triggerManualSyncUi(page);
  await page.goto(`/boviscale?animal=${animalId}&tipo=BoviScaleVision`);
  await expect(page.getByRole('combobox', { name: /Animal Asociado/ })).toContainText(arete);
  await page.locator('#boviscale-file-input').setInputFiles({ name: 'boviscale.png', mimeType: 'image/png', buffer: photo });

  const requestResult = page.waitForResponse((response) =>
    response.url().endsWith('/api/boviscale/estimaciones') && response.request().method() === 'POST');
  await page.getByRole('button', { name: /^Estimar Peso$/i }).click();
  const outcome = await requestResult;
  expect(outcome.status()).toBe(503);
  expect(await outcome.json()).toMatchObject({ errorCode: 'BOVISCALE_PROVIDER_NOT_CONFIGURED' });
  const { idArchivo, idSolicitud } = outcome.request().postDataJSON();
  expect(idArchivo).toMatch(/^[0-9a-f-]{36}$/);
  expect(idSolicitud).toMatch(/^[0-9a-f-]{36}$/);
  await expect(page.getByTestId('boviscale-estimation-status').getByRole('alert'))
    .toContainText('El administrador debe revisar la configuración del proveedor BoviScale antes de reintentar.');
  await expect(page.getByRole('button', { name: /Reintentar estimación/i })).toHaveCount(0);
  await expect(page.getByTestId('boviscale-estimation-result')).toHaveCount(0);
  expect(queryIsolatedE2EDatabase(`SELECT COUNT(*) FROM Pesaje WHERE IdSolicitud='${idSolicitud}'`)).toBe('0');

  const content = await request.get(`${E2E_API_URL}/api/media/archivos/${idArchivo}/contenido`, { headers });
  expect(content.status()).toBe(200);
  expect(await content.body()).toEqual(photo);

  await page.getByRole('link', { name: 'Pesajes', exact: true }).click();
  await page.getByRole('button', { name: 'Registrar Pesaje Oficial' }).first().click();
  const form = page.getByRole('dialog');
  await form.getByRole('combobox', { name: /^Animal/i }).click();
  await form.getByRole('option', { name: new RegExp(arete) }).click();
  await form.getByLabel(/Peso Real de Báscula/i).fill('421.5');
  await form.getByLabel(/Fuente \/ Báscula/i).fill('Báscula de prueba');
  await form.getByLabel(/^Responsable/i).fill('Operador de prueba');
  await form.getByRole('button', { name: 'Guardar Pesaje' }).click();
  await expect(form).toBeHidden();
  await waitForZeroPendingOutbox(page, account.idUsuario);
  await expect.poll(() => queryIsolatedE2EDatabase(
    `SELECT OrigenPesaje,PesoRealKg,PesoEstimadoKg FROM Pesaje WHERE IdAnimal='${animalId}'`
  )).toBe('manual\t421.500\tNULL');
});
