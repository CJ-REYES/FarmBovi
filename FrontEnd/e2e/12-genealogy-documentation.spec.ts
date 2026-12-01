import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  E2E_API_URL, E2E_APP_URL, loginViaUi, provisionIsolatedAccount, queryIsolatedE2EDatabase,
  readUserIndexedDb, setNetworkOnlineState, waitForZeroPendingOutbox
} from './support/e2e-helpers';

test('edita fuentes independientes de ambos progenitores offline y las recupera en otro dispositivo', async ({ page, context, browser, request }) => {
  test.setTimeout(105_000);
  const account = await provisionIsolatedAccount(request, { prefix: 'genealogia-documental' });
  async function createAnimal(label: string, sexo: 'Macho' | 'Hembra', fechaNacimiento: string) {
    const idAnimal = randomUUID();
    const arete = `${label}-${idAnimal.slice(0, 8)}`;
    const response = await request.post(`${E2E_API_URL}/api/animales`, {
      headers: { Authorization: `Bearer ${account.token}` },
      data: {
        idAnimal, idRancho: account.idRancho, arete, sexo, fechaNacimiento, raza: 'Angus',
        fechaIngreso: '2026-01-01', estado: 'Activo', procedencia: 'PROPIO'
      }
    });
    expect(response.status(), await response.text()).toBe(201);
    return { idAnimal, arete };
  }
  const father = await createAnimal('PADRE', 'Macho', '2020-01-01');
  const mother = await createAnimal('MADRE', 'Hembra', '2021-01-01');
  const offspring = await createAnimal('CRIA', 'Hembra', '2025-01-01');

  await loginViaUi(page, account.correo, account.contrasena);
  await page.goto(`/genealogy?animal=${offspring.idAnimal}`);
  const register = page.getByRole('button', { name: 'Registrar Parentesco', exact: true }).first();
  await expect(register).toBeVisible();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await setNetworkOnlineState(context, [page], false);
  await register.click();
  const dialog = page.getByRole('dialog');
  for (const [label, animal] of [[/^Animal/i, offspring], [/^Padre/i, father], [/^Madre/i, mother]] as const) {
    await dialog.getByRole('combobox', { name: label }).click();
    await dialog.getByRole('option', { name: new RegExp(animal.arete) }).click();
  }
  await dialog.getByLabel('Fuente del vínculo con el padre').fill('Acta paterna 813');
  await dialog.getByLabel('Observación del vínculo con el padre').fill('Marca paterna');
  await dialog.getByLabel('Fuente del vínculo con la madre').fill('Acta materna 814');
  await dialog.getByLabel('Observación del vínculo con la madre').fill('Marca materna');
  await dialog.getByRole('button', { name: 'Guardar Parentesco' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Fuente: Acta paterna 813').first()).toBeVisible();

  await page.getByRole('button', { name: `Editar parentesco de ${offspring.arete}`, exact: true }).click();
  await dialog.getByLabel('Fuente del vínculo con la madre').fill('Acta materna corregida 814');
  await dialog.getByRole('button', { name: 'Guardar Cambios' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Fuente: Acta materna corregida 814').first()).toBeVisible();
  const local = await readUserIndexedDb(page, account.idUsuario);
  expect(local.genealogy).toHaveLength(1);
  expect(local.genealogy[0]).toHaveProperty('_ganabiviEncrypted');
  expect(local.outbox.some(op => op.entidad === 'genealogy' && op.estado === 'pending')).toBe(true);

  const persisted = () => queryIsolatedE2EDatabase(`SELECT FuentePadre,ObservacionesPadre,FuenteMadre,ObservacionesMadre FROM GenealogiaAnimal WHERE IdAnimal='${offspring.idAnimal}'`);
  expect(persisted()).toBe('');
  await setNetworkOnlineState(context, [page], true);
  await waitForZeroPendingOutbox(page, account.idUsuario);
  expect(persisted()).toBe('Acta paterna 813\tMarca paterna\tActa materna corregida 814\tMarca materna');

  const other = await browser.newContext({ baseURL: E2E_APP_URL });
  try {
    const restored = await other.newPage();
    await loginViaUi(restored, account.correo, account.contrasena);
    await restored.goto(`/genealogy?animal=${offspring.idAnimal}`);
    await expect(restored.getByText('Fuente: Acta paterna 813').first()).toBeVisible();
    await expect(restored.getByText('Fuente: Acta materna corregida 814').first()).toBeVisible();
  } finally {
    await other.close();
  }
});
