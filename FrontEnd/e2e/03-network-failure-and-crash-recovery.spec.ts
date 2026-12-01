import { test, expect } from '@playwright/test';
import {
  E2E_API_URL,
  fetchServerAnimals,
  loginViaUi,
  provisionIsolatedAccount,
  readUserIndexedDb,
  setNetworkOnlineState,
  triggerManualSyncUi,
  waitForZeroPendingOutbox
} from './support/e2e-helpers';

test('confirma la baja de una foto cuya respuesta de subida se pierde tras el guardado', async ({ page, context, request }) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'media-delete' });
  await loginViaUi(page, account.correo, account.contrasena);
  await page.goto('/cattle/new');
  const arete = `FOTO-${Date.now()}`;
  await page.locator('#cattle-arete').fill(arete);
  await page.locator('#cattle-sexo').selectOption('Hembra');
  await page.locator('#cattle-raza-select').selectOption('Angus');
  await page.getByRole('button', { name: /Registrar Animal/i }).click();
  await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
  const idAnimal = new URL(page.url()).pathname.split('/').at(-1);
  await waitForZeroPendingOutbox(page, account.idUsuario);

  await page.goto(`/boviscale?animal=${idAnimal}&tipo=FotoPerfil`);
  await expect(page.getByRole('combobox', { name: /Animal Asociado/ })).toContainText(arete);
  await setNetworkOnlineState(context, [page], false);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await page.locator('#boviscale-file-input').setInputFiles({ name: 'registro.png', mimeType: 'image/png', buffer: png });
  await page.getByRole('button', { name: 'Guardar Fotografía' }).click();
  const remove = page.getByRole('button', { name: 'Eliminar fotografía registro.png' });
  await expect(remove).toBeVisible();
  await expect.poll(() => page.getByRole('img', { name: `Fotografía de ${arete}` })
    .evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  const snapshot = () => readUserIndexedDb(page, account.idUsuario);
  const before = (await snapshot()).media.find((item) => item.cattleId === idAnimal);
  expect(before).toMatchObject({ cattleId: idAnimal, syncStatus: 'pending' });
  const mediaId = String(before?.id);
  const uploadOperation = (await snapshot()).outbox.find((op) => op.idEntidad === mediaId);
  expect(uploadOperation).toMatchObject({ entidad: 'media', estado: 'pending' });
  const readRemote = () => request.get(`${E2E_API_URL}/api/media/archivos/${mediaId}`, {
    headers: { Authorization: `Bearer ${account.token}` }
  });

  let release!: () => void;
  const responseHeld = new Promise<void>((resolve) => { release = resolve; });
  let accepted!: (status: number) => void;
  const serverAccepted = new Promise<number>((resolve) => { accepted = resolve; });
  let heldOnce = false;
  await page.route('**/api/media/archivos', async (route) => {
    if (route.request().method() !== 'POST' || heldOnce) { await route.continue(); return; }
    heldOnce = true;
    const response = await route.fetch();
    accepted(response.status());
    await responseHeld;
    await route.abort('failed');
  });

  try {
    await setNetworkOnlineState(context, [page], true);
    expect(await serverAccepted).toBe(201);
    expect(await (await readRemote()).json()).toMatchObject({ idArchivo: mediaId, idAnimal, estado: 'Disponible' });
    const contents = await request.get(`${E2E_API_URL}/api/media/archivos/${mediaId}/contenido`, {
      headers: { Authorization: `Bearer ${account.token}` }
    });
    expect(contents.status()).toBe(200);
    expect(await contents.body()).toEqual(png);
    await remove.click();
    await page.getByRole('button', { name: 'Confirmar Eliminación' }).click();
    await expect(remove).toHaveCount(0);
    const deleting = await snapshot();
    expect(deleting.media.find((item) => item.id === mediaId)).toMatchObject({ syncStatus: 'pending' });
    expect(deleting.outbox.find((op) => op.idEntidad === mediaId && op.idOperacion !== uploadOperation?.idOperacion))
      .toMatchObject({ estado: 'pending' });
  } finally { release(); }

  await expect.poll(async () => (await snapshot()).outbox.find((op) => op.idOperacion === uploadOperation?.idOperacion)?.estado)
    .toBe('unknown_result');
  await triggerManualSyncUi(page);
  await expect.poll(async () => (await (await readRemote()).json()).estado).toBe('Eliminado');
  await expect.poll(async () => (await snapshot()).media.find((item) => item.id === mediaId))
    .toMatchObject({ id: mediaId, syncStatus: 'synced' });
  await waitForZeroPendingOutbox(page, account.idUsuario);
  expect((await request.get(`${E2E_API_URL}/api/media/archivos/${mediaId}/contenido`, {
    headers: { Authorization: `Bearer ${account.token}` }
  })).status()).toBe(404);
});

test.describe('Escenarios E, F, J y K — Cortes de Red en Push, Pérdida de Respuesta y Cierre Abrupto', () => {
  test('E y F: recupera pérdida de red antes de llegar al servidor (E) y pérdida de respuesta tras guardado en servidor sin duplicar (F)', async ({
    page,
    context,
    request
  }) => {
    const account = await provisionIsolatedAccount(request, { prefix: 'netfail' });
    await loginViaUi(page, account.correo, account.contrasena);
    await page.goto('/cattle');
    await waitForZeroPendingOutbox(page, account.idUsuario);

    // =========================================================================
    // ESCENARIO E: Perder Internet DURANTE un Push (el servidor NO recibe la op)
    // =========================================================================
    const areteE = `NET-E-${Date.now().toString().slice(-5)}`;
    let interceptedPreCommit = 0;

    // 1. Crear offline para encolar en Outbox (POST /api/sync/operaciones al reconectar)
    await page.goto('/cattle/new');
    await expect(page.locator('#cattle-arete')).toBeVisible();
    await setNetworkOnlineState(context, [page], false);
    await page.locator('#cattle-arete').fill(areteE);
    await page.locator('#cattle-sexo').selectOption('Hembra');
    await page.locator('#cattle-raza-select').selectOption('Angus');
    await page.getByRole('button', { name: /Registrar Animal/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    const animalIdE = new URL(page.url()).pathname.split('/').at(-1);

    // 2. Interceptar el primer POST /api/sync/operaciones abortando conexión antes de llegar al servidor
    await page.route('**/api/sync/operaciones', async (route) => {
      if (route.request().method() === 'POST' && interceptedPreCommit === 0) {
        interceptedPreCommit++;
        await route.abort('internetdisconnected');
        return;
      }
      await route.continue();
    });

    // 3. Reconectar -> Push inicia y sufre corte de red
    await setNetworkOnlineState(context, [page], true);
    await expect.poll(() => interceptedPreCommit, { timeout: 15_000 }).toBe(1);

    const midSnapE = await readUserIndexedDb(page, account.idUsuario);
    expect(midSnapE.cattle.some((c) => c.id === animalIdE)).toBe(true);
    await expect(page.getByText(areteE, { exact: true }).first()).toBeVisible();
    expect(
      midSnapE.outbox.some((op) => op.entidad === 'cattle' && op.estado !== 'confirmed')
    ).toBe(true);

    // 4. Quitar corte de red y recuperar -> reconcilia NOT_FOUND y reenvía con mismo idOperacion
    await page.unroute('**/api/sync/operaciones');
    await triggerManualSyncUi(page);
    await waitForZeroPendingOutbox(page, account.idUsuario);

    const serverAfterE = await fetchServerAnimals(request, account.token);
    expect(serverAfterE.filter((a) => a.arete === areteE)).toHaveLength(1);

    // =========================================================================
    // ESCENARIO F: Perder la RESPUESTA después de que el servidor REAL guarda la op
    // =========================================================================
    const areteF = `NET-F-${Date.now().toString().slice(-5)}`;
    let committedThenDropped = 0;
    let verifiedIdempotentOrReconciled = false;

    const onSyncResponse = async (res: import('@playwright/test').Response) => {
      const url = res.url();
      if (!url.includes('/api/sync/operaciones')) return;
      if (res.request().method() === 'GET' && res.status() === 200) {
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (body?.aplicada === true) {
          verifiedIdempotentOrReconciled = true;
        }
      } else if (res.request().method() === 'POST' && res.status() === 200) {
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (body?.duplicadoIgnorado === true) {
          verifiedIdempotentOrReconciled = true;
        }
      }
    };
    page.on('response', onSyncResponse);

    await page.goto('/cattle/new');
    await expect(page.locator('#cattle-arete')).toBeVisible();
    await setNetworkOnlineState(context, [page], false);
    await page.locator('#cattle-arete').fill(areteF);
    await page.locator('#cattle-sexo').selectOption('Macho');
    await page.locator('#cattle-raza-select').selectOption('Brahman');
    await page.getByRole('button', { name: /Registrar Animal/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    const animalIdF = new URL(page.url()).pathname.split('/').at(-1);

    await page.route('**/api/sync/operaciones', async (route) => {
      if (route.request().method() === 'POST' && committedThenDropped === 0) {
        // Reenviar la petición REAL al Backend .NET 10 para que guarde en MariaDB
        const realResponse = await route.fetch();
        expect(realResponse.status()).toBe(201);
        committedThenDropped++;
        // Simular caída de conexión justo cuando el servidor ya guardó pero la respuesta no llega al cliente
        await setNetworkOnlineState(context, [page], false);
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await setNetworkOnlineState(context, [page], true);
    await expect.poll(() => committedThenDropped, { timeout: 15_000 }).toBe(1);

    // Confirmar que el servidor YA tiene el registro persistido y el cliente quedó en unknown_result
    const serverRightAfterDrop = await fetchServerAnimals(request, account.token);
    expect(serverRightAfterDrop.filter((a) => a.arete === areteF)).toHaveLength(1);

    await expect
      .poll(
        async () => {
          const snap = await readUserIndexedDb(page, account.idUsuario);
          return snap.outbox.some((op) => op.entidad === 'cattle' && op.estado === 'unknown_result');
        },
        { timeout: 10_000, message: 'Expected dropped-response operation to enter unknown_result' }
      )
      .toBe(true);

    // Quitar corte y reconectar -> reconcilia vía GET /api/sync/operaciones/{id} (aplicada: true) sin duplicar
    await page.unroute('**/api/sync/operaciones');
    await setNetworkOnlineState(context, [page], true);
    await waitForZeroPendingOutbox(page, account.idUsuario);
    page.off('response', onSyncResponse);

    const serverAfterF = await fetchServerAnimals(request, account.token);
    expect(serverAfterF.filter((a) => a.arete === areteF)).toHaveLength(1);

    const localAfterF = await readUserIndexedDb(page, account.idUsuario);
    expect(localAfterF.cattle.filter((c) => c.id === animalIdF)).toHaveLength(1);
    expect(localAfterF.cattle.find((c) => c.id === animalIdF)?.syncStatus).toBe('synced');
    await expect(page.getByText(areteF, { exact: true }).first()).toBeVisible();
    expect(verifiedIdempotentOrReconciled).toBe(true);
  });

  test('J y K: cierra la aplicación abruptamente durante una sincronización (J) y la recupera al reabrirla (K)', async ({
    browser,
    request
  }) => {
    const account = await provisionIsolatedAccount(request, { prefix: 'crash' });
    const ctx = await browser.newContext({ serviceWorkers: 'allow' });

    try {
      const page1 = await ctx.newPage();
      await loginViaUi(page1, account.correo, account.contrasena);
      await page1.goto('/cattle');
      await waitForZeroPendingOutbox(page1, account.idUsuario);

      const areteCrash = `CRASH-${Date.now().toString().slice(-5)}`;
      let pushStartedResolve: (() => void) | null = null;
      const pushStarted = new Promise<void>((resolve) => {
        pushStartedResolve = resolve;
      });

      // Crear animal offline para que entre a Outbox
      await page1.goto('/cattle/new');
      await expect(page1.locator('#cattle-arete')).toBeVisible();
      await setNetworkOnlineState(ctx, [page1], false);
      await page1.locator('#cattle-arete').fill(areteCrash);
      await page1.locator('#cattle-sexo').selectOption('Hembra');
      await page1.locator('#cattle-raza-select').selectOption('Holstein');
      await page1.getByRole('button', { name: /Registrar Animal/i }).click();
      await page1.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);

      // Mantener el Push en vuelo para cerrar la pestaña exactamente en medio de la sincronización
      await page1.route('**/api/sync/operaciones', async (route) => {
        if (route.request().method() === 'POST') {
          pushStartedResolve?.();
          await new Promise(() => undefined);
          return;
        }
        await route.continue();
      });

      // Reconectar para iniciar el Push y esperar determinísticamente a que esté en vuelo
      await setNetworkOnlineState(ctx, [page1], true);
      await pushStarted;

      // ESCENARIO J: Cierre abrupto de la pestaña durante el Push activo
      await page1.close();

      // ESCENARIO K: Reabrir la aplicación en una nueva pestaña del mismo navegador
      const page2 = await ctx.newPage();
      await page2.goto('/dashboard');

      if (page2.url().includes('/login')) {
        await loginViaUi(page2, account.correo, account.contrasena);
      } else {
        await expect(page2.getByRole('heading', { name: /Resumen del Rancho/i })).toBeVisible();
      }

      // La operación interrumpida en 'processing' debe recuperarse y sincronizarse al servidor real
      await triggerManualSyncUi(page2);
      await waitForZeroPendingOutbox(page2, account.idUsuario);

      await page2.goto('/cattle');
      await expect(page2.getByText(areteCrash)).toBeVisible();

      const serverAnimals = await fetchServerAnimals(request, account.token);
      expect(serverAnimals.filter((a) => a.arete === areteCrash)).toHaveLength(1);
    } finally {
      await ctx.close();
    }
  });
});
