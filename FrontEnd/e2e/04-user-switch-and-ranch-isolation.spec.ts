import { test, expect } from '@playwright/test';
import {
  E2E_API_URL,
  loginViaUi,
  provisionIsolatedAccount,
  readUserIndexedDb,
  waitForZeroPendingOutbox
} from './support/e2e-helpers';

test.describe('Escenario I — Cambio de Usuario y Aislamiento Estricto por Rancho', () => {
  test('I: cambiar de usuario aísla IndexedDB por cuenta, impide ver datos ajenos y bloquea acceso cruzado con HTTP 403', async ({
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
    await page.goto('/cattle');
    await waitForZeroPendingOutbox(page, userA.idUsuario);
    await expect(page.getByText(areteA)).toBeVisible();

    // 2. Usuario A cierra sesión desde Mi Perfil
    await page.goto('/profile');
    await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
    await page.waitForURL('**/login');

    // 3. Usuario B inicia sesión en el MISMO navegador
    await loginViaUi(page, userB.correo, userB.contrasena);
    await page.goto('/cattle');
    await waitForZeroPendingOutbox(page, userB.idUsuario);

    // Usuario B NO debe ver ningún animal ni rancho de Usuario A
    await expect(page.getByText(areteA)).toHaveCount(0);
    const snapB = await readUserIndexedDb(page, userB.idUsuario);
    expect(snapB.cattle.some((c) => c.arete === areteA)).toBe(false);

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
  });
});
