import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  E2E_API_URL, loginViaUi, provisionIsolatedAccount, setNetworkOnlineState, triggerManualSyncUi
} from './support/e2e-helpers';

test('recalcula en Reportes abierto y en el expediente la dieta del lote después de Pull', async ({
  page, context, request
}) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'feeding-history', createLot: true });
  const lotA = account.idLote!;
  const lotB = randomUUID();
  const animalId = randomUUID();
  const headers = { Authorization: `Bearer ${account.token}` };
  const secondLot = await request.post(`${E2E_API_URL}/api/lotes`, {
    headers,
    data: { idLote: lotB, idRancho: account.idRancho, nombre: 'Lote destino de dieta', estado: 'Activo' }
  });
  expect(secondLot.status(), await secondLot.text()).toBe(201);
  const animal = await request.post(`${E2E_API_URL}/api/animales`, {
    headers,
    data: {
      idAnimal: animalId, idRancho: account.idRancho, idLote: lotA, arete: `H08-${animalId.slice(0, 8)}`,
      sexo: 'Hembra', raza: 'Angus', fechaIngreso: '2026-01-01', estado: 'Activo', procedencia: 'PROPIO'
    }
  });
  expect(animal.status(), await animal.text()).toBe(201);

  async function createRation(idLote: string, alimento: string, inicio: string, unidad: string) {
    const response = await request.post(`${E2E_API_URL}/api/alimentacion`, {
      headers,
      data: { idLote, alimento, inicio, unidad, cantidad: 10, racion: 'Mañana', frecuencia: 'Diaria' }
    });
    expect(response.status(), await response.text()).toBe(201);
  }

  const before = 'Ración original antes';
  const wrongAfter = 'Ración original después';
  const correctAfter = 'Ración destino después';
  await createRation(lotA, before, '2026-01-02T14:00:00Z', 'kg');
  await createRation(lotA, wrongAfter, '2026-01-04T14:00:00Z', 'kg');
  await createRation(lotB, correctAfter, '2026-01-04T14:00:00Z', 'L');

  await loginViaUi(page, account.correo, account.contrasena);
  await page.goto('/reports');
  await page.getByLabel('Animal', { exact: true }).selectOption(animalId);
  const feedingSection = page.locator('section').filter({
    has: page.getByRole('heading', { name: 'Alimentación', exact: true })
  });
  await expect(feedingSection.getByText(before, { exact: true })).toBeVisible();
  await expect(feedingSection.getByText(wrongAfter, { exact: true })).toBeVisible();
  await expect(feedingSection.getByText(correctAfter, { exact: true })).toHaveCount(0);

  await setNetworkOnlineState(context, [page], false);
  const change = await request.post(`${E2E_API_URL}/api/movimientos-animales`, {
    headers,
    data: {
      idAnimal: animalId, tipo: 'CambioInterno', idLoteOrigen: lotA, idLoteDestino: lotB,
      fecha: '2026-01-03T14:00:00Z', motivo: 'Cambio de dieta entre lotes'
    }
  });
  expect(change.status(), await change.text()).toBe(201);
  await expect(feedingSection.getByText(wrongAfter, { exact: true })).toBeVisible();

  await setNetworkOnlineState(context, [page], true);
  await triggerManualSyncUi(page);
  await expect(feedingSection.getByText(before, { exact: true })).toBeVisible();
  await expect(feedingSection.getByText(correctAfter, { exact: true })).toBeVisible();
  await expect(feedingSection.getByText(wrongAfter, { exact: true })).toHaveCount(0);
  await expect(feedingSection.getByText('10 kg', { exact: true })).toBeVisible();
  await expect(feedingSection.getByText('10 L', { exact: true })).toBeVisible();

  await page.goto(`/cattle/${animalId}`);
  const history = page.getByRole('region', { name: 'Historial del expediente' });
  await expect(history.getByText(before, { exact: false })).toBeVisible();
  await expect(history.getByText(correctAfter, { exact: false })).toBeVisible();
  await expect(history.getByText(wrongAfter, { exact: false })).toHaveCount(0);
});
