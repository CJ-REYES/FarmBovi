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
      await setNetworkOnlineState(context, [page], false);
      await page.locator('#cattle-arete').fill(areteSw);
      await page.locator('#cattle-sexo').selectOption('Hembra');
      await page.locator('#cattle-raza-select').selectOption('Angus');
      await page.getByRole('button', { name: /Registrar Animal/i }).click();
      await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);

      // Verificar en IndexedDB que el animal offline y su operación Outbox fueron guardados antes de actualizar SW
      const preUpdateSnap = await readUserIndexedDb(page, account.idUsuario);
      expect(preUpdateSnap.cattle.some((c) => c.arete === areteSw)).toBe(true);
      expect(
        preUpdateSnap.outbox.some((op) => op.entidad === 'cattle' && op.estado !== 'confirmed')
      ).toBe(true);

      // Reconectar y esperar a que concluya el ciclo completo Push + Pull (invariante: no interrumpir sync)
      await setNetworkOnlineState(context, [page], true);
      await waitForZeroPendingOutbox(page, account.idUsuario, 20_000);
      await expect(page.getByRole('status').filter({ hasText: /Sincronizado/i }).first()).toBeVisible({
        timeout: 20_000
      });

      // Cerrar toast transitorio de reconexión si sigue visible
      const closeReconnectedBtn = page.getByRole('button', { name: /Cerrar aviso de reconexión/i });
      if (await closeReconnectedBtn.isVisible()) {
        await closeReconnectedBtn.click();
      }

      // 3. Navegar primero a Configuración -> PWA (con todas las peticiones de red ya en reposo)
      await page.getByRole('link', { name: 'Configuración' }).click();
      await page.waitForURL('**/settings*');
      await page.getByRole('button', { name: /Instalación y App \(PWA\)/i }).click();
      await expect(page.getByRole('heading', { name: /Actualizaciones del Service Worker/i })).toBeVisible();
      await page.waitForLoadState('networkidle');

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

      // Aplicar actualización real desde el banner flotante de actualización y esperar la recarga limpia por controllerchange
      const bannerUpdateBtn = page.getByRole('button', { name: 'Actualizar', exact: true });
      const reloadPromise = page.waitForEvent('load', { timeout: 20_000 });
      if (await bannerUpdateBtn.isVisible()) {
        await bannerUpdateBtn.click();
      } else {
        await applyBtn.click();
      }
      await reloadPromise;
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
      expect(postUpdateSnap.cattle.some((c) => c.arete === areteSw)).toBe(true);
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
    await loginViaUi(page, account.correo, account.contrasena);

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

    // =========================================================================
    // ESCENARIO M: Trabajo prolongado (+6 horas simuladas) sin conexión
    // =========================================================================
    await setNetworkOnlineState(context, [page], false);

    const suffix = Date.now().toString().slice(-5);
    const lotName = `Potrero Offline ${suffix}`;
    const arete1 = `H6-A-${suffix}`;
    const arete2 = `H6-B-${suffix}`;

    // 1. Crear Lote offline
    await page.goto('/lots');
    await page.getByRole('button', { name: /Crear Potrero|Nuevo Potrero/i }).first().click();
    const lotDialog = page.getByRole('dialog');
    await lotDialog.getByLabel(/Nombre del Potrero/i).fill(lotName);
    await lotDialog.getByRole('button', { name: /Crear Potrero/i }).click();
    await expect(lotDialog).toBeHidden();
    await expect(page.getByText(lotName)).toBeVisible();

    // 2. Crear 2 animales offline (vinculados al nuevo lote creado offline!)
    await page.goto('/cattle/new');
    await page.locator('#cattle-arete').fill(arete1);
    await page.locator('#cattle-sexo').selectOption('Hembra');
    await page.locator('#cattle-raza-select').selectOption('Angus');
    await page.locator('#cattle-lote').selectOption({ label: lotName });
    await page.getByRole('button', { name: /Registrar Animal/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);

    await page.goto('/cattle/new');
    await page.locator('#cattle-arete').fill(arete2);
    await page.locator('#cattle-sexo').selectOption('Macho');
    await page.locator('#cattle-raza-select').selectOption('Brahman');
    await page.locator('#cattle-lote').selectOption({ label: lotName });
    await page.getByRole('button', { name: /Registrar Animal/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    await page.goto('/cattle');

    // 3. Simular paso de 6 horas sin conexión en las marcas temporales del Outbox real y recargar OFFLINE
    const beforeReloadSnap = await readUserIndexedDb(page, account.idUsuario);
    await page.evaluate(async (targetDbName) => {
      const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(targetDbName);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('outbox', 'readwrite');
        const store = tx.objectStore('outbox');
        const getAllReq = store.getAll();
        getAllReq.onsuccess = () => {
          for (const op of (getAllReq.result as Array<Record<string, unknown>>) || []) {
            if (op.estado !== 'confirmed') {
              store.put({ ...op, fechaCreacion: sixHoursAgo });
            }
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, beforeReloadSnap.dbName);

    // Recargar la SPA estando SIN CONEXIÓN (el Service Worker sirve el App Shell precacheado)
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByText(arete1)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(arete2)).toBeVisible();

    const offlineSnap = await readUserIndexedDb(page, account.idUsuario);
    const queuedBeforeReconnect = offlineSnap.outbox.filter((op) => op.estado !== 'confirmed');
    expect(queuedBeforeReconnect.length).toBeGreaterThanOrEqual(3); // 1 lote + 2 animales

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
    const syncedA1 = serverAnimals.find((a) => a.arete === arete1);
    const syncedA2 = serverAnimals.find((a) => a.arete === arete2);
    expect(syncedA1?.idLote).toBe(syncedLot?.idLote);
    expect(syncedA2?.idLote).toBe(syncedLot?.idLote);
  });
});
