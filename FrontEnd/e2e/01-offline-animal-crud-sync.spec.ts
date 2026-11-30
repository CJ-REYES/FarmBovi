import { test, expect } from '@playwright/test';
import {
  E2E_API_URL,
  fetchServerAnimals,
  loginViaUi,
  provisionIsolatedAccount,
  readUserIndexedDb,
  setNetworkOnlineState,
  waitForZeroPendingOutbox
} from './support/e2e-helpers';

test('corrige un arete global rechazado al reconectar y sincroniza el mismo expediente', async ({
  page, context, request
}) => {
  const owner = await provisionIsolatedAccount(request, { prefix: 'arete-owner' });
  const editor = await provisionIsolatedAccount(request, { prefix: 'arete-editor', createLot: true });
  const reserved = `000E2E-${crypto.randomUUID().slice(0, 8)}`;
  const registered = await request.post(`${E2E_API_URL}/api/animales`, {
    headers: { Authorization: `Bearer ${owner.token}` },
    data: {
      idRancho: owner.idRancho, arete: reserved, raza: 'Angus', sexo: 'Hembra',
      fechaIngreso: '2026-11-29', procedencia: 'PROPIO', estado: 'Activo'
    }
  });
  expect(registered.status()).toBe(201);

  await loginViaUi(page, editor.correo, editor.contrasena);
  await page.goto('/cattle');
  const createAnimal = page.getByRole('button', { name: /Registrar Animal/i }).first();
  await expect(createAnimal).toBeVisible();
  await waitForZeroPendingOutbox(page, editor.idUsuario);
  await setNetworkOnlineState(context, [page], false);
  await createAnimal.click();
  await page.locator('#cattle-arete').fill(reserved);
  await page.locator('#cattle-sexo').selectOption('Hembra');
  await page.locator('#cattle-raza-select').selectOption('Angus');
  await page.locator('#cattle-procedencia').selectOption('PROPIO');
  await page.getByRole('button', { name: /Registrar Animal/i }).click();
  await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
  const animalId = page.url().split('/').at(-1);

  const rejected = page.waitForResponse((response) => response.url().endsWith('/api/sync/operaciones') &&
    response.request().method() === 'POST' && response.request().postDataJSON().idRegistro === animalId);
  await setNetworkOnlineState(context, [page], true);
  const rejection = await rejected;
  expect(rejection.status()).toBe(409);
  expect(await rejection.json()).toMatchObject({ errors: { arete: [expect.any(String)] } });
  await expect.poll(async () => {
    const local = await readUserIndexedDb(page, editor.idUsuario);
    return local.outbox.find((op) => op.idEntidad === animalId);
  }).toMatchObject({ estado: 'failed' });
  expect(await fetchServerAnimals(request, editor.token)).toHaveLength(0);

  await page.getByRole('button', { name: 'Editar', exact: true }).click();
  await page.locator('#cattle-arete').fill(`${reserved}-R`);
  await page.getByRole('button', { name: /Guardar Cambios/i }).click();
  await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
  await waitForZeroPendingOutbox(page, editor.idUsuario);
  await expect.poll(() => fetchServerAnimals(request, editor.token)).toMatchObject([
    { idAnimal: animalId, arete: `${reserved}-R` }
  ]);
  const local = await readUserIndexedDb(page, editor.idUsuario);
  expect(local.cattle).toMatchObject([{ id: animalId, syncStatus: 'synced' }]);
  await expect(page.getByText(`${reserved}-R`, { exact: true }).first()).toBeVisible();
  expect(local.outbox.filter((op) => op.idEntidad === animalId && op.estado === 'failed')).toHaveLength(0);
});

test.describe('Escenarios A, B, C y G — CRUD Offline de Animales y Recuperación de Conexión', () => {
  test('A/B/C/G: crea, actualiza y elimina un animal offline y sincroniza automáticamente al reconectar', async ({
    page,
    context,
    request
  }) => {
    const account = await provisionIsolatedAccount(request, {
      prefix: 'crud-offline',
      createLot: true
    });

    await loginViaUi(page, account.correo, account.contrasena);
    // Esperar a que la hidratación inicial y los catálogos locales (rancho + lote) estén listos
    await page.goto('/cattle');
    await expect(page.getByRole('heading', { name: /Padrón de Ganado|Inventario de Animales|Bovinos/i })).toBeVisible();
    await waitForZeroPendingOutbox(page, account.idUsuario);

    // =========================================================================
    // ESCENARIO A: Crear un animal OFFLINE y sincronizarlo al recuperar conexión
    // =========================================================================
    const arete = `E2E-OFF-${Date.now().toString().slice(-5)}`;
    await setNetworkOnlineState(context, [page], false);

    await page.getByRole('button', { name: /Registrar Animal/i }).first().click();
    await page.waitForURL('**/cattle/new');

    await page.locator('#cattle-arete').fill(arete);
    await page.locator('#cattle-sexo').selectOption('Hembra');
    await page.locator('#cattle-raza-select').selectOption('Angus');
    await page.locator('#cattle-procedencia').selectOption('COMPRADO');
    await page.locator('#proc-proveedor').fill('Ganadería Los Robles');
    await page.locator('#proc-precio').fill('21500');
    await page.locator('#cattle-observaciones').fill('Creado 100% offline en campo');

    await page.getByRole('button', { name: /Registrar Animal/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    const localId = new URL(page.url()).pathname.split('/').at(-1);
    await expect(page.getByText(arete).first()).toBeVisible();

    // Verificar persistencia local real en IndexedDB + operación CREATE en Outbox
    const snapAfterOfflineCreate = await readUserIndexedDb(page, account.idUsuario);
    const localCreated = snapAfterOfflineCreate.cattle.find((c) => c.id === localId);
    expect(localCreated).toBeTruthy();
    expect(localCreated?.syncStatus).toBe('pending');
    expect(
      snapAfterOfflineCreate.outbox.some(
        (op) => op.entidad === 'cattle' && op.idEntidad === localId && op.estado === 'pending'
      )
    ).toBe(true);

    // Confirmar que aún NO existe en MariaDB mientras está offline
    const serverBeforeReconnect = await fetchServerAnimals(request, account.token);
    expect(serverBeforeReconnect.some((a) => a.arete === arete)).toBe(false);

    // ESCENARIO G: Recuperar conexión -> SyncScheduler sincroniza automáticamente
    await setNetworkOnlineState(context, [page], true);
    await waitForZeroPendingOutbox(page, account.idUsuario);

    const serverAfterCreate = await fetchServerAnimals(request, account.token);
    const remoteCreated = serverAfterCreate.find((a) => a.arete === arete) as
      | Record<string, unknown>
      | undefined;
    expect(remoteCreated).toBeTruthy();
    expect(remoteCreated?.versionRegistro).toBe(1);
    expect((remoteCreated?.procedenciaDetalle as Record<string, unknown>)?.proveedor).toBe(
      'Ganadería Los Robles'
    );

    const snapAfterCreateSync = await readUserIndexedDb(page, account.idUsuario);
    const syncedLocal = snapAfterCreateSync.cattle.find((c) => c.id === localId);
    expect(syncedLocal?.syncStatus).toBe('synced');

    // =========================================================================
    // ESCENARIO B: Actualizar el animal OFFLINE y sincronizarlo
    // =========================================================================
    await page.goto('/cattle');
    await expect(page.getByText(arete)).toBeVisible();
    await setNetworkOnlineState(context, [page], false);

    await page.getByLabel(`Editar ${arete}`).first().click();
    await page.waitForURL('**/cattle/*/edit');
    await expect(page.locator('#cattle-arete')).toHaveValue(arete);

    await page.locator('#cattle-raza-select').selectOption('Holstein');
    await page.locator('#cattle-observaciones').fill('Actualizado offline v2');
    await page.getByRole('button', { name: /Guardar Cambios/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);

    const snapAfterOfflineUpdate = await readUserIndexedDb(page, account.idUsuario);
    expect(
      snapAfterOfflineUpdate.outbox.some(
        (op) => op.entidad === 'cattle' && op.idEntidad === localId && op.estado === 'pending'
      )
    ).toBe(true);

    await setNetworkOnlineState(context, [page], true);
    await waitForZeroPendingOutbox(page, account.idUsuario);

    const serverAfterUpdate = await fetchServerAnimals(request, account.token);
    const remoteUpdated = serverAfterUpdate.find((a) => a.arete === arete);
    expect(remoteUpdated?.raza).toBe('Holstein');
    expect(remoteUpdated?.observaciones).toBe('Actualizado offline v2');
    expect(remoteUpdated?.versionRegistro).toBe(2);

    // =========================================================================
    // ESCENARIO C: Eliminar (borrado lógico) el animal OFFLINE y sincronizarlo
    // =========================================================================
    await page.goto('/cattle');
    await expect(page.getByText(arete)).toBeVisible();
    await setNetworkOnlineState(context, [page], false);

    await page.getByRole('button', { name: `Desactivar o registrar salida de ${arete}` }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /Confirmar desactivación/i }).click();
    await expect(dialog).toBeHidden();

    const snapAfterOfflineDelete = await readUserIndexedDb(page, account.idUsuario);
    expect(
      snapAfterOfflineDelete.outbox.some(
        (op) => op.entidad === 'cattle' && op.idEntidad === localId && op.estado === 'pending'
      )
    ).toBe(true);

    await setNetworkOnlineState(context, [page], true);
    await waitForZeroPendingOutbox(page, account.idUsuario);

    // Confirmar tombstone en MariaDB: ausente en activos, presente con eliminadoEn en incluirEliminados=true
    const activeAfterDelete = await fetchServerAnimals(request, account.token, false);
    expect(activeAfterDelete.some((a) => a.arete === arete)).toBe(false);

    const allIncludingDeleted = await fetchServerAnimals(request, account.token, true);
    const deletedRemote = allIncludingDeleted.find((a) => a.arete === arete);
    expect(deletedRemote).toBeTruthy();
    expect(deletedRemote?.eliminadoEn).toBeTruthy();
    expect(deletedRemote?.versionRegistro).toBe(3);
  });
});
