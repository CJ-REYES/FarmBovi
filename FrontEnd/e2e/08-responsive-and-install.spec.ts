import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type Locator, type Page } from '@playwright/test';
import {
  E2E_API_URL,
  loginViaUi,
  provisionIsolatedAccount,
  readUserIndexedDb,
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

// La emulación de dispositivos no crea por sí misma un teclado ni desplaza el viewport visual.
async function simulateVisualViewport(page: Page, geometry: Record<string, number> | null): Promise<void> {
  await page.evaluate((values) => {
    const viewport = window.visualViewport!;
    for (const property of ['height', 'offsetTop', 'scale']) {
      if (values?.[property] !== undefined) {
        Object.defineProperty(viewport, property, { configurable: true, value: values[property] });
      } else {
        Reflect.deleteProperty(viewport, property);
      }
    }
    viewport.dispatchEvent(new Event('resize'));
  }, geometry);
}

async function expectInside(
  element: Locator,
  area: { top: number; right: number; bottom: number; left: number }
): Promise<void> {
  await expect(element).toBeVisible();
  await expect(async () => {
    const box = await element.boundingBox();
    expect(box).not.toBeNull();
    if (!box) return;
    expect(box.x).toBeGreaterThanOrEqual(area.left);
    expect(box.y).toBeGreaterThanOrEqual(area.top);
    expect(box.x + box.width).toBeLessThanOrEqual(area.right);
    expect(box.y + box.height).toBeLessThanOrEqual(area.bottom);
  }).toPass({ timeout: 5_000 });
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
    await simulateVisualViewport(page, { height: 300, offsetTop: 18 });
    await expect(page.locator('.app-page-viewport')).toHaveCSS('height', '300px');
    await expect(page.locator('.app-page-viewport')).toHaveCSS('top', '18px');
    await loginEmail.blur();
    await expect(page.locator('.app-page-viewport')).toHaveCSS('height', '300px');
    await simulateVisualViewport(page, null);
    await expect(page.locator('.app-page-viewport')).toHaveCSS('height', '568px');
    await expect(page.locator('.app-page-viewport')).toHaveCSS('top', '0px');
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

test('lee varias filas cifradas en Ranchos, Inventario y Resumen', {
  tag: '@responsive'
}, async ({ page, request }) => {
  await page.setViewportSize(mobileViewports[1]);
  const account = await provisionIsolatedAccount(request, { prefix: 'inventory-cursor' });
  const additionalRanches = ['Rancho Cursor Norte', 'Rancho Cursor Sur'];
  for (const nombre of additionalRanches) {
    const ranch = await request.post(`${E2E_API_URL}/api/ranchos`, {
      headers: { Authorization: `Bearer ${account.token}` },
      data: { nombre, ubicacionGeneral: 'Chihuahua Norte', estado: 'Activo' }
    });
    expect(ranch.status()).toBe(201);
  }
  const aretes = Array.from({ length: 3 }, () => `PWA-${crypto.randomUUID().slice(0, 8)}`);
  for (const arete of aretes) {
    const animal = await request.post(`${E2E_API_URL}/api/animales`, {
      headers: { Authorization: `Bearer ${account.token}` },
      data: {
        idRancho: account.idRancho, arete, raza: 'Angus', sexo: 'Hembra',
        fechaIngreso: '2026-11-29', procedencia: 'PROPIO', estado: 'Activo'
      }
    });
    expect(animal.status()).toBe(201);
  }

  await loginViaUi(page, account.correo, account.contrasena);
  const cursorErrors: string[] = [];
  page.on('pageerror', (err) => {
    if (/TransactionInactiveError|IDBCursor/.test(`${err.name} ${err.message}`)) {
      cursorErrors.push(err.message);
    }
  });
  await expect.poll(async () => {
    const { cattle, ranches } = await readUserIndexedDb(page, account.idUsuario);
    return {
      cattle: cattle.filter((row) => '_ganabiviEncrypted' in row && !('arete' in row)).length,
      ranches: ranches.filter((row) => '_ganabiviEncrypted' in row && !('nombre' in row)).length
    };
  }).toEqual({ cattle: 3, ranches: 3 });

  await page.goto('/ranches');
  await expect(page.getByRole('heading', { name: 'Ranchos', exact: true })).toBeVisible();
  for (const nombre of additionalRanches) {
    await expect(page.getByText(nombre, { exact: true }).last()).toBeVisible();
  }
  await page.goto('/dashboard');
  await expect(page.getByRole('heading', { name: 'Resumen del Rancho' })).toBeVisible();
  await page.getByRole('button', { name: 'Abrir menú de navegación' }).click();
  await page.locator('#sidebar-active-ranch-select').selectOption(account.idRancho);
  await page.getByRole('button', { name: 'Cerrar menú de navegación' }).click();
  await expect(page.getByText('Hembras: 3 | Machos: 0')).toBeVisible();

  await page.goto('/cattle');
  await expect(page.getByRole('heading', { name: 'Inventario de Animales' })).toBeVisible();
  for (const arete of aretes) {
    await expect(page.getByText(arete, { exact: true }).first()).toBeVisible();
  }
  await expect(page.getByText('No se pudo cargar el inventario')).toHaveCount(0);
  expect(cursorErrors).toEqual([]);
});

test('mantiene los controles de cabeceras públicas dentro de los insets al desplazar y rotar', {
  tag: '@responsive'
}, async ({ browser }) => {
  const context = await browser.newContext({ isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    for (const { width, height, top, right, bottom, left } of [
      { width: 390, height: 844, top: 47, right: 0, bottom: 34, left: 0 },
      { width: 736, height: 414, top: 12, right: 44, bottom: 20, left: 44 }
    ]) {
      await page.setViewportSize({ width, height });
      const area = { top, left, right: width - right, bottom: height - bottom };
      for (const path of ['/', '/install']) {
        await page.goto(path);
        await applySafeAreas(page, { top, right, bottom, left });
        const header = page.getByRole('banner');
        const pageViewport = page.locator('.app-page-viewport');
        const expectHeaderInSafeArea = async () => {
          await expect(header).toHaveCSS('padding-top', `${top}px`);
          expect((await header.boundingBox())?.y).toBe(0);
          expect(await pageViewport.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(width - right - left);
          for (const control of await header.locator('a:visible, button:visible').all()) {
            await expectInside(control, area);
          }
        };
        await expectHeaderInSafeArea();
        await pageViewport.evaluate((element) => { element.scrollTop = element.scrollHeight; });
        expect(await pageViewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        await expectHeaderInSafeArea();
      }

      for (const path of ['/register', '/login', '/session-status']) {
        await page.goto(path);
        await applySafeAreas(page, { top, right, bottom, left });
        const heading = page.getByRole('heading', { level: 1 });
        await heading.scrollIntoViewIfNeeded();
        await expectInside(heading, area);
      }
    }
  } finally {
    await context.close();
  }
});

test('la navegación instalada simulada mantiene campos y acciones accesibles con viewport visual reducido', {
  tag: '@responsive'
}, async ({ browser, request }) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'responsive-standalone' });
  const context = await browser.newContext({
    isMobile: true, hasTouch: true, reducedMotion: 'reduce', viewport: { width: 390, height: 844 }
  });
  try {
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    });
    const page = await context.newPage();
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await loginViaUi(page, account.correo, account.contrasena);

    await page.goto('/sanidad');
    await applySafeAreas(page, { top: 42, right: 12, bottom: 20, left: 12 });
    const header = page.getByRole('banner');
    const menu = header.getByRole('button', { name: 'Abrir menú de navegación' });
    await expect(header).toHaveCSS('padding-top', '42px');
    expect((await header.boundingBox())?.y).toBe(0);
    await expectInside(menu, { top: 42, right: 378, bottom: 824, left: 12 });

    await menu.click();
    const drawer = page.getByRole('dialog', { name: 'Menú de navegación' });
    await expectInside(drawer.getByRole('button', { name: 'Cerrar menú de navegación' }), {
      top: 42, right: 378, bottom: 824, left: 12
    });
    await drawer.getByRole('button', { name: 'Cerrar menú de navegación' }).click();

    const syncControl = header.getByTestId('topbar-sync-status');
    await syncControl.click();
    const syncDialog = page.getByRole('dialog', { name: 'Centro de sincronización' });
    const closeSync = syncDialog.getByRole('button', { name: 'Cerrar panel de sincronización' });
    await expectInside(closeSync, { top: 42, right: 374, bottom: 824, left: 16 });
    await closeSync.click();

    await page.getByRole('button', { name: 'Registrar Evento Sanitario', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Registrar Evento Sanitario' });
    const field = dialog.locator('#health-event-observaciones');
    await field.focus();
    await simulateVisualViewport(page, { height: 300, offsetTop: 26 });
    await expect(dialog).toHaveCSS('top', '26px');
    await expect(dialog).toHaveCSS('height', '300px');
    const dialogSafeArea = { top: 68, right: 374, bottom: 306, left: 16 };
    await expectInside(field, dialogSafeArea);
    await field.fill('Prueba de accesibilidad con teclado simulado');
    for (const action of [dialog.locator('button[type="submit"]'), dialog.getByRole('button', { name: 'Cancelar' })]) {
      await action.scrollIntoViewIfNeeded();
      await expectInside(action, dialogSafeArea);
    }
    await dialog.getByRole('button', { name: 'Cancelar' }).click();
    await expect(dialog).toBeHidden();
    await simulateVisualViewport(page, null);

    await page.goto('/cattle/new');
    await applySafeAreas(page, { top: 42, right: 12, bottom: 20, left: 12 });
    const observations = page.locator('#cattle-observaciones');
    await observations.focus();
    await simulateVisualViewport(page, { height: 300, offsetTop: 26 });
    const shell = page.locator('.app-shell-viewport');
    await expect(shell).toHaveCSS('height', '300px');
    await expect(shell).toHaveCSS('top', '26px');
    const scrollport = page.locator('#main-content');
    const scrollerBounds = (await scrollport.boundingBox())!;
    const cattleSafeArea = { top: scrollerBounds.y, right: 378, bottom: 306, left: 12 };
    await expectInside(observations, cattleSafeArea);
    const save = page.getByRole('button', { name: 'Registrar Animal' });
    await save.scrollIntoViewIfNeeded();
    await expectInside(save, cattleSafeArea);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    // Un viewport visual reducido por zoom se mantiene bajo control del usuario.
    await simulateVisualViewport(page, { height: 300, offsetTop: 26, scale: 1.2 });
    await expect(shell).toHaveCSS('height', '844px');
    await expect(shell).toHaveCSS('top', '0px');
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
