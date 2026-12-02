import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, request } from '@playwright/test';
import setup from './global-setup.mjs';
import teardown from './global-teardown.mjs';

const appUrl = `http://127.0.0.1:${process.env.E2E_APP_PORT || 4179}`;
const apiUrl = `http://127.0.0.1:${process.env.E2E_API_PORT || 5189}`;
const fixtureVolumes = process.argv.slice(2).map(Number);
const volumes = fixtureVolumes.length ? fixtureVolumes : [100, 1000, 5000];
const sampleDate = '2026-01-10T12:00:00.000Z';
const runtimeFile = join(tmpdir(), 'farmbovi-e2e-runtime.json');
const milliseconds = (value) => Number(value.toFixed(2));
const timing = async (action) => {
  const start = performance.now();
  await action();
  return milliseconds(performance.now() - start);
};

async function requestJson(client, url, options, status) {
  const response = await client.fetch(url, options);
  assert.equal(response.status(), status, `${options.method || 'GET'} ${url}`);
  return response.json();
}

async function createAccount(client, count) {
  const correo = `perf-${count}-${randomUUID().slice(0, 12)}@example.test`;
  const contrasena = 'FarmPerfFixture-42!';
  const credentials = { correo, contrasena };
  await requestJson(client, '/api/auth/register', { method: 'POST', data: {
    ...credentials, nombre: `Operador sintético ${count}`
  } }, 201);
  const { token, idUsuario } = await requestJson(client, '/api/auth/login', {
    method: 'POST', data: { ...credentials, idDispositivo: randomUUID() }
  }, 200);
  const headers = { Authorization: `Bearer ${token}` };
  const ranch = await requestJson(client, '/api/ranchos', { method: 'POST', headers, data: {
    nombre: `Hato sintético de ${count}`, ubicacionGeneral: 'Entorno desechable', estado: 'Activo'
  } }, 201);
  return { ...credentials, idUsuario, idRancho: ranch.idRancho, headers };
}

function insertRows(socket, table, columns, entries) {
  const rows = entries.map((values) => '(' + values.map((value) => typeof value === 'number'
    ? String(value) : `CONVERT(X'${Buffer.from(value, 'utf8').toString('hex')}' USING utf8mb4)`
  ).join(',') + ')');
  for (let offset = 0; offset < rows.length; offset += 250) {
    execFileSync('mariadb', ['--no-defaults', '--socket', socket, 'farmbovi_e2e'], {
      input: `INSERT INTO ${table} (${columns.join(',')}) VALUES ${rows.slice(offset, offset + 250).join(',')};`
    });
  }
}

function seedHerd(socket, account, count) {
  const { idRancho, idUsuario } = account;
  const storedDate = '2026-01-10 12:00:00';
  const animals = Array.from({ length: count }, (_, index) => ({
    idAnimal: randomUUID(), idRancho, arete: `PERF-${count}-${String(index + 1).padStart(5, '0')}`,
    raza: index % 2 === 0 ? 'Angus' : 'Brahman', sexo: index % 2 === 0 ? 'Hembra' : 'Macho',
    fechaIngreso: sampleDate, procedencia: 'PROPIO', estado: 'Activo', versionRegistro: 1,
    creadoEn: sampleDate, actualizadoEn: sampleDate
  }));
  const weighings = animals.filter((_, index) => index % 5 === 0 || index === count - 1).map((animal, index) => ({
    idPesaje: randomUUID(), idAnimal: animal.idAnimal, idRancho, pesoRealKg: 300 + (index % 200),
    fecha: sampleDate, fuenteBascula: 'Báscula sintética', responsable: 'Operador sintético', origenPesaje: 'manual',
    versionRegistro: 1, creadoEn: sampleDate, actualizadoEn: sampleDate
  }));
  insertRows(socket, 'Animal', [
    'IdAnimal', 'IdRancho', 'Arete', 'Raza', 'Sexo', 'FechaIngreso', 'Procedencia', 'Estado', 'IdAutor',
    'CreadoEn', 'ActualizadoEn', 'VersionRegistro'
  ], animals.map((row) => [row.idAnimal, idRancho, row.arete, row.raza, row.sexo, storedDate,
    row.procedencia, row.estado, idUsuario, storedDate, storedDate, 1]));
  insertRows(socket, 'Pesaje', [
    'IdPesaje', 'IdAnimal', 'PesoRealKg', 'Fecha', 'FuenteBascula', 'Responsable', 'OrigenPesaje',
    'IdAutor', 'CreadoEn', 'ActualizadoEn', 'VersionRegistro'
  ], weighings.map((row) => [row.idPesaje, row.idAnimal, row.pesoRealKg, storedDate,
    row.fuenteBascula, row.responsable, row.origenPesaje, idUsuario, storedDate, storedDate, 1]));
  insertRows(socket, 'CambioServidor', [
    'IdCambio', 'IdRancho', 'Entidad', 'IdRegistro', 'Operacion', 'Version', 'OcurrioEn', 'IdUsuario', 'Origen', 'Datos', 'Despues'
  ], [...animals.map((row) => ['Animal', row.idAnimal, row]), ...weighings.map((row) => ['Pesaje', row.idPesaje, row])]
    .map(([entity, id, row]) => {
      const snapshot = JSON.stringify(row);
      return [randomUUID(), idRancho, entity, id, 'Crear', 1, storedDate, idUsuario, 'API', snapshot, snapshot];
    })
  );
  return { target: animals.at(-1), weighingCount: weighings.length };
}

function observeStorage() {
  const counters = Object.create(null);
  window.__ganabiviPerf = counters;
  Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true,
    get: () => localStorage.getItem('__ganabiviPerfOffline') !== '1' });
  function log(operation, started) {
    const counter = counters[operation] ??= { calls: 0, elapsedMs: 0 };
    counter.calls++;
    counter.elapsedMs += performance.now() - started;
  }
  for (const operation of ['encrypt', 'decrypt']) {
    const original = SubtleCrypto.prototype[operation];
    SubtleCrypto.prototype[operation] = function (...args) {
      const started = performance.now();
      return original.apply(this, args).finally(() => log(operation, started));
    };
  }
  const originalFetch = window.fetch;
  window.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin === window.location.origin && url.pathname.startsWith('/api/') && window.__ganabiviApi503) {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      return new Response(null, { status: 503 });
    }
    return originalFetch(input, options);
  };

  const originalTransaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (stores, mode, ...options) {
    const started = performance.now();
    const transaction = originalTransaction.call(this, stores, mode, ...options);
    if (mode === 'readwrite' && transaction.objectStoreNames.contains('cattle') &&
        transaction.objectStoreNames.contains('outbox')) {
      transaction.addEventListener('complete', () => log('idb.cattleAndOutbox', started), { once: true });
    }
    return transaction;
  };

  for (const prototype of [IDBObjectStore.prototype, IDBIndex.prototype]) {
    for (const operation of ['get', 'getAll', 'getAllKeys', 'count']) {
      const original = prototype[operation];
      prototype[operation] = function (...args) {
        const started = performance.now();
        const pending = original.apply(this, args);
        pending.addEventListener('success', () => log(`idb.${operation}`, started), { once: true });
        return pending;
      };
    }
  }
}

async function toggleNetwork(page, online) {
  await page.evaluate((connected) => {
    if (connected) localStorage.removeItem('__ganabiviPerfOffline');
    else localStorage.setItem('__ganabiviPerfOffline', '1');
  }, online);
  await page.context().setOffline(!online);
  await page.evaluate((connected) => window.dispatchEvent(new Event(connected ? 'online' : 'offline')), online);
}

async function createFixturePhoto(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 1000;
      canvas.height = 750;
      const context = canvas.getContext('2d');
      const pixels = context.createImageData(canvas.width, canvas.height);
      let seed = 42;
      for (let offset = 0; offset < pixels.data.length; offset += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        pixels.data[offset] = seed >>> 24;
        pixels.data[offset + 1] = (seed >>> 16) & 255;
        pixels.data[offset + 2] = (seed >>> 8) & 255;
        pixels.data[offset + 3] = 255;
      }
      context.putImageData(pixels, 0, 0);
      return canvas.toDataURL('image/jpeg', 0.82).split(',')[1];
    });
    return Buffer.from(encoded, 'base64');
  } finally {
    await page.close();
  }
}

async function inspectLocal(page, accountId, animalId) {
  return page.evaluate(({ dbName, animalId }) => new Promise((resolve, reject) => {
    const opening = indexedDB.open(dbName);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const database = opening.result;
      const transaction = database.transaction(['cattle', 'weighings', 'outbox', 'media'], 'readonly');
      const cattle = transaction.objectStore('cattle');
      const count = cattle.count();
      const weighingCount = transaction.objectStore('weighings').count();
      const animal = cattle.get(animalId);
      const outbox = transaction.objectStore('outbox').index('idEntidad').getAll(animalId);
      const photos = transaction.objectStore('media').index('cattleId').getAll(animalId);
      transaction.oncomplete = () => {
        database.close();
        resolve({
          cattle: count.result, weighings: weighingCount.result, encryptedAnimal: Boolean(animal.result?._ganabiviEncrypted),
          localStatus: animal.result?.syncStatus ?? null,
          operationStates: outbox.result.map((row) => row.estado),
          encryptedOperation: outbox.result.some((row) => row._ganabiviEncrypted && !row.payload),
          encryptedPhoto: photos.result.some((row) => row._ganabiviEncrypted?.attachment && !row.blobData)
        });
      };
      transaction.onerror = () => {
        database.close();
        reject(transaction.error);
      };
    };
  }), { dbName: `FarmBoviLocalDB_${accountId}`, animalId });
}

async function measureVolume(browser, socket, count, clientNumber, fixturePhoto) {
  const clientAddress = `198.18.92.${clientNumber + 1}`;
  const client = await request.newContext({ baseURL: apiUrl, extraHTTPHeaders: {
    Origin: appUrl, 'X-Forwarded-For': clientAddress
  } });
  const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 1280, height: 900 },
    extraHTTPHeaders: { 'X-Forwarded-For': `198.18.93.${clientNumber + 1}` } });
  try {
    const account = await createAccount(client, count);
    const { target, weighingCount } = seedHerd(socket, account, count);
    const photo = await requestJson(client, '/api/media/archivos', { method: 'POST', headers: account.headers, multipart: {
      idAnimal: target.idAnimal, idRancho: account.idRancho, tipo: 'FotoPerfil',
      archivo: { name: 'perfil.jpg', mimeType: 'image/jpeg', buffer: fixturePhoto }
    } }, 201);
    await context.addInitScript(observeStorage);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await page.goto(`${appUrl}/login`);
    await page.getByLabel(/Correo electrónico/i).fill(account.correo);
    await page.getByLabel(/Contraseña/i).first().fill(account.contrasena);
    const measured = {};
    const loginStarted = performance.now();
    measured.dashboardMs = await timing(async () => {
      await page.getByRole('button', { name: /Iniciar Sesión/i }).click();
      await page.waitForURL('**/dashboard', { timeout: 120_000 });
      await expect(page.getByText(String(count), { exact: true }).first()).toBeVisible({ timeout: 120_000 });
    });
    measured.listMs = await timing(async () => {
      await page.getByRole('link', { name: 'Bovinos', exact: true }).click();
      await expect(page.getByRole('link', { name: /Ver expediente de PERF-/ }).first()).toBeVisible({ timeout: 60_000 });
    });
    await expect.poll(() => inspectLocal(page, account.idUsuario, target.idAnimal), { timeout: 120_000 })
      .toMatchObject({ cattle: count, weighings: weighingCount, encryptedAnimal: true });
    measured.cacheReadyAfterLoginMs = milliseconds(performance.now() - loginStarted);

    const search = page.getByPlaceholder('Buscar por arete, raza, procedencia o potrero…');
    measured.searchMs = await timing(async () => {
      await search.fill(target.arete);
      await expect(page.getByText(target.arete, { exact: true }).first()).toBeVisible();
    });
    measured.recordMs = await timing(async () => {
      await page.getByLabel(`Ver expediente de ${target.arete}`).first().click();
      await expect(page.getByRole('heading', { name: 'Historial del expediente' })).toBeVisible();
    });
    measured.downloadPhotoBytes = photo.tamanoBytes;
    measured.photoPreviewMs = await timing(async () => {
      await expect(page.getByRole('img', { name: `Foto de perfil de ${target.arete}` }).first()).toBeVisible();
    });
    measured.reportsMs = await timing(async () => {
      await page.getByRole('link', { name: 'Reportes', exact: true }).click();
      await expect(page.getByTestId('kpi-total-animales')).toHaveText(String(count), { timeout: 120_000 });
      await expect(page.getByTestId('kpi-total-pesajes')).toHaveText(String(weighingCount), { timeout: 120_000 });
    });
    const openCachedRecord = async () => {
      await page.getByRole('link', { name: 'Bovinos', exact: true }).click();
      await search.fill(target.arete);
      measured[`${phase}IdentificationMs`] = await timing(async () => {
        await page.getByLabel(`Ver expediente de ${target.arete}`).first().click();
        await expect(page.getByRole('heading', { name: 'Ficha de Identificación' })).toBeVisible();
      });
      measured[`${phase}HistoryAfterIdentificationMs`] = await timing(async () => {
        await expect(page.getByRole('heading', { name: 'Historial del expediente' })).toBeVisible();
        await expect(page.getByText('Báscula', { exact: true }).last()).toBeVisible();
      });
    };

    const register = async (tag) => {
      await page.getByRole('link', { name: 'Bovinos', exact: true }).click();
      await page.getByRole('button', { name: /Registrar Animal/i }).first().click();
      await page.waitForURL('**/cattle/new');
      await page.locator('#cattle-arete').fill(tag);
      await page.locator('#cattle-sexo').selectOption('Hembra');
      await page.locator('#cattle-raza-select').selectOption('Angus');
      await page.evaluate(() => {
        for (const key of Object.keys(window.__ganabiviPerf)) delete window.__ganabiviPerf[key];
      });
      measured[`${phase}SaveConfirmedMs`] = await timing(async () => {
        await page.getByRole('button', { name: 'Registrar Animal', exact: true }).click();
        await expect(page.getByText(new RegExp(`Animal ${tag} guardado localmente`)).first()).toBeVisible();
      });
      measured[`${phase}CattleAndOutboxTransaction`] = (await page.evaluate(() => window.__ganabiviPerf))['idb.cattleAndOutbox'];
      const id = new URL(page.url()).pathname.split('/').at(-1);
      const queued = await inspectLocal(page, account.idUsuario, id);
      assert.ok(queued.encryptedOperation && queued.operationStates.includes('pending'), 'Operación offline cifrada y pendiente');
      return id;
    };

    let phase = 'api503';
    await page.evaluate(() => { window.__ganabiviApi503 = true; });
    await openCachedRecord();
    await register(`PERF-${count}-API503`);
    await page.evaluate(() => { window.__ganabiviApi503 = false; });

    phase = 'airplane';
    await toggleNetwork(page, false);
    await openCachedRecord();
    const offlineTag = `PERF-${count}-OFFLINE`;
    const offlineId = await register(offlineTag);
    await page.getByLabel('Seleccionar foto de perfil').setInputFiles({
      name: 'offline.jpg', mimeType: 'image/jpeg', buffer: fixturePhoto
    });
    measured.offlinePhotoMs = await timing(async () => {
      await page.getByRole('button', { name: 'Confirmar foto de perfil' }).click();
      await expect.poll(() => inspectLocal(page, account.idUsuario, offlineId)).toMatchObject({ encryptedPhoto: true });
    });
    measured.reconnectSyncMs = await timing(async () => {
      await toggleNetwork(page, true);
      await expect.poll(() => inspectLocal(page, account.idUsuario, offlineId), { timeout: 120_000 })
        .toMatchObject({ localStatus: 'synced' });
      await expect.poll(async () => {
        const response = await client.get(`/api/media/archivos?idAnimal=${offlineId}`, { headers: account.headers });
        return response.ok() && (await response.json()).some((row) => row.nombreArchivo === 'offline.jpg');
      }, { timeout: 120_000 }).toBe(true);
    });
    const persisted = await requestJson(client, `/api/animales/${offlineId}`, { headers: account.headers }, 200);
    assert.equal(persisted.arete, offlineTag);
    const { metrics } = await cdp.send('Performance.getMetrics');
    const currentStorage = await page.evaluate(() => window.__ganabiviPerf);
    return {
      cattle: count, weighings: weighingCount, ...measured,
      jsHeapUsedMiB: milliseconds(metrics.find((metric) => metric.name === 'JSHeapUsedSize').value / (1024 ** 2)),
      storage: Object.fromEntries(Object.entries(currentStorage).map(([kind, values]) =>
        [kind, { calls: values.calls, elapsedMs: milliseconds(values.elapsedMs) }]))
    };
  } finally {
    await context.close();
    await client.dispose();
  }
}

assert.ok(volumes.every((count) => Number.isInteger(count) && count > 1 && count <= 5000));
assert.ok(process.env.E2E_BACKEND_DLL && existsSync(process.env.E2E_BACKEND_DLL),
  'E2E_BACKEND_DLL debe señalar un artefacto del candidato.');
assert.ok(existsSync(new URL('../../dist/sw.js', import.meta.url)), 'Compila FrontEnd/dist antes del ensayo.');
assert.ok(process.env.TMPDIR && !existsSync(runtimeFile), 'Usa un TMPDIR corto y dedicado, sin otra ejecución E2E.');

const results = [];
let browser;
try {
  await setup();
  const { runRoot } = JSON.parse(readFileSync(runtimeFile, 'utf8'));
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined),
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const fixturePhoto = await createFixturePhoto(browser);
  for (const [index, count] of volumes.entries()) {
    console.error(`Midiendo el hato sintético de ${count} bovinos…`);
    const result = await measureVolume(browser, join(runRoot, 'mysqld.sock'), count, index, fixturePhoto);
    results.push(result);
  }
} finally {
  if (browser) {
    console.log(JSON.stringify({ browser: browser.version(), viewport: [1280, 900], volumes: results }, null, 2));
  }
  await browser?.close();
  await teardown();
}
