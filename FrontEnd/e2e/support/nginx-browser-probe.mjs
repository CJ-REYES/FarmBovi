import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const [baseURL, certificate, railwayWorkspace] = process.argv.slice(2);
const origin = new URL(baseURL);
assert.equal(origin.protocol, 'https:');
assert.equal(origin.hostname, '127.0.0.1');
const publicKey = new X509Certificate(readFileSync(certificate)).publicKey;
const spki = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ||
    (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined),
  args: [`--ignore-certificate-errors-spki-list=${spki}`]
});

try {
  const context = await browser.newContext({ baseURL });
  const violations = [];
  await context.exposeBinding('recordPolicyViolation', (_, violation) => violations.push(violation));
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', event => {
      void window.recordPolicyViolation(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  const page = await context.newPage();
  const authStatus = [];
  page.on('response', (response) => {
    const route = new URL(response.url()).pathname;
    if (route.startsWith('/api/auth/') || route === '/api/ranchos') {
      authStatus.push({ route, status: response.status() });
    }
  });
  await page.goto('/install');
  await page.getByRole('heading', { name: /Instala GanaBivi directamente/ }).waitFor();
  await page.waitForFunction(() => Boolean(window.isSecureContext && navigator.serviceWorker.controller));
  const manifest = await page.evaluate(async () => {
    const response = await fetch('/manifest.webmanifest');
    if (!response.ok) throw new Error(`Manifest HTTP ${response.status}`);
    return response.json();
  });
  assert.match(manifest.name, /GanaBivi/);
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.scope, '/');
  assert.equal(new URL(manifest.start_url, baseURL).origin, origin.origin);
  assert.ok(manifest.icons.length >= 2);

  await page.goto('/login');
  const user = railwayWorkspace
    ? JSON.parse(readFileSync(`${railwayWorkspace}/credentials.json`, 'utf8'))[0]
    : { correo: 'restore@example.test', contrasena: 'Fixture-restore-7201!' };
  await page.getByLabel(/Correo electrónico/i).fill(user.correo);
  await page.getByLabel(/^Contraseña/i).fill(user.contrasena);
  await page.getByRole('button', { name: /^Iniciar Sesión$/i }).last().click();
  try {
    await page.waitForURL('**/dashboard');
  } catch (error) {
    console.error('Navegación del fixture HTTPS', JSON.stringify({
      route: new URL(page.url()).pathname,
      authStatus,
      alerts: await page.getByRole('alert').allTextContents()
    }));
    throw error;
  }
  await page.goto('/cattle');
  if (railwayWorkspace) {
    const state = JSON.parse(readFileSync(`${railwayWorkspace}/probe-state.json`, 'utf8'));
    await page.goto(`/cattle/${state.animal}`);
    await page.getByText(state.tag, { exact: true }).first().waitFor();
  } else {
    await page.getByText('00007201', { exact: true }).first().waitFor();
  }

  // La recarga offline usa la navegación cacheada por el Service Worker de este mismo HTTPS.
  await context.setOffline(true);
  const reopened = await context.newPage();
  await reopened.goto('/install');
  await reopened.getByRole('heading', { name: /Instala GanaBivi directamente/ }).waitFor();
  assert.deepEqual(violations, []);
  console.log('Chromium HTTPS: manifest, Service Worker activo, autenticación y navegación offline comprobados.');
} finally {
  await browser.close();
}
