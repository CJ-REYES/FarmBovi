import { test, expect } from '@playwright/test';
import {
  E2E_API_URL,
  E2E_APP_URL,
  fetchServerAnimals,
  loginViaUi,
  provisionIsolatedAccount,
  readUserIndexedDb,
  setNetworkOnlineState,
  triggerManualSyncUi,
  waitForZeroPendingOutbox
} from './support/e2e-helpers';

async function setSwVersionOverride(version: string | null): Promise<void> {
  await fetch(`${E2E_APP_URL}/__e2e/sw-version`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version })
  });
}

test.describe('Escenarios L, M y N — PWA Service Worker Update y Operación Prolongada Offline (+6h)', () => {
  test('L: registra Service Worker real, detecta nueva versión, actualiza sin perder IndexedDB/Outbox', async ({
    page,
    context,
    request
  }) => {
    await setSwVersionOverride(null);

    try {
      const account = await provisionIsolatedAccount(request, { prefix: 'pwa-sw' });

      // 1. Validar manifest.webmanifest real
      const manifestRes = await request.get(`${E2E_APP_URL}/manifest.webmanifest`);
      expect(manifestRes.status()).toBe(200);
      const manifest = (await manifestRes.json()) as {
        display: string;
        start_url: string;
        icons: Array<{ sizes: string }>;
      };
      expect(manifest.display).toBe('standalone');
      expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

      // 2. Iniciar sesión y esperar a que el Service Worker real se registre y tome control
      await loginViaUi(page, account.correo, account.contrasena);

      await expect
        .poll(
          async () =>
            await page.evaluate(async () => {
              if (!('serviceWorker' in navigator)) return null;
              const reg = await navigator.serviceWorker.ready;
              return reg.active?.state ?? null;
            }),
          { timeout: 20_000, message: 'Expected real Service Worker to become active' }
        )
        .toBe('activated');

      // Crear un animal offline para comprobar que la actualización del SW conserva intactos IndexedDB y Outbox
      const areteSw = `SW-KEEP-${Date.now().toString().slice(-5)}`;
      await page.goto('/cattle/new');
      await expect(page.locator('#cattle-arete')).toBeVisible();
      await setNetworkOnlineState(context, [page], false);
      await page.locator('#cattle-arete').fill(areteSw);
      await page.locator('#cattle-sexo').selectOption('Hembra');
      await page.locator('#cattle-raza-select').selectOption('Angus');
      await page.getByRole('button', { name: /Registrar Animal/i }).click();
      await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
      const animalId = new URL(page.url()).pathname.split('/').at(-1);

      // Verificar en IndexedDB que el animal offline y su operación Outbox fueron guardados antes de actualizar SW
      const preUpdateSnap = await readUserIndexedDb(page, account.idUsuario);
      const storedAnimal = preUpdateSnap.cattle.find((c) => c.id === animalId);
      expect(storedAnimal).toMatchObject({ _ganabiviEncrypted: { version: 1 } });
      expect(storedAnimal).not.toHaveProperty('arete');
      expect(
        preUpdateSnap.outbox.some((op) => op.entidad === 'cattle' && op.estado !== 'confirmed')
      ).toBe(true);

      // Reconectar y esperar a que concluya el ciclo completo Push + Pull (invariante: no interrumpir sync)
      await setNetworkOnlineState(context, [page], true);
      await waitForZeroPendingOutbox(page, account.idUsuario, 20_000);
      await expect(page.getByRole('status').filter({ hasText: /Sincronizado/i }).first()).toBeVisible({
        timeout: 20_000
      });

      // Conservar un adjunto cifrado y su operación sin confirmar durante el reemplazo del SW.
      const photoRoute = '**/api/media/archivos';
      const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      await page.route(photoRoute, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        await route.fulfill({ status: 503, headers: { 'Retry-After': '120' }, json: { title: 'Servicio temporalmente no disponible' } });
      });
      await page.goto(`/boviscale?animal=${animalId}&tipo=FotoPerfil`);
      await expect(page.getByRole('combobox', { name: /Animal Asociado/ })).toContainText(areteSw);
      await page.locator('#boviscale-file-input').setInputFiles({ name: 'actualizacion.png', mimeType: 'image/png', buffer: photo });
      await page.getByRole('button', { name: 'Guardar Fotografía' }).click();
      await expect(page.getByRole('button', { name: 'Eliminar fotografía actualizacion.png' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Reintentar subida de actualizacion.png' })).toBeVisible();
      const beforePhotoUpdate = await readUserIndexedDb(page, account.idUsuario);
      const pendingPhoto = beforePhotoUpdate.media.find((row) => row.cattleId === animalId);
      expect(pendingPhoto).toMatchObject({ _ganabiviEncrypted: { version: 1 } });
      const pendingUpload = beforePhotoUpdate.outbox.find((row) => row.idEntidad === pendingPhoto?.id);
      expect(pendingUpload).toMatchObject({ entidad: 'media', estado: 'retryable' });
      expect(beforePhotoUpdate.syncCheckpoints.length).toBeGreaterThan(0);

      // Cerrar toast transitorio de reconexión si sigue visible
      const closeReconnectedBtn = page.getByRole('button', { name: /Cerrar aviso de reconexión/i });
      if (await closeReconnectedBtn.isVisible()) {
        await closeReconnectedBtn.click();
      }

      // 3. Navegar a Configuración -> PWA y esperar el control de actualizaciones.
      await page.getByRole('link', { name: 'Configuración' }).click();
      await page.waitForURL('**/settings*');
      await page.getByRole('button', { name: /Instalación y App \(PWA\)/i }).click();
      await expect(page.getByRole('heading', { name: /Actualizaciones del Service Worker/i })).toBeVisible();

      // 4. Publicar una nueva versión real de /sw.js en el servidor (cambia el hash real de bytes) y comprobar actualización
      const nextSwRelease = `v2-e2e-${Date.now()}`;
      await setSwVersionOverride(nextSwRelease);

      await page.getByRole('button', { name: /Comprobar actualizaciones/i }).click();

      const applyBtn = page.getByRole('button', { name: /Aplicar actualización ahora/i });
      await expect(applyBtn).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(
          async () =>
            await page.evaluate(async () => {
              const reg = await navigator.serviceWorker.getRegistration();
              return reg?.waiting?.state ?? null;
            }),
          { timeout: 15_000, message: 'Expected new Service Worker to finish installing into waiting state' }
        )
        .toBe('installed');

      // Aceptar cualquier diálogo de confirmación si hubiese campos con texto
      page.on('dialog', (d) => void d.accept());

      // Aplicar desde la configuración mientras la foto espera su reintento.
      await expect(page.locator('[data-sync-state="syncing"]').first()).toHaveCount(0);
      await Promise.all([
        page.waitForEvent('load', { timeout: 20_000 }),
        applyBtn.click()
      ]);
      await expect(page.getByRole('heading', { name: /Configuración del Sistema/i })).toBeVisible({
        timeout: 20_000
      });

      // Verificar que el nuevo SW quedó activo sin waiting y los datos locales sobrevivieron intactos en IndexedDB
      await expect
        .poll(
          async () =>
            await page.evaluate(async () => {
              const reg = await navigator.serviceWorker.getRegistration();
              return Boolean(reg?.active && !reg.waiting);
            }),
          { timeout: 20_000 }
        )
        .toBe(true);

      // Verificar que el registro sobrevivió en IndexedDB tras la actualización + recarga del SW y existe en MariaDB
      const postUpdateSnap = await readUserIndexedDb(page, account.idUsuario);
      expect(postUpdateSnap.cattle.some((c) => c.id === animalId)).toBe(true);
      expect(postUpdateSnap.dbName).toBe(beforePhotoUpdate.dbName);
      expect(postUpdateSnap.syncCheckpoints.map(({ entidad }) => entidad)).toEqual(
        expect.arrayContaining(beforePhotoUpdate.syncCheckpoints.map(({ entidad }) => entidad))
      );
      expect(postUpdateSnap.media.find((row) => row.id === pendingPhoto?.id)).toMatchObject({
        _ganabiviEncrypted: pendingPhoto?._ganabiviEncrypted
      });
      expect(postUpdateSnap.outbox.find((row) => row.idOperacion === pendingUpload?.idOperacion)).toMatchObject({
        entidad: 'media',
        idEntidad: pendingPhoto?.id
      });
      await page.unroute(photoRoute);
      await page.goto(`/boviscale?animal=${animalId}&tipo=FotoPerfil`);
      await page.getByRole('button', { name: 'Reintentar subida de actualizacion.png' }).click();
      await waitForZeroPendingOutbox(page, account.idUsuario);
      const storedPhoto = await request.get(`${E2E_API_URL}/api/media/archivos/${pendingPhoto?.id}/contenido`, {
        headers: { Authorization: `Bearer ${account.token}` }
      });
      expect(storedPhoto.status()).toBe(200);
      expect(await storedPhoto.body()).toEqual(photo);
      await page.getByRole('link', { name: 'Bovinos' }).click();
      await expect(page).toHaveURL(/\/cattle$/);
      await expect(page.getByText(areteSw, { exact: true })).toBeVisible();
      const serverAnimals = await fetchServerAnimals(request, account.token);
      expect(serverAnimals.some((a) => a.arete === areteSw)).toBe(true);
    } finally {
      await setSwVersionOverride(null);
    }
  });

  test('M y N: trabaja varias horas sin Internet acumulando operaciones en varios módulos, recarga offline y sincroniza todo al reconectar', async ({
    page,
    context,
    request
  }) => {
    const account = await provisionIsolatedAccount(request, { prefix: 'long-off' });
    const startedAt = Date.now() - 6 * 60 * 60 * 1000;
    await page.clock.setFixedTime(startedAt);
    await loginViaUi(page, account.correo, account.contrasena);
    await page.goto('/profile');
    await page.getByLabel('PIN local (6-12 dígitos)').fill('482913');
    await page.getByLabel('Confirmar PIN').fill('482913');
    await page.getByRole('button', { name: 'Activar desbloqueo offline' }).click();
    await expect(page.getByRole('button', { name: 'Bloquear ahora' })).toBeVisible();

    await expect
      .poll(
        async () =>
          await page.evaluate(async () => {
            const reg = await navigator.serviceWorker.ready;
            return reg.active?.state ?? null;
          }),
        { timeout: 20_000 }
      )
      .toBe('activated');

    // Precargar las rutas clave y luego pasar a modo 100% offline
    await page.goto('/lots');
    await page.goto('/cattle');
    await waitForZeroPendingOutbox(page, account.idUsuario);
    await page.goto('/lots');
    await expect(page.getByRole('heading', { name: /Gestión de (?:Lotes|Potreros)/i })).toBeVisible();

    // =========================================================================
    // ESCENARIO M: Trabajo prolongado (+6 horas simuladas) sin conexión
    // =========================================================================
    await setNetworkOnlineState(context, [page], false);

    const suffix = Date.now().toString().slice(-5);
    const lotName = `Lote Offline ${suffix}`;
    const pastureName = `Potrero Offline ${suffix}`;
    const arete1 = `H6-A-${suffix}`;
    const arete2 = `H6-B-${suffix}`;

    // 1. Crear Lote offline
    await page.getByRole('button', { name: 'Crear Lote', exact: true }).first().click();
    const lotDialog = page.getByRole('dialog', { name: 'Registrar Lote' });
    await lotDialog.getByLabel(/Nombre del Lote/i).fill(lotName);
    await lotDialog.getByRole('button', { name: 'Crear Lote' }).click();
    await expect(lotDialog).toBeHidden();
    await expect(page.getByText(lotName)).toBeVisible();

    await page.getByRole('button', { name: 'Crear potrero', exact: true }).click();
    const pastureDialog = page.getByRole('dialog', { name: 'Nuevo potrero' });
    await pastureDialog.getByLabel('Nombre del potrero').fill(pastureName);
    await pastureDialog.getByRole('button', { name: 'Guardar potrero' }).click();
    await expect(pastureDialog).toBeHidden();
    await expect(page.getByText(pastureName)).toBeVisible();

    // 2. Crear 2 animales offline (vinculados al nuevo lote creado offline!)
    await page.getByRole('button', { name: 'Nuevo Bovino' }).click();
    await page.locator('#cattle-arete').fill(arete1);
    await page.locator('#cattle-sexo').selectOption('Hembra');
    await page.locator('#cattle-raza-select').selectOption('Angus');
    await page.locator('#cattle-lote').selectOption({ label: lotName });
    const pastureId = await page.locator('#cattle-potrero').selectOption({ label: pastureName });
    await page.getByRole('button', { name: /Registrar Animal/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);

    await page.getByRole('button', { name: 'Nuevo Bovino' }).click();
    await page.locator('#cattle-arete').fill(arete2);
    await page.locator('#cattle-sexo').selectOption('Macho');
    await page.locator('#cattle-raza-select').selectOption('Brahman');
    await page.locator('#cattle-lote').selectOption({ label: lotName });
    await page.getByRole('button', { name: /Registrar Animal/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    await page.getByRole('link', { name: 'Bovinos' }).click();

    // 3. Adelantar el reloj de la aplicación seis horas y recargar offline.
    const beforeReloadSnap = await readUserIndexedDb(page, account.idUsuario);
    const operationIds = beforeReloadSnap.outbox.filter((op) => op.estado !== 'confirmed').map((op) => op.idOperacion);
    expect(operationIds).toHaveLength(4);
    await page.clock.setFixedTime(startedAt + 6 * 60 * 60 * 1000);

    // Recargar la SPA estando SIN CONEXIÓN (el Service Worker sirve el App Shell precacheado)
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/unlock$/);
    await page.getByLabel(/PIN local/i).fill('482913');
    await page.getByRole('button', { name: 'Desbloquear datos locales' }).click();
    await page.getByRole('link', { name: 'Bovinos' }).click();
    await expect(page.getByText(arete1)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(arete2)).toBeVisible();

    const offlineSnap = await readUserIndexedDb(page, account.idUsuario);
    const queuedBeforeReconnect = offlineSnap.outbox.filter((op) => op.estado !== 'confirmed');
    expect(queuedBeforeReconnect.map((op) => op.idOperacion)).toEqual(operationIds);
    await page.getByRole('link', { name: `Ver expediente de ${arete1}` }).click();
    await expect(page.getByRole('heading', { name: new RegExp(arete1) })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Ficha de Identificación' })).toBeVisible();

    // =========================================================================
    // ESCENARIO N: Reconectar y recuperar todas las operaciones en orden topológico
    // =========================================================================
    await setNetworkOnlineState(context, [page], true);
    await triggerManualSyncUi(page);
    await waitForZeroPendingOutbox(page, account.idUsuario, 30_000);

    const lotsRes = await request.get(`${E2E_API_URL}/api/lotes`, {
      headers: { Authorization: `Bearer ${account.token}` }
    });
    expect(lotsRes.status()).toBe(200);
    const serverLots = (await lotsRes.json()) as Array<{ idLote: string; nombre: string }>;
    const syncedLot = serverLots.find((l) => l.nombre === lotName);
    expect(syncedLot).toBeTruthy();

    const serverAnimals = await fetchServerAnimals(request, account.token);
    const firstMatches = serverAnimals.filter((a) => a.arete === arete1);
    const secondMatches = serverAnimals.filter((a) => a.arete === arete2);
    expect(firstMatches).toHaveLength(1);
    expect(secondMatches).toHaveLength(1);
    const [syncedA1] = firstMatches;
    const [syncedA2] = secondMatches;
    expect(syncedA1?.idLote).toBe(syncedLot?.idLote);
    expect(syncedA1?.idPotrero).toBe(pastureId[0]);
    expect(syncedA2?.idLote).toBe(syncedLot?.idLote);
    expect(syncedA2?.idPotrero).toBeNull();
  });
});
