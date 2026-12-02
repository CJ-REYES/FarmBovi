import { readdirSync, readFileSync } from 'node:fs';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { LocalMedia } from '../src/lib/database/schema';
import {
  E2E_API_URL,
  E2E_APP_URL,
  loginViaUi,
  provisionIsolatedAccount,
  readUserIndexedDb,
  setNetworkOnlineState,
  waitForZeroPendingOutbox,
  type ProvisionedUser
} from './support/e2e-helpers';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function authHeaders(account: ProvisionedUser) {
  return { Authorization: `Bearer ${account.token}` };
}

async function createAnimal(request: APIRequestContext, account: ProvisionedUser) {
  const idAnimal = crypto.randomUUID();
  const arete = `AUD2-${idAnimal.slice(0, 8)}`;
  const created = await request.post(`${E2E_API_URL}/api/animales`, {
    headers: authHeaders(account),
    data: {
      idAnimal, arete, idRancho: account.idRancho,
      sexo: 'Hembra', raza: 'Angus', procedencia: 'PROPIO', estado: 'Activo', fechaIngreso: '2026-11-10'
    }
  });
  expect(created.status(), await created.text()).toBe(201);
  return { idAnimal, arete, initial: await created.json() };
}

async function prepareHistoricalProfile(page: Page, photoId: string, remoteAnimalId: string) {
  const assets = new URL('../dist/assets/', import.meta.url);
  const databaseChunk = readdirSync(assets).find((name) =>
    name.endsWith('.js') && readFileSync(new URL(name, assets), 'utf8').includes('GanaBiviPrivateRows')
  );
  if (!databaseChunk) throw new Error('No se encontró el módulo de IndexedDB del artefacto de prueba.');
  await page.evaluate(async ({ databaseChunk, photoId, remoteAnimalId }) => {
    // Usar el escritor cifrado de la app. Los índices forman parte del cifrado autenticado.
    const bundle = await import('/assets/' + databaseChunk);
    const db = Object.values(bundle).find((value) =>
      value && typeof value === 'object' && 'media' in value && 'outbox' in value
    ) as {
      media: { update(id: string, changes: Partial<LocalMedia>): Promise<number> };
    } | undefined;
    if (await db?.media.update(photoId, { cattleId: remoteAnimalId, idEntidadRelacionada: remoteAnimalId }) !== 1) {
      throw new Error('No se pudo preparar el vínculo histórico de la foto.');
    }
  }, { databaseChunk, photoId, remoteAnimalId });
}

async function enrollPin(page: Page) {
  await page.goto('/profile');
  await page.getByLabel('PIN local (6-12 dígitos)').fill('482913');
  await page.getByLabel('Confirmar PIN').fill('482913');
  await page.getByRole('button', { name: 'Activar desbloqueo offline' }).click();
  await expect(page.getByRole('button', { name: 'Bloquear ahora' })).toBeVisible();
}

async function unlockPin(page: Page) {
  await expect(page).toHaveURL(/\/unlock$/);
  await page.getByLabel(/PIN local/i).fill('482913');
  await page.getByRole('button', { name: 'Desbloquear datos locales' }).click();
  await expect(page).not.toHaveURL(/\/unlock$/);
}

async function syncCattleAtRanch(page: Page, ranchId: string) {
  const button = page.getByRole('button', { name: 'Sincronizar datos' });
  await expect(button).toBeEnabled();
  const pulled = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/sync/cambios' &&
      url.searchParams.get('entidad') === 'cattle' && url.searchParams.get('idRancho') === ranchId;
  });
  await button.click();
  expect((await pulled).status()).toBe(200);
  await expect(button).toBeEnabled();
}

test.describe('traslado de un bovino abierto', () => {
  test.use({ serviceWorkers: 'block' });

  for (const lateStatus of [200, 404]) {
    test(`@responsive Sync retira la ficha y descarta HTTP ${lateStatus} tardío; el destino autorizado reaparece`, async ({ request, page }) => {
      const account = await provisionIsolatedAccount(request, { prefix: 'audit-scope' });
      const headers = authHeaders(account);
      const destination = crypto.randomUUID();
      const ranchName = `Destino ${destination.slice(0, 8)}`;
      expect((await request.post(`${E2E_API_URL}/api/ranchos`, {
        headers, data: { idRancho: destination, nombre: ranchName, estado: 'Activo', ubicacionGeneral: 'Norte' }
      })).status()).toBe(201);
      const { idAnimal, arete, initial } = await createAnimal(request, account);
      const profile = await request.post(`${E2E_API_URL}/api/media/archivos`, {
        headers, multipart: {
          idArchivo: crypto.randomUUID(), idRancho: account.idRancho, idAnimal, tipo: 'FotoPerfil',
          archivo: { name: 'anterior.png', mimeType: 'image/png', buffer: png }
        }
      });
      expect(profile.status(), await profile.text()).toBe(201);

      let enableDestination = false;
      await page.route('**/api/animales', async (route) => {
        if (enableDestination) return route.continue();
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const animals = await response.json() as Array<{ idRancho: string }>;
        await route.fulfill({ response, json: animals.filter((row) => row.idRancho !== destination) });
      });
      await page.route('**/api/sync/cambios?*', async (route) => {
        const query = new URL(route.request().url()).searchParams;
        if (!enableDestination && query.get('entidad') === 'cattle' && query.get('idRancho') === destination) {
          await route.fulfill({ json: {
            entidad: 'cattle', cambios: [], siguienteCursorOpaco: null, hayMasPaginas: false, fechaServidor: new Date().toISOString()
          } });
        } else await route.continue();
      });
      let releaseDetail!: () => void;
      const delayed = new Promise<void>((resolve) => { releaseDetail = resolve; });
      const detailUrl = `**/api/animales/${idAnimal}`;
      await page.route(detailUrl, async (route) => {
        await delayed;
        await route.fulfill({ status: lateStatus, json: lateStatus === 200 ? initial : { title: 'No encontrado' } });
      });

      await loginViaUi(page, account.correo, account.contrasena);
      await expect.poll(async () => (await readUserIndexedDb(page, account.idUsuario)).cattle)
        .toContainEqual(expect.objectContaining({ id: idAnimal, ranchId: account.idRancho }));
      try {
        const lookup = page.waitForRequest(detailUrl);
        await page.goto(`/cattle/${idAnimal}`);
        await lookup;
        const heading = page.getByRole('heading', { level: 1, name: new RegExp(arete) });
        await expect(heading).toBeVisible();
        const photoButton = page.getByRole('button', { name: `Ampliar foto de perfil de ${arete}` });
        await expect(photoButton).toBeVisible();
        await expect(page.getByRole('button', { name: 'Editar', exact: true })).toBeVisible();

        const transferred = await request.post(`${E2E_API_URL}/api/movimientos-animales/traslado-rancho/animal`, {
          headers, data: { idAnimal, idRanchoDestino: destination }
        });
        expect(transferred.status(), await transferred.text()).toBe(200);
        await syncCattleAtRanch(page, account.idRancho);
        const withdrawn = page.getByRole('alert').filter({ hasText: 'ya no está disponible en el rancho autorizado' });
        await expect(withdrawn).toBeVisible();
        await expect(heading).toHaveCount(0);
        await expect(photoButton).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Editar', exact: true })).toHaveCount(0);

        const finished = page.waitForResponse(detailUrl);
        releaseDetail();
        expect((await finished).status()).toBe(lateStatus);
        await expect(withdrawn).toBeVisible();
        expect((await readUserIndexedDb(page, account.idUsuario)).cattle).not.toContainEqual(expect.objectContaining({ id: idAnimal }));

        enableDestination = true;
        await syncCattleAtRanch(page, destination);
        await expect(heading).toBeVisible();
        await expect(page.getByText(ranchName, { exact: true }).last()).toBeVisible();
        expect((await readUserIndexedDb(page, account.idUsuario)).cattle.filter((row) => row.id === idAnimal))
          .toEqual([expect.objectContaining({ ranchId: destination })]);
      } finally {
        releaseDetail();
      }
    });
  }
});

test('los permisos de dos cuentas siguen al expediente y el destino envía un pesaje y una foto', async ({ browser, request }) => {
  test.setTimeout(90_000);
  const admin = await provisionIsolatedAccount(request, { prefix: 'transfer-permissions' });
  const headers = authHeaders(admin);
  const destination = crypto.randomUUID();
  const createRanch = await request.post(`${E2E_API_URL}/api/ranchos`, {
    headers, data: { idRancho: destination, nombre: 'Destino de la prueba', estado: 'Activo', ubicacionGeneral: 'Norte' }
  });
  expect(createRanch.status(), await createRanch.text()).toBe(201);
  const { idAnimal, arete } = await createAnimal(request, admin);

  async function ranchAccount(ranchId: string, rol: 'Consulta' | 'Operador') {
    const correo = `exclusivo-${crypto.randomUUID()}@example.test`;
    const contrasena = 'Fixture-Scope-Bovino-81!';
    const signup = await request.post(`${E2E_API_URL}/api/auth/register`, {
      headers: { Origin: E2E_APP_URL }, data: { correo, contrasena, nombre: `Personal ${rol}` }
    });
    expect(signup.status(), await signup.text()).toBe(201);
    const { idUsuario } = await signup.json();
    const login = await request.post(`${E2E_API_URL}/api/auth/login`, {
      headers: { Origin: E2E_APP_URL }, data: { correo, contrasena, idDispositivo: crypto.randomUUID() }
    });
    expect(login.status(), await login.text()).toBe(200);
    const { token } = await login.json();
    const invitation = await request.post(`${E2E_API_URL}/api/personal-rancho/${ranchId}/invitaciones`, {
      headers, data: { idDestinatario: idUsuario, rol }
    });
    expect(invitation.status(), await invitation.text()).toBe(201);
    const { codigo } = await invitation.json();
    const accepted = await request.post(`${E2E_API_URL}/api/personal-rancho/invitaciones/aceptar`, {
      headers: { Authorization: `Bearer ${token}` }, data: { codigo }
    });
    expect(accepted.status(), await accepted.text()).toBe(200);
    return { idUsuario, correo, contrasena, token, idRancho: ranchId };
  }

  const reader = await ranchAccount(admin.idRancho, 'Consulta');
  const writer = await ranchAccount(destination, 'Operador');
  const originContext = await browser.newContext({ baseURL: E2E_APP_URL, serviceWorkers: 'block' });
  const destinationContext = await browser.newContext({ baseURL: E2E_APP_URL, serviceWorkers: 'block' });
  try {
    const originPage = await originContext.newPage();
    const destinationPage = await destinationContext.newPage();
    await loginViaUi(originPage, reader.correo, reader.contrasena);
    await originPage.goto(`/cattle/${idAnimal}`);
    await expect(originPage.getByRole('heading', { level: 1, name: new RegExp(arete) })).toBeVisible();
    await expect(originPage.getByRole('button', { name: 'Subir foto', exact: true })).toHaveCount(0);

    const moved = await request.post(`${E2E_API_URL}/api/movimientos-animales/traslado-rancho/animal`, {
      headers, data: { idAnimal, idRanchoDestino: destination }
    });
    expect(moved.status(), await moved.text()).toBe(200);
    await syncCattleAtRanch(originPage, admin.idRancho);
    await expect(originPage.getByRole('alert').filter({ hasText: 'ya no está disponible en el rancho autorizado' })).toBeVisible();
    const originDetail = await request.get(`${E2E_API_URL}/api/animales/${idAnimal}`, {
      headers: { Authorization: `Bearer ${reader.token}` }
    });
    expect(originDetail.status()).toBe(404);

    await loginViaUi(destinationPage, writer.correo, writer.contrasena);
    await destinationPage.goto(`/cattle/${idAnimal}`);
    await expect(destinationPage.getByRole('heading', { level: 1, name: new RegExp(arete) })).toBeVisible();
    await destinationPage.getByLabel('Seleccionar foto de perfil').setInputFiles({
      name: 'foto-destino.png', mimeType: 'image/png', buffer: png
    });
    await destinationPage.getByRole('button', { name: 'Confirmar foto de perfil' }).click();
    await expect(destinationPage.getByRole('img', { name: `Foto de perfil de ${arete}`, exact: true })).toBeVisible();
    await destinationPage.getByRole('link', { name: 'Pesajes', exact: true }).click();
    await destinationPage.getByRole('button', { name: 'Registrar Pesaje Oficial' }).first().click();
    const weighing = destinationPage.getByRole('dialog');
    await weighing.getByRole('combobox', { name: /^Animal/i }).click();
    await weighing.getByRole('option', { name: new RegExp(arete) }).click();
    await weighing.getByLabel(/Peso Real de Báscula/i).fill('432.5');
    await weighing.getByLabel(/Fuente \/ Báscula/i).fill('Báscula del destino');
    await weighing.getByLabel(/^Responsable/i).fill('Operador de destino');
    await weighing.getByRole('button', { name: 'Guardar Pesaje' }).click();
    await expect(weighing).toBeHidden();
    await waitForZeroPendingOutbox(destinationPage, writer.idUsuario);
    const read = { headers: { Authorization: `Bearer ${writer.token}` } };
    const photos = await request.get(`${E2E_API_URL}/api/media/archivos?idAnimal=${idAnimal}&idRancho=${destination}`, read);
    expect(photos.status(), await photos.text()).toBe(200);
    expect(await photos.json()).toEqual([expect.objectContaining({ idAnimal, nombreArchivo: 'foto-destino.png' })]);
    const weights = await request.get(`${E2E_API_URL}/api/sync/cambios?entidad=weighings&idRancho=${destination}`, read);
    expect(weights.status(), await weights.text()).toBe(200);
    expect((await weights.json()).cambios).toEqual([expect.objectContaining({
      datos: expect.objectContaining({ idAnimal, pesoRealKg: 432.5, origenPesaje: 'manual' })
    })]);
  } finally {
    await Promise.all([originContext.close(), destinationContext.close()]);
  }
});

test.describe('fotografía desde el expediente y BoviScale', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('@responsive toma una foto de perfil, permite cancelar y reemplazar offline, y envía la operación guardada', async ({ browserName, context, page, request }, testInfo) => {
    await context.grantPermissions(['camera']);
    await page.addInitScript(() => {
      if (!navigator.mediaDevices) return;
      const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async (options: MediaStreamConstraints) => {
        const canvas = document.createElement('canvas');
        canvas.width = 96;
        canvas.height = 64;
        const ctx = canvas.getContext('2d')!;
        const draw = () => {
          ctx.fillStyle = 'forestgreen';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        };
        draw();
        const synthetic = typeof canvas.captureStream === 'function';
        const stream = synthetic ? canvas.captureStream(10) : await getUserMedia(options);
        const repaint = synthetic ? setInterval(draw, 80) : undefined;
        for (const track of stream.getTracks()) {
          const stop = track.stop.bind(track);
          track.stop = () => {
            clearInterval(repaint);
            stop();
          };
        }
        return stream;
      } });
    });

    const account = await provisionIsolatedAccount(request, { prefix: 'audit-profile' });
    const { idAnimal, arete } = await createAnimal(request, account);
    const headers = authHeaders(account);
    await loginViaUi(page, account.correo, account.contrasena);
    await enrollPin(page);
    await page.goto(`/cattle/${idAnimal}`);
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    if (!await page.evaluate(() => Boolean(navigator.serviceWorker.controller))) await page.reload();
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    const cameraButton = page.getByRole('button', { name: 'Tomar foto de perfil' });
    const uploadButton = page.getByRole('button', { name: 'Subir foto', exact: true });
    const profileImage = page.getByRole('img', { name: `Foto de perfil de ${arete}`, exact: true });
    const openFile = page.getByLabel('Seleccionar foto de perfil');
    const confirm = page.getByRole('button', { name: 'Confirmar foto de perfil' });

    await cameraButton.focus();
    await page.keyboard.press('Enter');
    const captureFrame = page.getByRole('button', { name: 'Capturar foto', exact: true });
    const cameraError = page.getByRole('alert').filter({ hasText: /cámara/i });
    await expect(captureFrame.or(cameraError)).toBeVisible();
    const cameraUnavailable = browserName === 'webkit' && await cameraError.isVisible();
    if (cameraUnavailable) {
      testInfo.annotations.push({ type: 'camera', description: 'WebKit sin dispositivo de captura. Se verificó el selector de archivos.' });
      const encoded = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 2;
        canvas.height = 2;
        const paint = canvas.getContext('2d')!;
        paint.fillStyle = 'forestgreen';
        paint.fillRect(0, 0, 2, 2);
        return canvas.toDataURL('image/png').split(',')[1];
      });
      await openFile.setInputFiles({ name: 'perfil-inicial.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') });
    } else {
      await expect(captureFrame).toBeEnabled();
      await page.getByLabel('Vista de la cámara').evaluate((video: HTMLVideoElement) => {
        const fixture = window as Window & { auditCameraTrack?: MediaStreamTrack };
        fixture.auditCameraTrack = (video.srcObject as MediaStream).getVideoTracks()[0];
      });
      await captureFrame.click();
    }
    await expect(page.getByRole('img', { name: 'Vista previa de la foto de perfil' })).toBeVisible();
    if (!cameraUnavailable) {
      await expect.poll(() => page.evaluate(() => {
        const fixture = window as Window & { auditCameraTrack?: MediaStreamTrack };
        return fixture.auditCameraTrack?.readyState;
      })).toBe('ended');
    }
    await confirm.click();
    await expect(profileImage).toBeVisible();
    await expect(cameraButton).toBeVisible();
    await expect(uploadButton).toBeVisible();
    await expect.poll(async () => (await readUserIndexedDb(page, account.idUsuario)).media)
      .toContainEqual(expect.objectContaining({ tipo: 'FotoPerfil', estadoArchivo: 'subido' }));
    const onlinePhoto = (await readUserIndexedDb(page, account.idUsuario)).media.find((row) => row.tipo === 'FotoPerfil');
    expect(onlinePhoto).toMatchObject({ cattleId: idAnimal, ranchId: account.idRancho });
    await expect(page.getByTestId('topbar-sync-status')).toHaveAttribute('data-sync-state', 'synced');

    await setNetworkOnlineState(context, [page], false);
    if (!cameraUnavailable) {
      await cameraButton.click();
      await expect(page.getByRole('dialog', { name: 'Cámara para la foto de perfil' })).toBeVisible();
      await page.getByRole('button', { name: 'Cancelar', exact: true }).click();
    }
    if (browserName === 'chromium') {
      await page.evaluate(() => {
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
          configurable: true,
          value: async () => { throw new DOMException('Permiso denegado', 'NotAllowedError'); }
        });
      });
      await cameraButton.click();
      await expect(page.getByRole('alert').filter({ hasText: /cámara/i })).toBeVisible();
    }
    await expect(uploadButton).toBeEnabled();
    await uploadButton.focus();
    const chooserPromise = page.waitForEvent('filechooser');
    await page.keyboard.press('Enter');
    await (await chooserPromise).setFiles({ name: 'sin-guardar.png', mimeType: 'image/png', buffer: png });
    await expect(confirm).toBeVisible();
    await page.getByRole('button', { name: 'Cancelar', exact: true }).click();
    expect((await readUserIndexedDb(page, account.idUsuario)).media.map((row) => row.id)).toEqual([onlinePhoto?.id]);

    await openFile.setInputFiles({ name: 'perfil-reemplazo.png', mimeType: 'image/png', buffer: png });
    await confirm.click();
    await expect(page.getByText('Guardada en este dispositivo · Pendiente de sincronizar', { exact: true })).toBeVisible();
    const saved = await readUserIndexedDb(page, account.idUsuario);
    const replacement = saved.media.find((row) => row.id !== onlinePhoto?.id);
    const uploadOperation = saved.outbox.find((op) => op.idEntidad === replacement?.id);
    expect(replacement).toMatchObject({ tipo: 'FotoPerfil', estadoArchivo: 'pendiente_subida', cattleId: idAnimal });
    expect(uploadOperation).toMatchObject({ idOperacion: expect.any(String), estado: 'pending' });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await unlockPin(page);
    await expect(profileImage).toBeVisible();
    await page.getByRole('button', { name: 'Volver al inventario', exact: true }).click();
    await expect(page.getByRole('img', { name: `Foto de ${arete}`, exact: true })).toBeVisible();
    await page.getByRole('link', { name: `Ver expediente de ${arete}` }).click();
    await expect(profileImage).toBeVisible();
    await expect.poll(() => profileImage.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
    expect((await readUserIndexedDb(page, account.idUsuario)).outbox).toContainEqual(
      expect.objectContaining({ idOperacion: uploadOperation?.idOperacion, estado: 'pending' })
    );

    const heldSyncLock = await page.evaluate(async () => {
      if (!navigator.locks) return false;
      const fixture = window as Window & { releaseAuditSyncLock?: () => void };
      await new Promise<void>((acquired) => {
        void navigator.locks.request('farmbovi-offline-sync-cycle', async () => {
          const held = new Promise<void>((release) => { fixture.releaseAuditSyncLock = release; });
          acquired();
          await held;
        });
      });
      return true;
    });
    try {
      const authorization = page.waitForResponse('**/api/auth/revalidate');
      await setNetworkOnlineState(context, [page], true);
      expect((await authorization).status()).toBe(200);
      if (heldSyncLock) {
        await expect.poll(() => page.evaluate(async () =>
          (await navigator.locks.query()).pending?.some((lock) => lock.name === 'farmbovi-offline-sync-cycle')
        )).toBe(true);
      }
      expect((await readUserIndexedDb(page, account.idUsuario)).outbox).toContainEqual(
        expect.objectContaining({ idOperacion: uploadOperation?.idOperacion, estado: 'pending' })
      );
    } finally {
      await page.evaluate(() => {
        const fixture = window as Window & { releaseAuditSyncLock?: () => void };
        fixture.releaseAuditSyncLock?.();
      });
    }
    await waitForZeroPendingOutbox(page, account.idUsuario, 25_000);
    expect((await readUserIndexedDb(page, account.idUsuario)).outbox).toContainEqual(
      expect.objectContaining({ idOperacion: uploadOperation?.idOperacion, idEntidad: replacement?.id, estado: 'confirmed' })
    );
    const photos = await request.get(`${E2E_API_URL}/api/media/archivos?idRancho=${account.idRancho}&idAnimal=${idAnimal}`, { headers });
    expect(photos.status()).toBe(200);
    expect((await photos.json()).filter((row: { nombreArchivo: string }) => row.nombreArchivo === 'perfil-reemplazo.png'))
      .toEqual([expect.objectContaining({ idArchivo: replacement?.id, tipo: 'FotoPerfil' })]);
    const media = await request.get(`${E2E_API_URL}/api/media/archivos/${replacement?.id}/contenido`, { headers });
    expect(await media.body()).toEqual(png);

    await page.goto(`/boviscale?animal=${idAnimal}&tipo=FotoPerfil`);
    await expect(page.getByText('Fotografías Guardadas (0)')).toBeVisible();
    await expect(page.getByText('Foto de perfil', { exact: true })).toHaveCount(0);
    const forbidden = await request.post(`${E2E_API_URL}/api/boviscale/estimaciones`, {
      headers, data: { idSolicitud: crypto.randomUUID(), idAnimal, idArchivo: replacement?.id, idRancho: account.idRancho }
    });
    expect(forbidden.status()).toBe(400);
  });

  test('@responsive reactiva A histórica después de B, conserva dos archivos y permite ver A offline en otro dispositivo', async ({ page, browser, context, request }) => {
    const account = await provisionIsolatedAccount(request, { prefix: 'profile-select' });
    const { idAnimal, arete } = await createAnimal(request, account);
    const localId = crypto.randomUUID();
    const path = `/cattle/${localId}`;
    const headers = authHeaders(account);
    await page.addInitScript(({ localId, idAnimal }) => {
      const fromServer = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
        if (url.pathname === '/api/media/archivos' && init?.method === 'POST' && init.body instanceof FormData) {
          const ids = JSON.parse(sessionStorage.getItem('auditProfileBinaryUploads') ?? '[]') as string[];
          ids.push(String(init.body.get('idArchivo')));
          sessionStorage.setItem('auditProfileBinaryUploads', JSON.stringify(ids));
        }
        // El Pull de este dispositivo conserva el UUID local que ya tenía el bovino.
        if (url.pathname === '/api/animales' && (init?.method ?? 'GET') === 'GET') {
          return new Response('[]', { headers: { 'Content-Type': 'application/json' } });
        }
        const response = await fromServer(input, init);
        if (url.pathname !== '/api/sync/cambios' || url.searchParams.get('entidad') !== 'cattle' || !response.ok) return response;
        const result = await response.json();
        for (const change of result.cambios) {
          if (change.remoteId === idAnimal) change.clientUuid = localId;
        }
        return new Response(JSON.stringify(result), { status: response.status, headers: { 'Content-Type': 'application/json' } });
      };
    }, { localId, idAnimal });
    await loginViaUi(page, account.correo, account.contrasena);
    await expect.poll(async () => (await readUserIndexedDb(page, account.idUsuario)).cattle)
      .toContainEqual(expect.objectContaining({ id: localId, remoteId: idAnimal }));
    await enrollPin(page);
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1, name: new RegExp(arete) })).toBeVisible();
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    const b = Buffer.from(await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 3;
      canvas.height = 2;
      return canvas.toDataURL('image/png').split(',')[1];
    }), 'base64');
    const file = page.getByLabel('Seleccionar foto de perfil');
    const confirm = page.getByRole('button', { name: 'Confirmar foto de perfil' });
    const active = page.getByRole('img', { name: `Foto de perfil de ${arete}`, exact: true });
    for (const [name, buffer, width] of [['a.png', png, 1], ['b.png', b, 3]] as const) {
      await file.setInputFiles({ name, buffer, mimeType: 'image/png' });
      await confirm.click();
      await expect.poll(() => active.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(width);
      await waitForZeroPendingOutbox(page, account.idUsuario);
    }

    const mediaUrl = `${E2E_API_URL}/api/media/archivos?idRancho=${account.idRancho}&idAnimal=${idAnimal}`;
    const before = await (await request.get(mediaUrl, { headers })).json() as Array<{
      nombreArchivo: string; idArchivo: string; fechaCaptura: string; fechaSeleccionPerfil: string;
    }>;
    expect(before).toHaveLength(2);
    const first = before.find((photo) => photo.nombreArchivo === 'a.png')!;
    const second = before.find((photo) => photo.nombreArchivo === 'b.png')!;
    expect(first).toMatchObject({ fechaCaptura: expect.any(String) });
    const binaryUploads = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('auditProfileBinaryUploads') ?? '[]'));
    expect(await binaryUploads()).toEqual([first.idArchivo, second.idArchivo]);

    await setNetworkOnlineState(context, [page], false);
    await prepareHistoricalProfile(page, first.idArchivo, idAnimal);
    expect((await readUserIndexedDb(page, account.idUsuario)).media).toContainEqual(expect.objectContaining({
      id: first.idArchivo, cattleId: idAnimal, ranchId: account.idRancho,
      _ganabiviEncrypted: expect.objectContaining({ attachment: expect.anything() })
    }));
    await file.setInputFiles({ name: 'a-otra-vez.png', buffer: png, mimeType: 'image/png' });
    await confirm.click();
    await expect.poll(() => active.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
    await expect(page.getByText('Guardada en este dispositivo · Pendiente de sincronizar', { exact: true })).toBeVisible();
    const selected = await readUserIndexedDb(page, account.idUsuario);
    expect(selected.media.map((row) => row.id).sort()).toEqual([first.idArchivo, second.idArchivo].sort());
    const queued = selected.outbox.filter((op) => op.estado === 'pending');
    expect(queued).toEqual([expect.objectContaining({
      idOperacion: expect.any(String), entidad: 'media', idEntidad: first.idArchivo
    })]);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await unlockPin(page);
    await expect.poll(() => active.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
    await page.getByRole('button', { name: 'Volver al inventario', exact: true }).click();
    const thumbnail = page.getByRole('img', { name: `Foto de ${arete}`, exact: true }).first();
    await expect.poll(() => thumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
    await page.getByRole('link', { name: `Ver expediente de ${arete}` }).click();
    await expect.poll(() => active.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
    const selectionResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/media/archivos/${first.idArchivo}/seleccion-perfil` &&
      response.request().method() === 'PUT'
    );
    await setNetworkOnlineState(context, [page], true);
    expect((await selectionResponse).status()).toBe(200);
    await waitForZeroPendingOutbox(page, account.idUsuario, 25_000);
    expect((await readUserIndexedDb(page, account.idUsuario)).outbox).toContainEqual(expect.objectContaining({
      idOperacion: queued[0].idOperacion, estado: 'confirmed'
    }));
    expect(await binaryUploads()).toEqual([first.idArchivo, second.idArchivo]);
    const after = await (await request.get(mediaUrl, { headers })).json();
    expect(after).toHaveLength(2);
    expect(after).toContainEqual(expect.objectContaining({ idArchivo: first.idArchivo, fechaCaptura: first.fechaCaptura }));
    expect(after.find((row: { idArchivo: string }) => row.idArchivo === first.idArchivo).fechaSeleccionPerfil)
      .not.toBe(first.fechaSeleccionPerfil);
    const content = await request.get(`${E2E_API_URL}/api/media/archivos/${first.idArchivo}/contenido`, { headers });
    expect(await content.body()).toEqual(png);

    const device = await browser.newContext({ baseURL: page.url() });
    try {
      const other = await device.newPage();
      await loginViaUi(other, account.correo, account.contrasena);
      await enrollPin(other);
      await other.goto(`/cattle/${idAnimal}`);
      const otherPhoto = other.getByRole('img', { name: `Foto de perfil de ${arete}`, exact: true });
      await expect.poll(() => otherPhoto.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
      await expect.poll(() => other.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
      await setNetworkOnlineState(device, [other], false);
      await other.reload({ waitUntil: 'domcontentloaded' });
      await unlockPin(other);
      await expect.poll(() => otherPhoto.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
    } finally {
      await device.close();
    }
  });

  test('@responsive conserva la captura BoviScale y reanuda el mismo análisis tras reabrir offline', async ({ context, page, request }) => {
    // El servidor de pruebas no tiene proveedor IA. Simular únicamente la respuesta de análisis
    // dentro de la página para que también funcione con el Service Worker activo en WebKit.
    await page.addInitScript(() => {
      const fixture = window as Window & { auditAnalysisRequests?: string[] };
      const fetchFromServer = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const requests = fixture.auditAnalysisRequests;
        const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
        if (!requests || url.pathname !== '/api/boviscale/estimaciones' || init?.method !== 'POST') {
          return fetchFromServer(input, init);
        }
        const body = JSON.parse(String(init.body));
        requests.push(body.idSolicitud);
        return new Response(JSON.stringify({
          idPesaje: crypto.randomUUID(), idSolicitud: body.idSolicitud, idAnimal: body.idAnimal,
          idRancho: body.idRancho, idArchivoMultimedia: body.idArchivo,
          fechaPesaje: new Date().toISOString(), pesoEstimadoKg: 385.2, unidadPeso: 'kg',
          origenPesaje: 'boviscale_ia', fuenteBascula: 'Fixture Playwright'
        }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      };
    });
    const account = await provisionIsolatedAccount(request, { prefix: 'audit-bs-offline' });
    const { idAnimal, arete } = await createAnimal(request, account);
    await loginViaUi(page, account.correo, account.contrasena);
    await enrollPin(page);
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await page.goto(`/boviscale?animal=${idAnimal}`);
    await expect(page.getByRole('combobox', { name: 'Animal Asociado' })).toContainText(arete);
    await setNetworkOnlineState(context, [page], false);

    await page.locator('#boviscale-file-input').setInputFiles({ name: 'lateral-offline.png', mimeType: 'image/png', buffer: png });
    await page.getByRole('button', { name: 'Estimar Peso', exact: true }).click();
    const pending = page.getByTestId('boviscale-pending-requests');
    const result = page.getByTestId('boviscale-estimation-result');
    await expect(pending).toContainText(arete);
    await expect(result).toHaveCount(0);
    const savedMedia = (await readUserIndexedDb(page, account.idUsuario)).media.find((row) => row.tipo === 'BoviScaleVision');
    expect(savedMedia).toMatchObject({ cattleId: idAnimal, estadoArchivo: 'pendiente_subida' });
    const requestId = await page.evaluate(async (dbName) => {
      return await new Promise<string>((resolve, reject) => {
        const opening = indexedDB.open(dbName);
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result;
          const keys = db.transaction('weighingAnalysisJobs').objectStore('weighingAnalysisJobs').getAllKeys();
          keys.onerror = () => reject(keys.error);
          keys.onsuccess = () => { db.close(); resolve(String(keys.result[0])); };
        };
      });
    }, (await readUserIndexedDb(page, account.idUsuario)).dbName);
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await unlockPin(page);
    await expect(pending).toBeVisible();
    await expect(page.getByRole('img', { name: `Fotografía de ${arete}` })).toBeVisible();
    await expect(result).toHaveCount(0);

    await page.evaluate(() => {
      const fixture = window as Window & { auditAnalysisRequests?: string[] };
      fixture.auditAnalysisRequests = [];
    });
    await setNetworkOnlineState(context, [page], true);
    await expect.poll(async () => (await readUserIndexedDb(page, account.idUsuario)).weighings)
      .toContainEqual(expect.objectContaining({ sourceAnalysisJobId: requestId }));
    expect(await page.evaluate(() =>
      (window as Window & { auditAnalysisRequests?: string[] }).auditAnalysisRequests
    )).toEqual([requestId]);
    await expect(pending).toHaveCount(0);
    await waitForZeroPendingOutbox(page, account.idUsuario);
    const photos = await request.get(`${E2E_API_URL}/api/media/archivos?idAnimal=${idAnimal}&tipo=BoviScaleVision`, {
      headers: authHeaders(account)
    });
    expect(await photos.json()).toEqual([expect.objectContaining({ idArchivo: savedMedia?.id })]);
  });
});
