import { test, expect, type Page } from '@playwright/test';
import {
  E2E_API_URL,
  fetchServerAnimals,
  loginViaUi,
  provisionIsolatedAccount,
  queryIsolatedE2EDatabase,
  readUserIndexedDb,
  setNetworkOnlineState,
  triggerManualSyncUi,
  waitForZeroPendingOutbox
} from './support/e2e-helpers';

const photo = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const eventName = 'Revisión de ingreso';
const reminderText = 'Control veterinario posterior a la revisión';
const photoView = 'Lateral izquierda';
const photoConditions = 'Luz natural en el corral';
const feedingName = 'Silo de ingreso';

async function selectAnimal(page: Page, arete: string) {
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: /^Animal/i }).click();
  await dialog.getByRole('option', { name: new RegExp(arete) }).click();
  return dialog;
}

for (const collision of [false, true]) {
  test(`sincroniza el expediente y sus dependencias offline ${collision ? 'tras corregir el arete' : 'tras perder la respuesta'}`, async ({
    page, context, browser, request
  }) => {
    test.setTimeout(120_000);
    const account = await provisionIsolatedAccount(request, { prefix: 'dependent-case', createLot: !collision });
    const arete = `EXP-${crypto.randomUUID().slice(0, 8)}`;
    const auth = { Authorization: `Bearer ${account.token}` };
    const pastureId = crypto.randomUUID();
    const destinationLot = crypto.randomUUID();
    if (!collision) {
      const pasture = await request.post(`${E2E_API_URL}/api/sync/operaciones`, {
        headers: auth, data: {
          idOperacion: crypto.randomUUID(), idRancho: account.idRancho, idDispositivo: account.idDispositivo,
          entidad: 'Potrero', idRegistro: pastureId, operacion: 'Crear',
          payload: { nombre: 'Agostadero de ingreso', estado: 'Activo' }
        }
      });
      expect(pasture.status(), await pasture.text()).toBe(201);
      const lot = await request.post(`${E2E_API_URL}/api/lotes`, {
        headers: auth, data: { idLote: destinationLot, idRancho: account.idRancho, nombre: 'Lote de seguimiento', estado: 'Activo' }
      });
      expect(lot.status(), await lot.text()).toBe(201);
    }

    if (collision) {
      const owner = await provisionIsolatedAccount(request, { prefix: 'dependent-owner' });
      const reserved = await request.post(`${E2E_API_URL}/api/animales`, {
        headers: { Authorization: `Bearer ${owner.token}` },
        data: {
          idRancho: owner.idRancho, arete, raza: 'Angus', sexo: 'Hembra',
          fechaIngreso: '2026-11-29', procedencia: 'PROPIO', estado: 'Activo'
        }
      });
      expect(reserved.status()).toBe(201);
    }

    await loginViaUi(page, account.correo, account.contrasena);
    await page.goto('/profile');
    await page.getByLabel('PIN local (6-12 dígitos)').fill('482913');
    await page.getByLabel('Confirmar PIN').fill('482913');
    await page.getByRole('button', { name: 'Activar desbloqueo offline' }).click();
    await expect(page.getByRole('button', { name: 'Bloquear ahora' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await page.goto('/cattle/new');
    await expect(page.locator('#cattle-arete')).toBeVisible();
    if (!collision) {
      await triggerManualSyncUi(page);
      await expect(page.locator(`#cattle-potrero option[value="${pastureId}"]`)).toHaveCount(1);
    }
    await waitForZeroPendingOutbox(page, account.idUsuario);
    await setNetworkOnlineState(context, [page], false);

    await page.locator('#cattle-arete').fill(arete);
    await page.locator('#cattle-sexo').selectOption('Hembra');
    await page.locator('#cattle-raza-select').selectOption('Angus');
    if (!collision) {
      await page.locator('#cattle-lote').selectOption(account.idLote!);
      await page.locator('#cattle-potrero').selectOption(pastureId);
    }
    await page.getByRole('button', { name: 'Registrar Animal' }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    const detailPath = new URL(page.url()).pathname;
    const animalId = detailPath.split('/').at(-1);

    await page.getByRole('link', { name: 'Capturar', exact: true }).click();
    await expect(page.getByRole('combobox', { name: /Animal Asociado/ })).toContainText(arete);
    await page.locator('#boviscale-file-input').setInputFiles({ name: 'ingreso.png', mimeType: 'image/png', buffer: photo });
    await page.getByLabel(/Vista de la fotografía/).fill(photoView);
    await page.getByLabel(/Condiciones de captura/).fill(photoConditions);
    await page.getByRole('button', { name: 'Guardar Fotografía' }).click();
    await expect(page.getByRole('button', { name: 'Eliminar fotografía ingreso.png' })).toBeVisible();

    await page.getByRole('link', { name: 'Pesajes', exact: true }).click();
    await page.getByRole('button', { name: 'Registrar Pesaje Oficial' }).first().click();
    const weighing = await selectAnimal(page, arete);
    await weighing.getByLabel(/Peso Real de Báscula/i).fill('375.5');
    await weighing.getByLabel(/Fuente \/ Báscula/i).fill('Báscula de ingreso');
    await weighing.getByLabel(/^Responsable/i).fill('Encargado de campo');
    await weighing.getByRole('button', { name: 'Guardar Pesaje' }).click();
    await expect(weighing).toBeHidden();

    await page.getByRole('link', { name: 'Salud y Tratamientos' }).click();
    await expect(page).toHaveURL(/\/sanidad$/);
    await page.getByRole('button', { name: 'Registrar Evento Sanitario' }).first().click();
    const health = await selectAnimal(page, arete);
    await health.getByLabel(/Tipo de Evento/i).fill(eventName);
    await health.getByLabel(/^Responsable/i).fill('Encargado de campo');
    await health.getByRole('button', { name: 'Registrar Evento' }).click();
    await expect(health).toBeHidden();

    if (!collision) {
      await page.getByRole('link', { name: 'Alimentación', exact: true }).click();
      await page.getByRole('button', { name: 'Registrar Alimentación' }).first().click();
      const feeding = page.getByRole('dialog');
      await feeding.getByText('Animal Individual', { exact: true }).click();
      await selectAnimal(page, arete);
      await feeding.locator('#feeding-alimento').fill(feedingName);
      await feeding.locator('#feeding-racion').fill('Ingreso');
      await feeding.locator('#feeding-cantidad').fill('12');
      await feeding.locator('#feeding-unidad').fill('kg');
      await feeding.locator('#feeding-frecuencia').fill('Diaria');
      await feeding.getByRole('button', { name: 'Registrar Alimentación' }).click();
      await expect(feeding).toBeHidden();

      await page.getByRole('link', { name: /^Alertas/ }).click();
      await page.getByRole('button', { name: 'Nuevo Recordatorio' }).first().click();
      const alert = page.getByRole('dialog');
      await alert.getByRole('button', { name: 'Por Animal' }).click();
      await selectAnimal(page, arete);
      await alert.locator('#alert-tipo').fill('Sanidad');
      await alert.locator('#alert-descripcion').fill(reminderText);
      await alert.getByRole('button', { name: 'Guardar Recordatorio' }).click();
      await expect(alert).toBeHidden();

      await page.getByRole('link', { name: 'Trazabilidad', exact: true }).click();
      await page.getByRole('button', { name: 'Registrar Movimiento' }).first().click();
      const movement = await selectAnimal(page, arete);
      await movement.getByLabel('Lote de destino').selectOption(destinationLot);
      await movement.getByLabel(/Motivo/).fill('Cambio de lote de seguimiento');
      await movement.getByRole('button', { name: 'Registrar Movimiento' }).click();
      await expect(movement).toBeHidden();
    }

    const before = await readUserIndexedDb(page, account.idUsuario);
    const operations = before.outbox.filter((op) => op.estado === 'pending');
    const expectedEntities = collision
      ? ['cattle', 'healthRecords', 'media', 'weighings']
      : ['alerts', 'cattle', 'feedingRecords', 'healthRecords', 'media', 'movements', 'weighings'];
    expect(operations.map((op) => op.entidad).sort()).toEqual(expectedEntities);
    const animalOperation = operations.find((op) => op.entidad === 'cattle');
    const mediaId = operations.find((op) => op.entidad === 'media')!.idEntidad;
    expect(await fetchServerAnimals(request, account.token)).toEqual([]);
    await page.close();

    const reopened = await context.newPage();
    await reopened.goto(detailPath);
    await expect(reopened).toHaveURL(/\/unlock$/);
    await reopened.getByLabel(/PIN local/i).fill('482913');
    await reopened.getByRole('button', { name: 'Desbloquear datos locales' }).click();
    await expect(reopened).toHaveURL(new RegExp(`${detailPath}$`));
    await expect(reopened.getByText(eventName).first()).toBeVisible();
    await expect(reopened.getByText(/375\.5 kg/).first()).toBeVisible();
    if (!collision) {
      await expect(reopened.getByText(feedingName).first()).toBeVisible();
      await expect(reopened.getByText(`${reminderText} · Pendiente`)).toBeVisible();
    }
    await expect.poll(() => reopened.getByRole('img', { name: `Foto BoviScale de ${arete}` })
      .evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
    const readOutbox = async () => (await readUserIndexedDb(reopened, account.idUsuario)).outbox;
    expect((await readOutbox()).map((op) => op.idOperacion).sort())
      .toEqual(operations.map((op) => op.idOperacion).sort());

    if (collision) {
      const rejected = reopened.waitForResponse((response) => response.url().endsWith('/api/sync/operaciones') &&
        response.request().method() === 'POST' && response.request().postDataJSON().idRegistro === animalId);
      await setNetworkOnlineState(context, [reopened], true);
      expect((await rejected).status()).toBe(409);
      await expect.poll(async () => (await readOutbox()).find((op) => op.idEntidad === animalId))
        .toMatchObject({ estado: 'failed' });
      await expect(reopened.locator('header [data-record-sync-status="error"]')).toBeVisible();
      // Las operaciones dependientes deben esperar la corrección local y conservar sus identificadores.
      await expect.poll(async () => (await readOutbox()).filter((op) => op.idEntidad !== animalId)
        .map((op) => op.estado)).toEqual(['pending', 'pending', 'pending']);
      expect(await fetchServerAnimals(request, account.token)).toEqual([]);
      await reopened.getByRole('button', { name: 'Editar', exact: true }).click();
      await reopened.locator('#cattle-arete').fill(`${arete}-R`);
      await reopened.getByRole('button', { name: 'Guardar Cambios' }).click();
      await expect(reopened).toHaveURL(new RegExp(`${detailPath}$`));
    } else {
      let committedStatus: number | undefined;
      await reopened.route('**/api/sync/operaciones', async (route) => {
        if (route.request().method() === 'POST' && route.request().postDataJSON().idOperacion === animalOperation?.idOperacion) {
          const result = await route.fetch();
          committedStatus = result.status();
          await setNetworkOnlineState(context, [reopened], false);
          await route.abort('failed');
          return;
        }
        await route.continue();
      });
      await setNetworkOnlineState(context, [reopened], true);
      await expect.poll(() => committedStatus).toBe(201);
      expect(await fetchServerAnimals(request, account.token)).toMatchObject([{ idAnimal: animalId }]);
      await expect.poll(async () => (await readOutbox()).find((op) => op.idEntidad === animalId))
        .toMatchObject({ estado: 'unknown_result' });
      await reopened.unroute('**/api/sync/operaciones');
      await setNetworkOnlineState(context, [reopened], true);
    }

    await waitForZeroPendingOutbox(reopened, account.idUsuario, 30_000);
    expect((await readOutbox()).filter((op) => op.estado !== 'confirmed')).toEqual([]);
    await expect(reopened.locator('header [data-record-sync-status="synced"]')).toBeVisible();
    const savedArete = collision ? `${arete}-R` : arete;
    const expectedAnimal = collision ? { versionRegistro: 1 } : {
      idLote: destinationLot, idPotrero: pastureId, versionRegistro: 2
    };
    expect(await fetchServerAnimals(request, account.token))
      .toMatchObject([{ idAnimal: animalId, arete: savedArete, ...expectedAnimal }]);
    if (!collision) {
      expect(queryIsolatedE2EDatabase(`SELECT IdLote,IdPotrero,VersionRegistro FROM Animal WHERE IdAnimal='${animalId}'`))
        .toBe(`${destinationLot}\t${pastureId}\t2`);
      expect(queryIsolatedE2EDatabase(
        `SELECT Tipo,IdLoteDestino,EsTransicionAplicada FROM MovimientoAnimal WHERE IdAnimal='${animalId}' ORDER BY Fecha`
      )).toBe(`Alta\t${account.idLote}\t1\nCambioInterno\t${destinationLot}\t1`);
      expect(queryIsolatedE2EDatabase(`SELECT Alimento,Cantidad,Unidad FROM Alimentacion WHERE IdAnimal='${animalId}'`))
        .toBe(`${feedingName}\t12.000\tkg`);
    }

    const weighings = await request.get(`${E2E_API_URL}/api/sync/cambios`, {
      headers: auth, params: { entidad: 'weighings', idRancho: account.idRancho }
    });
    expect(weighings.status()).toBe(200);
    expect((await weighings.json()).cambios).toMatchObject([{
      remoteId: operations.find((op) => op.entidad === 'weighings')!.idEntidad,
      datos: { idAnimal: animalId, pesoRealKg: 375.5 }
    }]);
    const events = await request.get(`${E2E_API_URL}/api/eventos-sanitarios`, { headers: auth });
    expect(events.status()).toBe(200);
    expect(await events.json()).toMatchObject([{
      idEventoSanitario: operations.find((op) => op.entidad === 'healthRecords')!.idEntidad,
      idAnimal: animalId,
      tipo: eventName
    }]);
    const media = await request.get(`${E2E_API_URL}/api/media/archivos`, { headers: auth, params: { idAnimal: String(animalId) } });
    expect(media.status()).toBe(200);
    expect(await media.json()).toMatchObject([{
      idArchivo: mediaId, idAnimal: animalId, tipo: 'BoviScaleVision', estado: 'Disponible', origenFechaCaptura: 'registro',
      vistaCaptura: photoView, condicionesCaptura: photoConditions
    }]);
    expect(String(mediaId)).toMatch(/^[a-f0-9-]{36}$/);
    expect(queryIsolatedE2EDatabase(`SELECT OrigenFechaCaptura,VistaCaptura,CondicionesCaptura FROM ArchivoMultimedia WHERE IdArchivo='${mediaId}'`))
      .toBe(`registro\t${photoView}\t${photoConditions}`);
    const content = await request.get(`${E2E_API_URL}/api/media/archivos/${mediaId}/contenido`, { headers: auth });
    expect(content.status()).toBe(200);
    expect(await content.body()).toEqual(photo);

    let idRecordatorio = operations.find((op) => op.entidad === 'alerts')?.idEntidad;
    if (collision) {
      const reminder = await request.post(`${E2E_API_URL}/api/recordatorios`, {
        headers: auth,
        data: { idRancho: account.idRancho, idAnimal: animalId, tipo: 'Sanidad', descripcion: reminderText,
          fechaProgramada: '2026-12-03T18:00:00Z', estado: 'Pendiente' }
      });
      expect(reminder.status(), await reminder.text()).toBe(201);
      ({ idRecordatorio } = await reminder.json());
    }
    expect(idRecordatorio).toBeTruthy();
    await triggerManualSyncUi(reopened);
    await expect(reopened.getByText(`${reminderText} · Pendiente`)).toBeVisible();
    expect((await readUserIndexedDb(reopened, account.idUsuario)).alerts)
      .toContainEqual(expect.objectContaining({ id: idRecordatorio, _ganabiviEncrypted: expect.anything() }));

    const otherDevice = await browser.newContext({ serviceWorkers: 'allow' });
    try {
      const otherPage = await otherDevice.newPage();
      await loginViaUi(otherPage, account.correo, account.contrasena);
      await triggerManualSyncUi(otherPage);
      await expect.poll(async () => (await readUserIndexedDb(otherPage, account.idUsuario)).healthRecords)
        .toContainEqual(expect.objectContaining({ id: operations.find((op) => op.entidad === 'healthRecords')?.idEntidad }));
      await otherPage.goto(detailPath);
      await expect(otherPage.getByText(savedArete, { exact: true }).first()).toBeVisible();
      await expect(otherPage.getByText(eventName).first()).toBeVisible();
      if (!collision) {
        await expect(otherPage.getByText(feedingName).first()).toBeVisible();
        await expect(otherPage.getByText('Lote de seguimiento').first()).toBeVisible();
      }
      await expect(otherPage.getByText(/375\.5 kg/).first()).toBeVisible();
      const captureButton = otherPage.getByRole('button', { name: 'Ver foto BoviScale ingreso.png' });
      await captureButton.scrollIntoViewIfNeeded();
      await expect.poll(() => otherPage.getByRole('img', { name: `Foto BoviScale de ${savedArete}` })
        .evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
      await expect(otherPage.getByText(`${reminderText} · Pendiente`)).toBeVisible();
      await captureButton.click();
      await expect(otherPage.getByText(`Vista · ${photoView}`)).toBeVisible();
      await expect(otherPage.getByText(`Condiciones · ${photoConditions}`)).toBeVisible();
    } finally {
      await otherDevice.close();
    }
  });
}
