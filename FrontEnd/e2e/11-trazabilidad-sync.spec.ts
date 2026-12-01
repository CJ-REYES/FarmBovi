import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  E2E_API_URL,
  E2E_APP_URL,
  fetchServerAnimals,
  loginViaUi,
  provisionIsolatedAccount,
  queryIsolatedE2EDatabase,
  readUserIndexedDb,
  setNetworkOnlineState,
  triggerManualSyncUi,
  waitForZeroPendingOutbox
} from './support/e2e-helpers';

test('conserva alta, cambio de lote y venta offline al perder la respuesta de Sync', async ({
  page, context, browser, request
}) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'trazabilidad', createLot: true });
  const lotA = account.idLote!;
  const lotB = randomUUID();
  const lotBName = 'Lote B de trazabilidad';
  const auth = { Authorization: `Bearer ${account.token}` };
  const secondLot = await request.post(`${E2E_API_URL}/api/lotes`, {
    headers: auth,
    data: { idLote: lotB, idRancho: account.idRancho, nombre: lotBName, estado: 'Activo' }
  });
  expect(secondLot.status(), await secondLot.text()).toBe(201);

  const arete = `H01-${randomUUID().slice(0, 8)}`;
  await loginViaUi(page, account.correo, account.contrasena);
  await page.goto('/cattle/new');
  await expect(page.locator(`#cattle-lote option[value="${lotA}"]`)).toHaveCount(1);
  await setNetworkOnlineState(context, [page], false);
  await page.locator('#cattle-arete').fill(arete);
  await page.locator('#cattle-sexo').selectOption('Hembra');
  await page.locator('#cattle-raza-select').selectOption('Angus');
  await page.locator('#cattle-fecha-ingreso').fill('2020-01-01');
  await page.locator('#cattle-lote').selectOption(lotA);
  await page.getByRole('button', { name: 'Registrar Animal' }).click();
  await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
  const animalId = new URL(page.url()).pathname.split('/').at(-1)!;
  const snapshot = () => readUserIndexedDb(page, account.idUsuario);
  expect((await snapshot()).cattle.find(row => row.id === animalId)).toMatchObject({ loteId: lotA, syncStatus: 'pending' });

  const serverAnimal = async () => (await fetchServerAnimals(request, account.token)).find(row => row.idAnimal === animalId);
  expect(await serverAnimal()).toBeUndefined();
  await setNetworkOnlineState(context, [page], true);
  await waitForZeroPendingOutbox(page, account.idUsuario);
  expect(await serverAnimal()).toMatchObject({ idAnimal: animalId, arete, idLote: lotA, versionRegistro: 1 });

  async function editOffline() {
    await page.goto('/cattle');
    const edit = page.getByLabel(`Editar ${arete}`).first();
    await expect(edit).toBeVisible();
    await setNetworkOnlineState(context, [page], false);
    await edit.click();
    await page.waitForURL(`**/cattle/${animalId}/edit`);
    await expect(page.locator('#cattle-arete')).toHaveValue(arete);
  }

  await editOffline();
  await page.locator('#cattle-lote').selectOption(lotB);
  await page.getByRole('button', { name: 'Guardar Cambios' }).click();
  await page.waitForURL(`**/cattle/${animalId}`);
  expect((await snapshot()).cattle.find(row => row.id === animalId)).toMatchObject({ loteId: lotB, syncStatus: 'pending' });
  await setNetworkOnlineState(context, [page], true);
  await waitForZeroPendingOutbox(page, account.idUsuario);
  expect(await serverAnimal()).toMatchObject({ idAnimal: animalId, idLote: lotB, versionRegistro: 2 });

  await editOffline();
  await page.locator('#cattle-estado').selectOption('Vendido');
  await expect(page.locator('#cattle-fecha-salida')).not.toHaveValue('');
  await page.getByRole('button', { name: 'Guardar Cambios' }).click();
  await page.waitForURL(`**/cattle/${animalId}`);
  const saleOperation = (await snapshot()).outbox.find(row => row.idEntidad === animalId && row.estado === 'pending');
  expect(saleOperation).toBeDefined();
  const operationId = String(saleOperation?.idOperacion);

  let acceptedStatus: number | undefined;
  await page.route('**/api/sync/operaciones', async (route) => {
    if (route.request().method() !== 'POST' || route.request().postDataJSON()?.idOperacion !== operationId ||
        acceptedStatus !== undefined) {
      await route.continue();
      return;
    }
    const actualResponse = await route.fetch();
    acceptedStatus = actualResponse.status();
    await setNetworkOnlineState(context, [page], false);
    await route.abort('failed');
  });
  await setNetworkOnlineState(context, [page], true);
  await expect.poll(() => acceptedStatus).toBe(200);
  await expect.poll(async () => (await snapshot()).outbox.find(row => row.idOperacion === operationId)?.estado)
    .toBe('unknown_result');
  expect(await serverAnimal()).toMatchObject({ idAnimal: animalId, estado: 'Vendido', versionRegistro: 3 });

  await page.unroute('**/api/sync/operaciones');
  const receipt = page.waitForResponse(response =>
    response.url().endsWith(`/api/sync/operaciones/${operationId}`) && response.status() === 200
  );
  await setNetworkOnlineState(context, [page], true);
  await triggerManualSyncUi(page);
  expect(await (await receipt).json()).toMatchObject({ idOperacion: operationId, aplicada: true, version: 3 });
  await waitForZeroPendingOutbox(page, account.idUsuario);
  expect((await snapshot()).cattle.find(row => row.id === animalId)).toMatchObject({ estado: 'Vendido', syncStatus: 'synced' });

  const secondDevice = await browser.newContext({ baseURL: E2E_APP_URL, serviceWorkers: 'allow' });
  try {
    const secondPage = await secondDevice.newPage();
    await loginViaUi(secondPage, account.correo, account.contrasena);
    await secondPage.goto(`/traceability?animalId=${animalId}`);
    const timeline = secondPage.getByRole('list', { name: 'Historial cronológico de movimientos' });
    await expect(timeline.getByRole('listitem')).toHaveCount(3);
    await expect(timeline.getByText('Alta', { exact: true })).toBeVisible();
    await expect(timeline.getByText('Cambio de lote', { exact: true })).toBeVisible();
    await expect(timeline.getByText('Venta', { exact: true })).toBeVisible();
  } finally {
    await secondDevice.close();
  }

  const rows = queryIsolatedE2EDatabase(
    `SELECT Tipo, COALESCE(IdLoteOrigen, ''), COALESCE(IdLoteDestino, ''), Fecha
     FROM MovimientoAnimal WHERE IdAnimal = '${animalId}' ORDER BY Fecha, CreadoEn`
  ).split('\n').map(row => row.split('\t'));
  expect(rows.map(([type, from, to]) => [type, from.toLowerCase(), to.toLowerCase()])).toEqual([
    ['Alta', '', lotA], ['CambioInterno', lotA, lotB], ['Venta', lotB, '']
  ]);
  expect(rows[0][3] < rows[1][3] && rows[1][3] <= rows[2][3]).toBe(true);
  expect(queryIsolatedE2EDatabase(
    `SELECT VersionResultante FROM RegistroSyncServidor
     WHERE IdRancho = '${account.idRancho}' AND IdRegistro = '${animalId}' ORDER BY VersionResultante`
  )).toBe('1\n2\n3');
});
