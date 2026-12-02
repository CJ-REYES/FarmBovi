import { expect, test, type Page } from '@playwright/test';
import {
  E2E_API_URL,
  fetchServerAnimals,
  loginViaUi,
  provisionIsolatedAccount,
  readUserIndexedDb,
  waitForZeroPendingOutbox
} from './support/e2e-helpers';

test.use({ serviceWorkers: 'block' });

async function resume(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
}

async function syncCattle(page: Page) {
  const button = page.getByRole('button', { name: 'Sincronizar datos', exact: true });
  await expect(button).toBeEnabled();
  const pull = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/sync/cambios' && url.searchParams.get('entidad') === 'cattle';
  });
  await button.click();
  expect((await pull).status()).toBe(200);
  await expect(button).toBeEnabled();
}

function animalInput(idRancho: string, idAnimal: string) {
  return {
    idRancho, idAnimal, arete: `AUDIT-${idAnimal.slice(0, 8)}`, raza: 'Angus', sexo: 'Hembra',
    fechaIngreso: '2026-11-10', procedencia: 'PROPIO', estado: 'Activo'
  };
}

test('@responsive recupera una sesión con PIN tras 503 → 200 y entrega el mismo alta una sola vez', async ({ page, request }) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'audit-pin' });
  let outage = false;
  let attempts = 0;
  let delayAuthorization = false;
  let releaseAuthorization!: () => void;
  const authorizationGate = new Promise<void>((resolve) => { releaseAuthorization = resolve; });
  const sentOperations: Array<{ idRegistro: string; idOperacion: string }> = [];
  await page.addInitScript(() => {
    window.addEventListener('online', () => document.documentElement.setAttribute('data-online-event', 'true'));
  });
  await page.route('**/api/health', async (route) => {
    if (outage) await route.fulfill({ status: 503, contentType: 'text/plain', body: 'Unavailable' });
    else await route.continue();
  });
  await page.route(/\/api\/auth\/(revalidate|session)$/, async (route) => {
    const isRevalidation = route.request().url().endsWith('/revalidate');
    if (isRevalidation) attempts++;
    if (outage) await route.fulfill({ status: 503, json: { mensaje: 'Unavailable' } });
    else {
      if (isRevalidation && delayAuthorization) await authorizationGate;
      await route.continue();
    }
  });
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/api/sync/operaciones')) {
      sentOperations.push(req.postDataJSON());
    }
  });

  await loginViaUi(page, account.correo, account.contrasena);
  await page.goto('/profile');
  const topbar = page.getByTestId('topbar-sync-status');
  await expect(topbar).toHaveAccessibleName(/En línea/);
  await page.getByLabel('PIN local (6-12 dígitos)').fill('482913');
  await page.getByLabel('Confirmar PIN').fill('482913');
  await page.getByRole('button', { name: 'Activar desbloqueo offline' }).click();
  await page.getByRole('button', { name: 'Bloquear ahora' }).click();
  await expect(page).toHaveURL(/\/unlock$/);

  outage = true;
  const unavailableHealth = page.waitForResponse('**/api/health');
  await resume(page);
  expect((await unavailableHealth).status()).toBe(503);
  const deniedByOutage = page.waitForResponse('**/api/auth/revalidate');
  const fallback = page.waitForResponse('**/api/auth/session');
  await page.getByLabel(/PIN local/i).fill('482913');
  await page.getByRole('button', { name: 'Desbloquear datos locales' }).click();
  expect((await deniedByOutage).status()).toBe(503);
  expect((await fallback).status()).toBe(503);
  await expect(topbar).toHaveAccessibleName(/Sin conexión al servidor/);
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);

  const arete = `AUDIT-PIN-${crypto.randomUUID().slice(0, 8)}`;
  await page.getByRole('button', { name: 'Nuevo Bovino', exact: true }).click();
  await page.locator('#cattle-arete').fill(arete);
  await page.locator('#cattle-sexo').selectOption('Hembra');
  await page.locator('#cattle-raza-select').selectOption('Angus');
  await page.locator('#cattle-procedencia').selectOption('PROPIO');
  await page.getByRole('button', { name: 'Registrar Animal', exact: true }).click();
  await expect(page.getByText(`Animal ${arete} guardado localmente. Pendiente de sincronización.`)).toBeVisible();
  const localId = new URL(page.url()).pathname.split('/').at(-1);
  const saved = await readUserIndexedDb(page, account.idUsuario);
  expect(saved.cattle).toContainEqual(expect.objectContaining({ id: localId }));
  const operation = saved.outbox.find(({ idEntidad }) => idEntidad === localId);
  expect(operation).toMatchObject({ estado: 'pending', idOperacion: expect.any(String) });
  expect((await fetchServerAnimals(request, account.token)).filter((row) => row.arete === arete)).toHaveLength(0);

  await page.evaluate((idUsuario) => {
    localStorage.setItem('farmbovi_session_meta', JSON.stringify({
      idUsuario, expiraEn: new Date(Date.now() + 3600_000).toISOString()
    }));
  }, account.idUsuario);
  outage = false;
  delayAuthorization = true;
  const revalidationRequest = page.waitForRequest('**/api/auth/revalidate');
  const revalidated = page.waitForResponse('**/api/auth/revalidate', { timeout: 15_000 });
  try {
    await resume(page);
    await revalidationRequest;
    await expect(topbar).toHaveAccessibleName(/En línea/);
    await page.getByRole('button', { name: 'Sincronizar datos', exact: true }).click();
    await resume(page);
    expect((await readUserIndexedDb(page, account.idUsuario)).outbox).toContainEqual(
      expect.objectContaining({ idOperacion: operation?.idOperacion, estado: 'pending' })
    );
    expect(sentOperations.filter(({ idRegistro }) => idRegistro === localId)).toHaveLength(0);
    expect((await fetchServerAnimals(request, account.token)).filter((row) => row.arete === arete)).toHaveLength(0);
  } finally {
    releaseAuthorization();
  }
  expect((await revalidated).status()).toBe(200);
  await waitForZeroPendingOutbox(page, account.idUsuario);
  expect(attempts).toBe(2);
  expect(sentOperations.filter(({ idRegistro }) => idRegistro === localId).map(({ idOperacion }) => idOperacion))
    .toEqual([operation?.idOperacion]);
  expect((await fetchServerAnimals(request, account.token)).filter((row) => row.arete === arete))
    .toEqual([expect.objectContaining({ idAnimal: localId })]);
  expect(await page.locator('html').getAttribute('data-online-event')).toBeNull();
});

test('@responsive abre un enlace directo aunque Sync termine sin una copia local', async ({ page, request }) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'audit-direct' });
  const id = crypto.randomUUID();
  const input = animalInput(account.idRancho, id);
  const apiDetail = `**/api/animales/${id}`;
  const serverAnimals = `${E2E_API_URL}/api/animales`;
  let releaseDetail!: () => void;
  const canFetchDetail = new Promise<void>((resolve) => { releaseDetail = resolve; });
  await page.route(apiDetail, async (route) => {
    await canFetchDetail;
    await route.continue();
  });

  await loginViaUi(page, account.correo, account.contrasena);
  try {
    const started = page.waitForRequest(apiDetail);
    await page.goto(`/cattle/${id}`);
    await started;
    await syncCattle(page);
    expect((await readUserIndexedDb(page, account.idUsuario)).cattle.some((row) => row.id === id)).toBe(false);
    const registered = await request.post(serverAnimals, {
      headers: { Authorization: `Bearer ${account.token}` },
      data: input
    });
    expect(registered.status()).toBe(201);
    await expect(page.getByText('Cargando ficha de identificación…')).toBeVisible();
    await expect(page.getByText('Animal no encontrado.')).toHaveCount(0);
    releaseDetail();
    await expect(page.getByRole('heading', { name: new RegExp(input.arete) })).toBeVisible();
    expect((await readUserIndexedDb(page, account.idUsuario)).cattle).toContainEqual(
      expect.objectContaining({ id, estado: 'Activo' })
    );
  } finally {
    releaseDetail();
  }
});

test('@responsive una respuesta HTTP antigua no revierte la venta aplicada por Sync', async ({ page, request }) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'audit-version' });
  const id = crypto.randomUUID();
  const input = animalInput(account.idRancho, id);
  const serverAnimals = `${E2E_API_URL}/api/animales`;
  const headers = { Authorization: `Bearer ${account.token}` };
  const created = await request.post(serverAnimals, { headers, data: input });
  expect(created.status()).toBe(201);
  const oldAnimal = await created.json();
  expect(oldAnimal).toMatchObject({ versionRegistro: 1, estado: 'Activo' });

  const apiDetail = `**/api/animales/${id}`;
  let releaseResponse!: () => void;
  const canRespond = new Promise<void>((resolve) => { releaseResponse = resolve; });
  await page.route(apiDetail, async (route) => {
    await canRespond;
    await route.fulfill({ status: 200, json: oldAnimal });
  });

  await loginViaUi(page, account.correo, account.contrasena);
  await expect.poll(async () => (await readUserIndexedDb(page, account.idUsuario)).cattle)
    .toContainEqual(expect.objectContaining({ id, estado: 'Activo' }));
  try {
    const started = page.waitForRequest(apiDetail);
    await page.goto(`/cattle/${id}`);
    await started;
    const heading = page.getByRole('heading', { name: new RegExp(input.arete) });
    await expect(heading).toContainText('Activo');

    const updated = await request.put(`${serverAnimals}/${id}`, {
      headers,
      data: { ...input, estado: 'Vendido', fechaSalida: '2026-11-12' }
    });
    expect(updated.status()).toBe(204);
    const current = await request.get(`${serverAnimals}/${id}`, { headers });
    expect(await current.json()).toMatchObject({ versionRegistro: 2, estado: 'Vendido' });
    await syncCattle(page);
    await expect(heading).toContainText('Vendido');

    // Observe the IndexedDB read that completes the remote lookup after the delayed response.
    await page.evaluate((animalId) => {
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (key: IDBValidKey | IDBKeyRange) {
        const read = get.call(this, key);
        if (this.name === 'cattle' && this.transaction.mode === 'readonly' && key === animalId) {
          read.addEventListener('success', () => {
            document.documentElement.setAttribute('data-audit-cattle-state', read.result?.estado ?? 'missing');
          });
        }
        return read;
      };
    }, id);
    const finished = page.waitForResponse(apiDetail);
    releaseResponse();
    expect((await finished).status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('data-audit-cattle-state', 'Vendido');
    await expect(heading).toContainText('Vendido');
    expect((await readUserIndexedDb(page, account.idUsuario)).cattle).toContainEqual(
      expect.objectContaining({ id, estado: 'Vendido' })
    );
  } finally {
    releaseResponse();
  }
});
