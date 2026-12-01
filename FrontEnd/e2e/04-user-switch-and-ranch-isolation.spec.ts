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

test('la PWA instalada abre el inicio de sesión y muestra una confirmación temporal al sincronizar', async ({ page, request }) => {
  await page.addInitScript(() => {
    const original = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      const result = original(query);
      if (query === '(display-mode: standalone)') Object.defineProperty(result, 'matches', { value: true });
      return result;
    };
  });
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByLabel(/Correo electrónico/i)).toBeVisible();
  await expect(page.getByText('Volver al inicio')).toHaveCount(0);

  const account = await provisionIsolatedAccount(request, { prefix: 'pwa-start' });
  await loginViaUi(page, account.correo, account.contrasena);
  await expect(page.getByTestId('topbar-sync-status')).toHaveAttribute('data-sync-state', 'synced');
  await expect(page.getByTestId('sync-status-badge')).toHaveCount(0);
  await expect(page.getByTestId('dashboard-sync-summary')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sincronizar datos' }).click();
  await expect(page.getByText('Sincronización completada', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cerrar aviso de sincronización' }).click();
  await expect(page.getByText('Sincronización completada', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: /Centro de sincronización/ }).click();
  await expect(page.getByRole('button', { name: 'Cerrar panel de sincronización' })).toBeVisible();
});

test('rehidrata la sesión HttpOnly y sincroniza una escritura tras reabrir la PWA', async ({ context, page, request }) => {
  const user = await provisionIsolatedAccount(request, { prefix: 'cookie-reopen' });
  await loginViaUi(page, user.correo, user.contrasena);
  await page.close();

  const reopened = await context.newPage();
  const sessionResponse = reopened.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/auth/session' && response.request().method() === 'GET'
  );
  await reopened.goto('/dashboard');
  const session = await sessionResponse;
  expect(session.status()).toBe(200);
  expect(await session.request().headerValue('authorization')).toBeNull();
  const sessionInfo = await session.json();
  expect(sessionInfo).toMatchObject({ idUsuario: user.idUsuario });
  expect(sessionInfo).not.toHaveProperty('token');
  await expect(reopened.getByRole('heading', { name: /Resumen del Rancho/i })).toBeVisible();

  const arete = `COOKIE-${Date.now()}`;
  await reopened.goto('/cattle/new');
  await reopened.locator('#cattle-arete').fill(arete);
  await reopened.locator('#cattle-sexo').selectOption('Hembra');
  await reopened.locator('#cattle-raza-select').selectOption('Angus');
  await reopened.getByRole('button', { name: /Registrar Animal/i }).click();
  await reopened.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
  const idAnimal = new URL(reopened.url()).pathname.split('/').at(-1);
  await expect.poll(async () =>
    (await fetchServerAnimals(request, user.token)).find((animal) => animal.arete === arete)
  ).toMatchObject({ idAnimal, idRancho: user.idRancho });
  await waitForZeroPendingOutbox(reopened, user.idUsuario);
});

test.describe('WebAuthn virtual en un dominio localhost', () => {
  test.use({ baseURL: `http://localhost:${process.env.E2E_APP_PORT || '4179'}` });

  for (const hasPrf of [true, false]) {
    test(`autenticador virtual WebAuthn con PRF=${hasPrf} protege el desbloqueo local`, async ({ context, page, request }) => {
      const cdp = await context.newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
        protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true,
        hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf
      } });
      try {
        const account = await provisionIsolatedAccount(request, { prefix: hasPrf ? 'webauthn-prf' : 'webauthn-pin' });
        await loginViaUi(page, account.correo, account.contrasena);
        await page.goto('/profile');
        await page.getByLabel('PIN local (6-12 dígitos)').fill('482913');
        await page.getByLabel('Confirmar PIN').fill('482913');
        await page.getByRole('button', { name: 'Activar desbloqueo offline' }).click();
        await page.getByRole('button', { name: /Registrar.*(?:Passkey|biometría)/i }).click();
        await expect(page.getByRole('button', { name: 'Desactivar Passkey' })).toBeVisible();
        const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
        expect(credentials).toHaveLength(1);
      await expect(page.getByText(hasPrf ? /Llave de acceso lista/ : /usa tu PIN local/i)).toBeVisible();
        await page.getByRole('button', { name: 'Bloquear ahora' }).click();
        await expect(page).toHaveURL(/\/unlock$/);
        await page.getByRole('button', { name: /Usar.*(?:Passkey|biometría)/i }).click();
        if (!hasPrf) {
          await expect(page.getByRole('alert')).toContainText('Introduce tu PIN local');
          await expect(page).toHaveURL(/\/unlock$/);
          await page.getByLabel(/PIN local/i).fill('482913');
          await page.getByRole('button', { name: 'Desbloquear datos locales' }).click();
        }
        await expect(page.getByRole('heading', { name: /Resumen del Rancho/i })).toBeVisible();
      } finally {
        await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
      }
    });
  }
});

test('mantiene el bloqueo local al recargar y conserva el expediente tras desbloquear con PIN', async ({ page, request }) => {
  const user = await provisionIsolatedAccount(request, { prefix: 'pin-reload' });
  await loginViaUi(page, user.correo, user.contrasena);
  const arete = `PIN-${Date.now()}`;
  await page.goto('/cattle/new');
  await page.locator('#cattle-arete').fill(arete);
  await page.locator('#cattle-sexo').selectOption('Hembra');
  await page.locator('#cattle-raza-select').selectOption('Angus');
  await page.getByRole('button', { name: /Registrar Animal/i }).click();
  await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
  const idAnimal = new URL(page.url()).pathname.split('/').at(-1);
  await waitForZeroPendingOutbox(page, user.idUsuario);
  await page.goto('/profile');
  await page.getByLabel('PIN local (6-12 dígitos)').fill('482913');
  await page.getByLabel('Confirmar PIN').fill('482913');
  await page.getByRole('button', { name: 'Activar desbloqueo offline' }).click();
  await page.getByRole('button', { name: 'Bloquear ahora' }).click();
  await expect(page).toHaveURL(/\/unlock$/);

  const persistedLock = () => page.evaluate(async (userId) => {
    return await new Promise<boolean>((resolve, reject) => {
      const opening = indexedDB.open('GanaBiviSecurityVault');
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        const vault = opening.result;
        const tx = vault.transaction('meta', 'readonly');
        const reading = tx.objectStore('meta').get(`locked_session:${userId}`);
        tx.oncomplete = () => { vault.close(); resolve(Boolean(reading.result)); };
        tx.onerror = () => { vault.close(); reject(tx.error); };
      };
    });
  }, user.idUsuario);
  await expect.poll(persistedLock).toBe(true);
  await page.goto('/dashboard');
  await page.reload();
  await expect(page).toHaveURL(/\/unlock$/);
  await expect(page.getByRole('heading', { name: /Resumen del Rancho/i })).toHaveCount(0);

  await page.getByLabel(/PIN local/i).fill('482913');
  await page.getByRole('button', { name: 'Desbloquear datos locales' }).click();
  await expect(page.getByRole('heading', { name: /Resumen del Rancho/i })).toBeVisible();
  await expect.poll(persistedLock).toBe(false);
  const persistedAnimal = (await readUserIndexedDb(page, user.idUsuario)).cattle.find((item) => item.id === idAnimal);
  expect(persistedAnimal).toMatchObject({ id: idAnimal, ranchId: user.idRancho });
  expect(persistedAnimal).not.toHaveProperty('arete');
  await page.getByRole('link', { name: /Bovinos/ }).click();
  await expect(page.getByText(arete)).toBeVisible();
});

test.describe('Escenario I — Cambio de Usuario y Aislamiento Estricto por Rancho', () => {
  test('I: cambiar de usuario aísla IndexedDB por cuenta, impide ver datos ajenos y bloquea acceso cruzado con HTTP 403', async ({
    context,
    page,
    request
  }) => {
    const userA = await provisionIsolatedAccount(request, { prefix: 'iso-a' });
    const userB = await provisionIsolatedAccount(request, { prefix: 'iso-b' });

    const areteA = `ISO-A-${Date.now().toString().slice(-5)}`;
    const areteB = `ISO-B-${Date.now().toString().slice(-5)}`;

    // 1. Usuario A inicia sesión y registra un bovino en Rancho A
    await loginViaUi(page, userA.correo, userA.contrasena);
    await page.goto('/cattle/new');
    await page.locator('#cattle-arete').fill(areteA);
    await page.locator('#cattle-sexo').selectOption('Hembra');
    await page.locator('#cattle-raza-select').selectOption('Angus');
    await page.getByRole('button', { name: /Registrar Animal/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    const firstId = new URL(page.url()).pathname.split('/').at(-1);
    await page.goto('/cattle');
    await waitForZeroPendingOutbox(page, userA.idUsuario);
    await expect(page.getByText(areteA)).toBeVisible();

    const pendingTag = `PENDIENTE-A-${Date.now()}`;
    await page.goto('/cattle/new');
    await expect(page.locator('#cattle-arete')).toBeVisible();
    await setNetworkOnlineState(context, [page], false);
    await page.locator('#cattle-arete').fill(pendingTag);
    await page.locator('#cattle-sexo').selectOption('Hembra');
    await page.locator('#cattle-raza-select').selectOption('Angus');
    await page.getByRole('button', { name: /Registrar Animal/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    const pendingId = new URL(page.url()).pathname.split('/').at(-1);
    expect((await readUserIndexedDb(page, userA.idUsuario)).outbox)
      .toContainEqual(expect.objectContaining({ idEntidad: pendingId, estado: 'pending' }));

    // 2. Usuario A cierra sesión desde Mi Perfil
    await page.getByRole('link', { name: 'Mi Perfil' }).click();
    await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
    await page.waitForURL('**/login');
    await setNetworkOnlineState(context, [page], true);

    // 3. Usuario B inicia sesión en el MISMO navegador
    await loginViaUi(page, userB.correo, userB.contrasena);
    await page.goto('/cattle');
    await waitForZeroPendingOutbox(page, userB.idUsuario);

    // Usuario B NO debe ver ningún animal ni rancho de Usuario A
    await expect(page.getByText(areteA)).toHaveCount(0);
    const snapB = await readUserIndexedDb(page, userB.idUsuario);
    expect(snapB.dbName).toBe(`FarmBoviLocalDB_${userB.idUsuario}`);
    expect(snapB.cattle.some((c) => c.id === firstId)).toBe(false);
    expect(snapB.cattle.some((c) => c.id === pendingId)).toBe(false);
    expect(snapB.outbox.some((op) => op.idEntidad === pendingId)).toBe(false);
    expect((await readUserIndexedDb(page, userA.idUsuario)).outbox)
      .toContainEqual(expect.objectContaining({ idEntidad: pendingId, estado: 'pending' }));

    // Usuario B crea su propio animal en Rancho B
    await page.goto('/cattle/new');
    await page.locator('#cattle-arete').fill(areteB);
    await page.locator('#cattle-sexo').selectOption('Macho');
    await page.locator('#cattle-raza-select').selectOption('Brahman');
    await page.getByRole('button', { name: /Registrar Animal/i }).click();
    await page.waitForURL(/\/cattle\/[0-9a-f-]{36}$/);
    await page.goto('/cattle');
    await waitForZeroPendingOutbox(page, userB.idUsuario);
    await expect(page.getByText(areteB)).toBeVisible();
    await expect(page.getByText(areteA)).toHaveCount(0);

    // Verificación directa contra el Backend real: Usuario B recibe 403 al consultar Pull de Rancho A
    const forbiddenPull = await request.get(
      `${E2E_API_URL}/api/sync/cambios?entidad=cattle&idRancho=${userA.idRancho}`,
      { headers: { Authorization: `Bearer ${userB.token}` } }
    );
    expect(forbiddenPull.status()).toBe(403);

    // 4. Volver a cambiar a Usuario A -> sus datos en Rancho A permanecen íntegros y sin mezcla de Usuario B
    await page.goto('/profile');
    await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
    await page.waitForURL('**/login');

    await loginViaUi(page, userA.correo, userA.contrasena);
    await page.goto('/cattle');
    await expect(page.getByText(areteA)).toBeVisible();
    await expect(page.getByText(areteB)).toHaveCount(0);
    await expect.poll(async () =>
      (await fetchServerAnimals(request, userA.token)).find((animal) => animal.arete === pendingTag)
    ).toMatchObject({ idAnimal: pendingId, idRancho: userA.idRancho });
  });
});
