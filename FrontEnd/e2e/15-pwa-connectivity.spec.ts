import { expect, test, type Request } from '@playwright/test';
import {
  E2E_API_URL,
  fetchServerAnimals,
  loginViaUi,
  provisionIsolatedAccount,
  readUserIndexedDb,
  setNetworkOnlineState,
  waitForZeroPendingOutbox
} from './support/e2e-helpers';

test('el Service Worker sirve salud pública sin caché y excluye la API del fallback', async ({ page, request }) => {
  const healthcheck = await request.get('/health');
  expect(healthcheck.status()).toBe(200);
  expect(await healthcheck.text()).toBe('Healthy');

  await page.goto('/login');
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)), {
    timeout: 20_000
  }).toBe(true);

  const health = await page.evaluate(async () => {
    const response = await fetch('/api/health', { credentials: 'omit', cache: 'no-store' });
    return { status: response.status, type: response.headers.get('content-type'),
      cache: response.headers.get('cache-control'), body: await response.text() };
  });
  expect(health).toMatchObject({ status: 200, type: /^text\/plain/, cache: /no-store/, body: 'Healthy' });

  const navigation = await page.goto('/api/health');
  expect(navigation?.fromServiceWorker()).toBe(true);
  expect(navigation?.headers()['content-type']).toMatch(/^text\/plain/);
  expect(await navigation?.text()).toBe('Healthy');
});

test.describe('transiciones de conectividad', () => {
  // Interceptar los fallos de transporte en Playwright; el escenario anterior prueba el SW real.
  test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });

  test('confirma caídas, conserva la cola y reanuda sin duplicar operaciones', async ({ page, request, context }) => {
    const account = await provisionIsolatedAccount(request, { prefix: 'pwa-connectivity' });
    const initialArete = `PWA-BASE-${crypto.randomUUID().slice(0, 8)}`;
    const initialAnimal = await request.post(`${E2E_API_URL}/api/animales`, {
      headers: { Authorization: `Bearer ${account.token}` },
      data: {
        idRancho: account.idRancho, arete: initialArete,
        raza: 'Angus', sexo: 'Hembra', fechaIngreso: '2026-11-29', procedencia: 'PROPIO', estado: 'Activo'
      }
    });
    expect(initialAnimal.status()).toBe(201);
    const { idAnimal } = await initialAnimal.json() as { idAnimal: string };

    let failHealth = 0;
    let singleFailureObserved = false;
    const probesAfterFailure = new Set<Request>();
    const mutationIds: string[] = [];
    await page.route('**/api/health', async (route) => {
      expect(route.request().method()).toBe('GET');
      const headers = await route.request().allHeaders();
      expect(headers).not.toHaveProperty('authorization');
      expect(headers).not.toHaveProperty('cookie');
      if (failHealth > 0) {
        failHealth--;
        if (failHealth === 0) singleFailureObserved = true;
        await route.abort('connectionreset');
      } else {
        if (singleFailureObserved) probesAfterFailure.add(route.request());
        await route.continue();
      }
    });
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/sync/operaciones')) {
        mutationIds.push(req.postDataJSON().idOperacion);
      }
    });

    const resume = async () => {
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
    };

    const historyCodes = () => page.evaluate(() =>
      (JSON.parse(localStorage.getItem('farmbovi_system_alerts_v1') ?? '[]') as Array<{ codigo: string }>)
        .filter(({ codigo }) => ['internet-lost', 'server-unreachable', 'online-restored'].includes(codigo))
        .map(({ codigo }) => codigo)
    );

    await loginViaUi(page, account.correo, account.contrasena);
    const topbar = page.getByTestId('topbar-sync-status');
    await expect(topbar).toHaveAccessibleName(/En línea/);

    failHealth = 1;
    const completedRetry = page.waitForResponse((response) =>
      probesAfterFailure.has(response.request()) && response.ok()
    );
    await resume();
    expect((await completedRetry).status()).toBe(200);
    singleFailureObserved = false;
    await expect(topbar).toHaveAccessibleName(/En línea/);
    expect(await historyCodes()).toEqual([]);

    failHealth = Number.POSITIVE_INFINITY;
    await resume();
    await expect(topbar).toHaveAccessibleName(/Sin conexión al servidor/);
    expect(await page.evaluate(() => navigator.onLine)).toBe(true);
    await page.getByRole('link', { name: 'Mi Perfil', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: /Sin conexión al servidor.*Puedes consultar tu perfil/ })).toBeVisible();
    await resume();
    expect(await historyCodes()).toEqual(['server-unreachable']);

    failHealth = 0;
    await resume();
    await expect(topbar).toHaveAccessibleName(/En línea/);
    // Cargar el módulo de detalle en esta sesión, ya que en este contexto el SW está bloqueado.
    await page.goto(`/cattle/${idAnimal}`);
    await expect(page.getByText(initialArete, { exact: true }).first()).toBeVisible();
    await page.getByRole('button', { name: 'Nuevo Bovino', exact: true }).click();
    await expect(page.locator('#cattle-arete')).toBeVisible();
    await setNetworkOnlineState(context, [page], false);
    await expect(topbar).toHaveAccessibleName(/Sin Internet/);

    const arete = `PWA-NET-${crypto.randomUUID().slice(0, 8)}`;
    await page.locator('#cattle-arete').fill(arete);
    await page.locator('#cattle-sexo').selectOption('Hembra');
    await page.locator('#cattle-raza-select').selectOption('Angus');
    await page.locator('#cattle-procedencia').selectOption('PROPIO');
    await page.getByRole('button', { name: 'Registrar Animal', exact: true }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    await expect(page.getByText(`Animal ${arete} guardado localmente. Pendiente de sincronización.`)).toBeVisible();
    const localId = new URL(page.url()).pathname.split('/').at(-1);
    const { outbox } = await readUserIndexedDb(page, account.idUsuario);
    const operation = outbox.find(({ idEntidad }) => idEntidad === localId);
    expect(operation).toMatchObject({ estado: 'pending' });

    await setNetworkOnlineState(context, [page], true);
    await expect(topbar).toHaveAccessibleName(/En línea/);
    await waitForZeroPendingOutbox(page, account.idUsuario);
    expect(mutationIds.filter((id) => id === operation?.idOperacion)).toHaveLength(1);
    const animals = await fetchServerAnimals(request, account.token);
    expect(animals.filter((animal) => animal.arete === arete)).toHaveLength(1);

    await page.goto('/alerts?seccion=sistema');
    await expect(page.getByText('El dispositivo perdió la conexión a Internet.', { exact: false })).toBeVisible();
    await expect(page.getByText('El dispositivo conserva la conexión a Internet, pero la API de GanaBivi no responde.', {
      exact: false
    })).toBeVisible();
    expect(await historyCodes()).toEqual(['online-restored', 'internet-lost', 'online-restored', 'server-unreachable']);
  });
});
