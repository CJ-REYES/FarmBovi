import { defineConfig } from '@playwright/test';

const port = Number(process.env.GANABIVI_DEMO_QA_PORT || 5196);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Puerto de demostración inválido.');

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/mass-demo.demo.ts',
  workers: 1,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    serviceWorkers: 'allow',
    actionTimeout: 12_000,
    trace: 'off',
    screenshot: 'off',
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    }
  }
});
