import { test, expect } from '@playwright/test';
import {
  fetchServerAnimals,
  loginViaUi,
  provisionIsolatedAccount,
  readUserIndexedDb,
  setNetworkOnlineState,
  triggerManualSyncUi,
  waitForZeroPendingOutbox
} from './support/e2e-helpers';

test.describe('Escenarios D, H y O — Multidispositivo, Resolución de Conflictos y Responsive Web/Móvil', () => {
  test('D/H/O: dos dispositivos (Desktop Web + Móvil 390x844) crean operaciones, resuelven conflicto 409 y consultan los mismos datos', async ({
    browser,
    request
  }) => {
    const account = await provisionIsolatedAccount(request, {
      prefix: 'multidev',
      createLot: true
    });

    // Dos contextos de navegador completamente aislados: Desktop Web (1440x900) y Móvil (390x844)
    const desktopCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'allow'
    });
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'allow'
    });

    try {
      const desktopPage = await desktopCtx.newPage();
      const mobilePage = await mobileCtx.newPage();

      await loginViaUi(desktopPage, account.correo, account.contrasena);
      await loginViaUi(mobilePage, account.correo, account.contrasena);

      // =======================================================================
      // ESCENARIO D: Crear operaciones distintas en 2 dispositivos y converger
      // =======================================================================
      const areteDesktop = `WEB-${Date.now().toString().slice(-5)}`;
      const areteMobile = `MOB-${Date.now().toString().slice(-5)}`;

      // Dispositivo A (Desktop) crea animal compartido offline y luego sincroniza
      await desktopPage.goto('/cattle/new');
      await expect(desktopPage.locator('#cattle-arete')).toBeVisible();
      await setNetworkOnlineState(desktopCtx, [desktopPage], false);
      await desktopPage.locator('#cattle-arete').fill(areteDesktop);
      await desktopPage.locator('#cattle-sexo').selectOption('Hembra');
      await desktopPage.locator('#cattle-raza-select').selectOption('Angus');
      await desktopPage.locator('#cattle-observaciones').fill('Alta desde Desktop Web');
      await desktopPage.getByRole('button', { name: /Registrar Animal/i }).click();
      await desktopPage.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);

      // Dispositivo B (Móvil) crea otro animal offline simultáneamente
      await mobilePage.goto('/cattle/new');
      await expect(mobilePage.locator('#cattle-arete')).toBeVisible();
      await setNetworkOnlineState(mobileCtx, [mobilePage], false);
      await mobilePage.locator('#cattle-arete').fill(areteMobile);
      await mobilePage.locator('#cattle-sexo').selectOption('Macho');
      await mobilePage.locator('#cattle-raza-select').selectOption('Brahman');
      await mobilePage.locator('#cattle-observaciones').fill('Alta desde Teléfono Campo');
      await mobilePage.getByRole('button', { name: /Registrar Animal/i }).click();
      await mobilePage.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);

      // Ambos reconectan y sincronizan Push + Pull contra el mismo Backend real
      await setNetworkOnlineState(desktopCtx, [desktopPage], true);
      await setNetworkOnlineState(mobileCtx, [mobilePage], true);
      await waitForZeroPendingOutbox(desktopPage, account.idUsuario);
      await waitForZeroPendingOutbox(mobilePage, account.idUsuario);

      // Pull explícito en ambos para recibir lo que subió el otro dispositivo
      await triggerManualSyncUi(desktopPage);
      await triggerManualSyncUi(mobilePage);

      // =======================================================================
      // ESCENARIO O: Consultar exactamente los mismos datos en Web y Móvil + verificar Responsive
      // =======================================================================
      await desktopPage.goto('/cattle');
      await expect(desktopPage.getByText(areteDesktop)).toBeVisible();
      await expect(desktopPage.getByText(areteMobile)).toBeVisible();

      await mobilePage.goto('/cattle');
      await expect(mobilePage.getByText(areteDesktop)).toBeVisible();
      await expect(mobilePage.getByText(areteMobile)).toBeVisible();

      // Validar layout responsive en móvil (sin overflow horizontal y menú lateral accesible)
      const mobileOverflow = await mobilePage.evaluate(() => {
        return document.documentElement.scrollWidth <= document.documentElement.clientWidth + 2;
      });
      expect(mobileOverflow).toBe(true);

      await mobilePage.getByRole('button', { name: /Abrir menú de navegación/i }).click();
      await expect(mobilePage.locator('aside').getByText(account.nombreRancho)).toBeVisible();
      await mobilePage.keyboard.press('Escape');

      // Validar Dashboard en ambos viewports con la misma población activa (2 cabezas)
      await desktopPage.goto('/dashboard');
      await expect(desktopPage.getByText('Hembras: 1 | Machos: 1')).toBeVisible();
      await mobilePage.goto('/dashboard');
      await expect(mobilePage.getByText('Hembras: 1 | Machos: 1')).toBeVisible();

      // =======================================================================
      // ESCENARIO H: Conflicto real HTTP 409 VERSION_MISMATCH y resolución en UI
      // =======================================================================
      await desktopPage.goto('/cattle');
      await mobilePage.goto('/cattle');
      const desktopEdit = desktopPage.getByLabel(`Editar ${areteDesktop}`).first();
      const mobileEdit = mobilePage.getByLabel(`Editar ${areteDesktop}`).first();
      await expect(desktopEdit).toBeVisible();
      await expect(mobileEdit).toBeVisible();

      // Ambos dispositivos se desconectan teniendo v1 de `areteDesktop`
      await setNetworkOnlineState(desktopCtx, [desktopPage], false);
      await setNetworkOnlineState(mobileCtx, [mobilePage], false);

      // Desktop edita observaciones offline (base v1)
      await desktopEdit.click();
      await desktopPage.waitForURL('**/cattle/*/edit');
      await desktopPage.locator('#cattle-observaciones').fill('Edición Desktop v2');
      await desktopPage.getByRole('button', { name: /Guardar Cambios/i }).click();
      await desktopPage.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);

      // Móvil edita el MISMO animal offline (base v1 -> provocará 409)
      await mobileEdit.click();
      await mobilePage.waitForURL('**/cattle/*/edit');
      await mobilePage.locator('#cattle-observaciones').fill('Edición Móvil Ganadora v3');
      await mobilePage.getByRole('button', { name: /Guardar Cambios/i }).click();
      await mobilePage.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);

      // Desktop reconecta primero -> sube v2 limpiamente
      await setNetworkOnlineState(desktopCtx, [desktopPage], true);
      await waitForZeroPendingOutbox(desktopPage, account.idUsuario);

      // Móvil reconecta después -> Backend real responde HTTP 409 VERSION_MISMATCH
      await setNetworkOnlineState(mobileCtx, [mobilePage], true);
      await expect
        .poll(
          async () => {
            const snap = await readUserIndexedDb(mobilePage, account.idUsuario);
            return snap.syncConflicts.filter((c) => c.estadoResolucion === 'pendiente').length;
          },
          { timeout: 20_000, message: 'Expected real HTTP 409 conflict to be recorded in IndexedDB' }
        )
        .toBe(1);

      // Abrir Centro de Sincronización en Móvil y resolver conflicto conservando cambio local (rebase a v2 -> v3)
      await mobilePage.goto('/settings?tab=sincronizacion');
      await expect(mobilePage.getByTestId('sync-status-panel')).toBeVisible();
      await expect(mobilePage.getByTestId('panel-conflicts-count')).toHaveText('1');

      const keepLocalBtn = mobilePage.getByRole('button', {
        name: /Conservar cambio local \(rebasar a v2\)/i
      });
      await expect(keepLocalBtn).toBeVisible();
      await keepLocalBtn.click();

      // La cola puede parecer vacía antes de que la UI termine de encolar el rebase.
      await expect.poll(async () => {
        const animals = await fetchServerAnimals(request, account.token);
        const resolved = animals.find((a) => a.arete === areteDesktop);
        return { version: resolved?.versionRegistro, observations: resolved?.observaciones };
      }, { timeout: 20_000 }).toEqual({ version: 3, observations: 'Edición Móvil Ganadora v3' });

      await waitForZeroPendingOutbox(mobilePage, account.idUsuario);
      await expect(mobilePage.getByTestId('panel-conflicts-count')).toHaveText('0');
    } finally {
      await desktopCtx.close();
      await mobileCtx.close();
    }
  });
});
