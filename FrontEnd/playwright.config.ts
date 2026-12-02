import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

const CHROMIUM_PATH = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ||
  (!process.env.CI && existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
const appPort = process.env.E2E_APP_PORT || '4179';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000
  },
  globalSetup: './e2e/support/global-setup.mjs',
  globalTeardown: './e2e/support/global-teardown.mjs',
  reporter: [
    ['list'],
    ['json', { outputFile: 'e2e-results/playwright-report.json' }]
  ],
  outputDir: 'e2e-results/artifacts',
  use: {
    baseURL: `http://127.0.0.1:${appPort}`,
    serviceWorkers: 'allow',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        launchOptions: {
          executablePath: CHROMIUM_PATH,
          args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        }
      }
    },
    ...(process.env.PLAYWRIGHT_WEBKIT === '1' ? [{
      name: 'webkit',
      testMatch: ['08-responsive-and-install.spec.ts', '16-pr58-audit.spec.ts', '17-pr58-photo-and-transfer.spec.ts'],
      grep: /@responsive/,
      use: { browserName: 'webkit' as const }
    }] : [])
  ]
});
