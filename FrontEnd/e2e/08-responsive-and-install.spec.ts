import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type Page } from '@playwright/test';
import {
  loginViaUi,
  provisionIsolatedAccount,
  setNetworkOnlineState
} from './support/e2e-helpers';

const mobileViewports = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 844, height: 390 },
  { width: 768, height: 1024 }
];

async function applySafeAreas(page: Page, insets: Record<string, number>): Promise<void> {
  await page.evaluate((values) => {
    for (const [edge, pixels] of Object.entries(values)) {
      document.documentElement.style.setProperty(`--safe-area-${edge}`, `${pixels}px`);
    }
  }, insets);
}

test('mantiene los controles y formularios dentro del viewport útil y abre Sanidad offline', async ({
  browser,
  request
}) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'responsive' });
  const context = await browser.newContext({ isMobile: true, hasTouch: true, viewport: mobileViewports[0] });
  try {
    const page = await context.newPage();
    for (const route of ['/', '/install', '/login']) {
      await page.goto(route);
      await applySafeAreas(page, { top: 42, bottom: 20 });
      const visibleHeading = page.getByRole('heading', { level: 1 });
      await expect(visibleHeading).toBeVisible();
      expect((await visibleHeading.boundingBox())?.y).toBeGreaterThanOrEqual(42);
    }

    const loginEmail = page.getByLabel(/Correo electrónico/i);
    await expect(loginEmail).toHaveCSS('font-size', '16px');
    await loginEmail.focus();
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Object.defineProperty(viewport, 'height', { configurable: true, value: 300 });
      viewport.dispatchEvent(new Event('resize'));
    });
    await expect(page.locator('.app-page-viewport')).toHaveCSS('height', '300px');
    await loginEmail.blur();
    await expect(page.locator('.app-page-viewport')).toHaveCSS('height', '568px');
    await loginViaUi(page, account.correo, account.contrasena);
    await page.goto('/profile');
    await page.getByLabel('PIN local (6-12 dígitos)').fill('582913');
    await page.getByLabel('Confirmar PIN').fill('582913');
    await page.getByRole('button', { name: 'Activar desbloqueo offline' }).click();
    await expect(page.getByRole('button', { name: 'Bloquear ahora' })).toBeVisible();
    await page.goto('/sanidad');
    await expect(page.getByRole('heading', { name: 'Salud y Tratamientos' })).toBeVisible();

    const menu = page.getByRole('button', { name: 'Abrir menú de navegación' });
    const navigation = page.getByRole('navigation', { name: 'Navegación principal' });

    for (const viewport of mobileViewports) {
      await page.setViewportSize(viewport);
      const insets = viewport.width > viewport.height
        ? { top: 0, right: 28, bottom: 12, left: 28 }
        : { top: 42, right: 0, bottom: 20, left: 0 };
      // Chromium emula dimensiones. Se inyectan insets para comprobar cómo los consume el CSS.
      await applySafeAreas(page, insets);

      await expect(menu).toBeVisible();
      await expect(navigation).toBeHidden();
      const menuBox = await menu.boundingBox();
      expect(menuBox?.width).toBeGreaterThanOrEqual(44);
      expect(menuBox?.height).toBeGreaterThanOrEqual(44);
      expect(menuBox?.y).toBeGreaterThanOrEqual(insets.top);
      expect(menuBox?.x).toBeGreaterThanOrEqual(insets.left);

      const header = page.getByRole('banner');
      const geometry = await header.evaluate((element) => ({
        controlsFit: element.scrollWidth <= element.clientWidth,
        withinPage: document.documentElement.scrollWidth <= window.innerWidth
      }));
      expect(geometry).toEqual({ controlsFit: true, withinPage: true });
    }

    await menu.focus();
    await page.keyboard.press('Enter');
    const drawer = page.getByRole('dialog', { name: 'Menú de navegación' });
    const closeMenu = drawer.getByRole('button', { name: 'Cerrar menú de navegación' });
    await expect(drawer).toBeVisible();
    await expect(closeMenu).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(menu).toBeFocused();

    const syncCenter = page.getByTestId('topbar-sync-status');
    await syncCenter.click();
    await expect(page.getByRole('dialog', { name: 'Centro de sincronización' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Centro de sincronización' })).toBeHidden();
    await expect(syncCenter).toBeFocused();

    // Reducir la altura disponible como al abrir el teclado, conservando la prueba de insets.
    await page.setViewportSize({ width: 320, height: 320 });
    const openHealthForm = page.getByRole('button', { name: 'Registrar Evento Sanitario', exact: true }).first();
    await openHealthForm.focus();
    await page.keyboard.press('Enter');
    const form = page.getByRole('dialog', { name: 'Registrar Evento Sanitario' });
    await expect(form).toBeVisible();
    await expect(form.locator('#health-event-tipo')).toHaveCSS('font-size', '16px');
    await expect(form.locator('textarea').first()).toHaveCSS('font-size', '16px');
    const panel = form.locator(':scope > div').first();
    const panelBox = await panel.boundingBox();
    expect(panelBox?.y).toBeGreaterThanOrEqual(42);
    expect((panelBox?.y ?? 0) + (panelBox?.height ?? Infinity)).toBeLessThanOrEqual(300);
    expect(await form.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Tab');
    expect(await form.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(form).toBeHidden();
    await expect(openHealthForm).toBeFocused();

    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state)).toBe('activated');
    await setNetworkOnlineState(context, [page], false);
    await page.getByRole('button', { name: 'Nuevo Bovino' }).click();
    await expect(page.locator('#cattle-sexo')).toHaveCSS('font-size', '16px');
    await page.locator('#cattle-arete').fill('PWA-320-RWD');
    await page.locator('#cattle-sexo').selectOption('Hembra');
    await page.locator('#cattle-raza-select').selectOption('Angus');
    await page.getByRole('button', { name: 'Registrar Animal' }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    await syncCenter.click();
    const queue = page.getByRole('list', { name: 'Operaciones en cola' });
    const pending = queue.getByRole('listitem').filter({ hasText: /CREATE.*CATTLE/i });
    await expect(pending).toHaveCount(1);
    await pending.getByText(/Ver detalle técnico/).click();
    await expect(pending.getByText(/idOperacion:/)).toBeVisible();
    expect(await pending.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.getByRole('button', { name: 'Cerrar panel de sincronización' }).click();

    await page.getByRole('link', { name: 'Añadir foto' }).click();
    const galleryInput = page.locator('#boviscale-file-input');
    expect(await galleryInput.getAttribute('capture')).toBeNull();
    const selecting = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Seleccionar Fotografía' }).click();
    const selection = await selecting;
    await selection.setFiles('public/icons/pwa-192.png');
    await expect(page.getByRole('button', { name: /Guardar Fotografía/i })).toBeVisible();

    await page.goto('/sanidad?origen=pwa');
    await expect(page).toHaveURL(/\/unlock$/);
    await page.getByLabel(/PIN local/i).fill('582913');
    await page.getByRole('button', { name: 'Desbloquear datos locales' }).click();
    await expect(page).toHaveURL(/\/sanidad\?origen=pwa$/);
    await expect(page.getByRole('heading', { name: 'Salud y Tratamientos' })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('verifica que Chromium puede instalar GanaBivi y muestra la guía manual de iPad', async ({
  browser,
  request
}, testInfo) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'desktop-layout' });
  const profile = await mkdtemp(join(tmpdir(), 'ganabivi-chromium-'));
  try {
    // Playwright usa incógnito por defecto. La evaluación de instalación requiere un perfil normal.
    const desktop = await chromium.launchPersistentContext(profile, {
      ...testInfo.project.use.launchOptions,
      baseURL: testInfo.project.use.baseURL,
      viewport: { width: 1440, height: 900 }
    });
    try {
      const page = desktop.pages()[0];
      await loginViaUi(page, account.correo, account.contrasena);
      await expect(page.getByRole('navigation', { name: 'Navegación principal' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Abrir menú de navegación' })).toBeHidden();
      await expect(page.getByRole('searchbox', { name: 'Buscar bovinos' })).toBeVisible();
      await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state)).toBe('activated');
      const cdp = await desktop.newCDPSession(page);
      const manifest = await cdp.send('Page.getAppManifest');
      expect(manifest.errors).toEqual([]);
      expect(JSON.parse(manifest.data ?? '{}')).toMatchObject({ name: 'GanaBivi', scope: '/', start_url: '/' });
      const installability = await cdp.send('Page.getInstallabilityErrors');
      expect(installability.installabilityErrors).toEqual([]);
    } finally {
      await desktop.close();
    }
  } finally {
    await rm(profile, { recursive: true, force: true });
  }

  const ipad = await browser.newContext({ viewport: { width: 768, height: 1024 }, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15' });
  try {
    await ipad.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5 });
    });
    const installPage = await ipad.newPage();
    await installPage.goto('/install');
    await expect(installPage.locator('meta[name=apple-mobile-web-app-status-bar-style]')).toHaveAttribute('content', 'black');
    await expect(installPage.getByTestId('ios-install-guide')).toBeVisible();
    await expect(installPage.getByText(/Abrir como app web/)).toBeVisible();
  } finally {
    await ipad.close();
  }
});
