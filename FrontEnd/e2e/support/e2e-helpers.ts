import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type BrowserContext, type Page, type APIRequestContext } from '@playwright/test';

export const E2E_APP_URL = `http://127.0.0.1:${process.env.E2E_APP_PORT || '4179'}`;
export const E2E_API_URL = `http://127.0.0.1:${process.env.E2E_API_PORT || '5189'}`;

export function queryIsolatedE2EDatabase(statement: string): string {
  const runtime: { runRoot: string; appPort: number } = JSON.parse(
    readFileSync(join(tmpdir(), 'farmbovi-e2e-runtime.json'), 'utf8')
  );
  if (String(runtime.appPort) !== (process.env.E2E_APP_PORT || '4179')) {
    throw new Error('La base de prueba no corresponde al entorno de Playwright.');
  }
  return execFileSync('mariadb', ['--no-defaults', '--socket', join(runtime.runRoot, 'mysqld.sock'),
    '-N', 'farmbovi_e2e', '-e', statement], { encoding: 'utf8' }).trim();
}

function syntheticClientAddress(): string {
  const suffix = crypto.randomBytes(2);
  return `198.18.${suffix[0]}.${suffix[1]}`;
}

export interface ProvisionedUser {
  idUsuario: string;
  nombre: string;
  correo: string;
  contrasena: string;
  token: string;
  refreshToken: string;
  idDispositivo: string;
  idRancho: string;
  nombreRancho: string;
  idLote?: string;
  nombreLote?: string;
}

/**
 * Crea un usuario y rancho completamente aislados en la base de datos efímera E2E
 * usando los endpoints HTTP reales de registro, login y ranchos (cero datos de producción).
 */
export async function provisionIsolatedAccount(
  request: APIRequestContext,
  options: {
    prefix: string;
    createLot?: boolean;
  }
): Promise<ProvisionedUser> {
  const unique = `${options.prefix}-${crypto.randomUUID().slice(0, 8)}`;
  const correo = `${unique}@e2e.farmbovi.test`;
  const contrasena = `FarmE2E#${unique.slice(-4)}!`;
  const nombre = `Usuario ${unique}`;
  const idDispositivo = `e2e-provision-${unique}`;
  // The loopback proxy is trusted by the API. Give each synthetic client a separate
  // rate-limit partition, as real devices have, while retaining production limits.
  const headers = { Origin: E2E_APP_URL, 'X-Forwarded-For': syntheticClientAddress() };

  const regRes = await request.post(`${E2E_API_URL}/api/auth/register`, {
    headers,
    data: { nombre, correo, contrasena }
  });
  expect(regRes.status(), `POST /api/auth/register failed: ${await regRes.text()}`).toBe(201);

  const loginRes = await request.post(`${E2E_API_URL}/api/auth/login`, {
    headers,
    data: { correo, contrasena, idDispositivo }
  });
  expect(loginRes.status(), `POST /api/auth/login failed: ${await loginRes.text()}`).toBe(200);
  const loginBody = (await loginRes.json()) as {
    token: string;
    refreshToken: string;
    idUsuario: string;
  };

  const idRancho = crypto.randomUUID();
  const nombreRancho = `Rancho ${unique}`;
  const ranchRes = await request.post(`${E2E_API_URL}/api/ranchos`, {
    headers: { Authorization: `Bearer ${loginBody.token}` },
    data: {
      idRancho,
      nombre: nombreRancho,
      ubicacionGeneral: 'Chihuahua Norte',
      estado: 'Activo'
    }
  });
  expect(ranchRes.status(), `POST /api/ranchos failed: ${await ranchRes.text()}`).toBe(201);

  let idLote: string | undefined;
  let nombreLote: string | undefined;
  if (options.createLot) {
    idLote = crypto.randomUUID();
    nombreLote = `Potrero ${unique}`;
    const lotRes = await request.post(`${E2E_API_URL}/api/lotes`, {
      headers: { Authorization: `Bearer ${loginBody.token}` },
      data: {
        idLote,
        idRancho,
        nombre: nombreLote,
        ubicacion: 'Zona Norte',
        estado: 'Activo'
      }
    });
    expect(lotRes.status(), `POST /api/lotes failed: ${await lotRes.text()}`).toBe(201);
  }

  return {
    idUsuario: loginBody.idUsuario,
    nombre,
    correo,
    contrasena,
    token: loginBody.token,
    refreshToken: loginBody.refreshToken,
    idDispositivo,
    idRancho,
    nombreRancho,
    idLote,
    nombreLote
  };
}

const initializedContexts = new WeakSet<BrowserContext>();

/**
 * En entornos Linux sin interfaz externa (solo loopback 127.0.0.1), Chromium inicializa
 * `navigator.onLine === false` aunque la app y el API locales respondan por HTTP.
 * Este initScript sincroniza `navigator.onLine` con el estado real de `context.setOffline(...)`
 * a través de recargas y pestañas del mismo contexto, sin mockear ninguna lógica de la app.
 */
export async function ensureLoopbackOnlineBridge(context: BrowserContext): Promise<void> {
  if (initializedContexts.has(context)) return;
  initializedContexts.add(context);
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': syntheticClientAddress() });
  await context.addInitScript(() => {
    try {
      Object.defineProperty(Navigator.prototype, 'onLine', {
        configurable: true,
        get: () => {
          try {
            return window.localStorage.getItem('__e2e_force_offline') !== '1';
          } catch {
            return true;
          }
        }
      });
    } catch {
      // ignore
    }
  });
}

/**
 * Inicia sesión real desde la interfaz `/login` y espera a que el Dashboard esté hidratado
 * y la sincronización inicial esté lista.
 */
export async function loginViaUi(page: Page, correo: string, contrasena: string): Promise<void> {
  await ensureLoopbackOnlineBridge(page.context());
  if (page.url().includes('/login')) {
    await page.evaluate(() => window.history.replaceState(null, '', '/login'));
    await page.reload();
  } else {
    await page.goto('/login');
  }
  await page.getByLabel(/Correo electrónico/i).fill(correo);
  await page.getByLabel(/Contraseña/i).first().fill(contrasena);
  await page.getByRole('button', { name: /Iniciar Sesión/i }).click();
  await page.waitForURL('**/dashboard', { timeout: 20_000 });
  await expect(page.getByRole('heading', { name: /Resumen del Rancho/i })).toBeVisible();
}

/**
 * Alterna conectividad real en el contexto de Chromium (`context.setOffline`) y sincroniza
 * `navigator.onLine` + los eventos `online`/`offline` del navegador incluso tras recargas.
 */
export async function setNetworkOnlineState(
  context: BrowserContext,
  pages: Page[],
  isOnline: boolean
): Promise<void> {
  await ensureLoopbackOnlineBridge(context);
  for (const page of pages) {
    if (page.isClosed()) continue;
    await page.evaluate((targetOnline) => {
      try {
        if (targetOnline) {
          window.localStorage.removeItem('__e2e_force_offline');
        } else {
          window.localStorage.setItem('__e2e_force_offline', '1');
        }
      } catch {
        // ignore
      }
    }, isOnline);
  }
  await context.setOffline(!isOnline);
  for (const page of pages) {
    if (page.isClosed()) continue;
    await page.evaluate((targetOnline) => {
      window.dispatchEvent(new Event(targetOnline ? 'online' : 'offline'));
    }, isOnline);
  }
}

/**
 * Lee determinísticamente tablas reales de IndexedDB (`FarmBoviLocalDB_<userId>` si la cuenta
 * tiene aislamiento físico activo, o `FarmBoviLocalDB` por defecto) dentro de Chromium.
 */
export async function readUserIndexedDb(
  page: Page,
  userId: string
): Promise<{
  dbName: string;
  cattle: Array<Record<string, unknown>>;
  ranches: Array<Record<string, unknown>>;
  lots: Array<Record<string, unknown>>;
  media: Array<Record<string, unknown>>;
  weighings: Array<Record<string, unknown>>;
  healthRecords: Array<Record<string, unknown>>;
  alerts: Array<Record<string, unknown>>;
  genealogy: Array<Record<string, unknown>>;
  outbox: Array<Record<string, unknown>>;
  syncConflicts: Array<Record<string, unknown>>;
  syncCheckpoints: Array<Record<string, unknown>>;
}> {
  const safeId = userId.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const candidateNames = [`FarmBoviLocalDB_${safeId}`, 'FarmBoviLocalDB'];

  return await page.evaluate(async (candidates) => {
    const existing = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
    const existingNames = new Set(existing.map((d) => d.name).filter(Boolean));
    const targetDbName = candidates.find((name) => existingNames.has(name)) || 'FarmBoviLocalDB';

    const openDb = () =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(targetDbName);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
      });

    const readStore = (db: IDBDatabase, storeName: string) =>
      new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
        if (!db.objectStoreNames.contains(storeName)) {
          resolve([]);
          return;
        }
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.getAll();
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve((req.result as Array<Record<string, unknown>>) || []);
      });

    const db = await openDb();
    try {
      const [cattle, ranches, lots, media, weighings, healthRecords, alerts, genealogy, outbox, syncConflicts, syncCheckpoints] = await Promise.all([
        readStore(db, 'cattle'),
        readStore(db, 'ranches'),
        readStore(db, 'lots'),
        readStore(db, 'media'),
        readStore(db, 'weighings'),
        readStore(db, 'healthRecords'),
        readStore(db, 'alerts'),
        readStore(db, 'genealogy'),
        readStore(db, 'outbox'),
        readStore(db, 'syncConflicts'),
        readStore(db, 'syncCheckpoints')
      ]);
      const storedMedia = media.map(({ blobData, ...row }) => ({
        ...row, blobBytes: blobData instanceof Blob ? blobData.size : null
      }));
      return { dbName: targetDbName, cattle, ranches, lots, media: storedMedia, weighings, healthRecords, alerts, genealogy, outbox, syncConflicts, syncCheckpoints };
    } finally {
      db.close();
    }
  }, candidateNames);
}

/**
 * Consulta la lista real de animales directamente en la API ASP.NET Core / MariaDB.
 */
export async function fetchServerAnimals(
  request: APIRequestContext,
  token: string,
  includeDeleted = false
): Promise<Array<Record<string, unknown>>> {
  const res = await request.get(
    `${E2E_API_URL}/api/animales?incluirEliminados=${includeDeleted ? 'true' : 'false'}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  expect(res.status()).toBe(200);
  return (await res.json()) as Array<Record<string, unknown>>;
}

/**
 * Espera de forma determinista a que el indicador de sincronización del Topbar o Dashboard
 * termine y reporte 0 operaciones pendientes sin usar sleeps arbitrarios.
 */
export async function waitForZeroPendingOutbox(
  page: Page,
  userId: string,
  timeoutMs = 20_000
): Promise<void> {
  await expect
    .poll(
      async () => {
        const snap = await readUserIndexedDb(page, userId);
        return snap.outbox.filter(
          (op) =>
            op.estado === 'pending' ||
            op.estado === 'processing' ||
            op.estado === 'retryable' ||
            op.estado === 'unknown_result'
        ).length;
      },
      { timeout: timeoutMs, message: 'Expected all pending outbox operations to drain' }
    )
    .toBe(0);
}

/**
 * Dispara sincronización manual desde el botón "Sincronizar" visible en el Topbar.
 */
export async function triggerManualSyncUi(page: Page): Promise<void> {
  const syncBtn = page.getByRole('button', { name: 'Sincronizar datos' });
  await expect(syncBtn).toBeVisible();
  if (await syncBtn.isEnabled()) {
    await syncBtn.click();
  }
}
