import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import {
  loginViaUi, readUserIndexedDb, setNetworkOnlineState, triggerManualSyncUi, waitForZeroPendingOutbox
} from './support/e2e-helpers';

type Credentials = { correo: string; contrasena: string };
type Ranch = { idRancho: string; nombre: string; rol: string };
type Cattle = { idAnimal: string; idRancho: string; idLote: string; arete: string; versionRegistro: number };

const getCredentials = (readOnly = false): Credentials[] => {
  const workspace = readOnly
    ? process.env.GANABIVI_DEMO_READ_DIR ?? process.env.GANABIVI_DEMO_QA_DIR
    : process.env.GANABIVI_DEMO_QA_DIR;
  if (!workspace) throw new Error('Configura el directorio privado de la demostración.');
  const { database } = JSON.parse(readFileSync(join(workspace, 'secrets.json'), 'utf8'));
  if (database !== 'ganabivi_demo_qa' && !(readOnly && database === 'ganabivi_demo')) {
    throw new Error('Usa el directorio privado del esquema de demostración correspondiente.');
  }
  return JSON.parse(readFileSync(join(workspace, 'credentials.json'), 'utf8'));
};

async function authenticate(request: APIRequestContext, credential: Credentials, index: number) {
  const login = await request.post('/api/auth/login', {
    data: credential, headers: {
      Origin: `http://127.0.0.1:${process.env.GANABIVI_DEMO_QA_PORT || 5196}`,
      'X-Forwarded-For': `198.18.60.${index + 1}`
    }
  });
  expect(login.status()).toBe(200);
  const { token, idUsuario, ranchos } = await login.json() as { token: string; idUsuario: string; ranchos: Ranch[] };
  return { idUsuario, ranchos, headers: { Authorization: `Bearer ${token}` } };
}

async function cattleFor(request: APIRequestContext, headers: Record<string, string>) {
  const response = await request.get('/api/animales', { headers });
  expect(response.status()).toBe(200);
  return await response.json() as Cattle[];
}

async function chooseAnimal(page: Page, tag: string) {
  const dialog = page.getByRole('dialog');
  const picker = dialog.getByRole('combobox', { name: /^Animal/i });
  await picker.click();
  await dialog.getByRole('searchbox', { name: /Buscar animal por arete/i }).fill(tag);
  await dialog.getByRole('option', { name: new RegExp(tag) }).click();
  return dialog;
}

test('15 cuentas y 6.750 bovinos se restringen al rancho autorizado', async ({ request }) => {
  const seen = new Set<string>();
  const ids = new Set<string>();
  const times: number[] = [];
  let firstRanch = '';
  for (const [index, credential] of getCredentials(true).entries()) {
    const start = performance.now();
    const account = await authenticate(request, credential, index);
    times.push(performance.now() - start);
    expect(account.ranchos).toHaveLength(2);
    const animals = await cattleFor(request, account.headers);
    expect(animals).toHaveLength(450);
    for (const ranch of account.ranchos) {
      expect(ranch.rol).toBe('Admin');
      expect(seen.has(ranch.idRancho)).toBe(false);
      seen.add(ranch.idRancho);
      const subset = animals.filter((animal) => animal.idRancho === ranch.idRancho);
      expect(subset).toHaveLength(225);
      const lots = new Map<string, number>();
      for (const animal of subset) {
        expect(animal.arete).toMatch(/^0\d{9}$/);
        lots.set(animal.idLote, (lots.get(animal.idLote) ?? 0) + 1);
        ids.add(animal.idAnimal);
      }
      expect([...lots.values()].sort((a, b) => a - b)).toEqual([50, 75, 100]);
    }
    if (index === 0) firstRanch = account.ranchos[0].idRancho;
    if (index === 1) {
      const denied = await request.get(`/api/animales?idRancho=${firstRanch}`, { headers: account.headers });
      expect([403, 404]).toContain(denied.status());
    }
  }
  expect(seen.size).toBe(30);
  expect(ids.size).toBe(6750);
  times.sort((a, b) => a - b);
  console.log('Login REST (15 muestras, ms):', JSON.stringify({ min: times[0], median: times[7], max: times[14] }));
});

test('la PWA hidrata 450 expedientes, exporta y sincroniza trabajo offline', async ({ page, context, request, browser }) => {
  const index = Number(process.env.GANABIVI_DEMO_QA_USER_INDEX || 0);
  const credential = getCredentials()[index];
  if (!credential) throw new Error('Índice de la cuenta de demostración inválido.');
  const account = await authenticate(request, credential, 22);
  const cattle = await cattleFor(request, account.headers);
  const metrics: Record<string, number> = {};
  async function measure(name: string, action: () => Promise<unknown>) {
    const start = performance.now();
    await action();
    metrics[name] = Math.round(performance.now() - start);
  }

  const hydrationStarted = performance.now();
  await measure('dashboardLoginMs', () => loginViaUi(page, credential.correo, credential.contrasena));
  const ranchChooser = page.getByLabel('Seleccionar rancho activo');
  await expect(ranchChooser.locator('option')).toHaveCount(2);
  const firstId = await ranchChooser.inputValue();
  const secondId = account.ranchos.find((ranch) => ranch.idRancho !== firstId)!.idRancho;
  const dashboardReady = () => expect(page.getByText('225', { exact: true }).first()).toBeVisible();
  await dashboardReady();
  const local = (active: Page) => readUserIndexedDb(active, account.idUsuario);
  await expect.poll(async () => (await local(page)).cattle.length, { timeout: 60_000 }).toBe(450);
  metrics.initialAuthorizedHydrationMs = Math.round(performance.now() - hydrationStarted);

  await page.goto('/profile');
  await page.getByLabel('PIN local (6-12 dígitos)').fill('482913');
  await page.getByLabel('Confirmar PIN').fill('482913');
  await page.getByRole('button', { name: 'Activar desbloqueo offline' }).click();
  await expect(page.getByRole('button', { name: 'Bloquear ahora' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await page.goto('/dashboard');
  await measure('switchRanchMs', async () => {
    await ranchChooser.selectOption(secondId);
    await dashboardReady();
  });
  await triggerManualSyncUi(page);
  await expect.poll(async () => (await local(page)).weighings.length, { timeout: 75_000 }).toBeGreaterThanOrEqual(1350);
  const baseline = await local(page);
  expect(baseline.syncCheckpoints.length).toBeGreaterThan(0);
  expect(baseline.cattle.every((row) => row._ganabiviEncrypted)).toBe(true);
  expect(new Set(baseline.cattle.map((row) => row.id ?? row.idAnimal)).size).toBe(450);

  const target = cattle.filter((animal) => animal.idRancho === secondId).sort((a, b) => a.arete.localeCompare(b.arete))[0];
  const directory = await request.get(`/api/lotes?idRancho=${secondId}`, { headers: account.headers });
  expect(directory.status()).toBe(200);
  const lots = await directory.json() as Array<{ idLote: string }>;
  const destination = lots.find((lot) => lot.idLote !== target.idLote)!.idLote;
  const detail = `/cattle/${target.idAnimal}`;
  await measure('cattleListMs', async () => {
    await page.goto('/cattle');
    await expect(page.getByLabel('Buscar animales')).toBeVisible();
  });
  await measure('searchAndFilterMs', async () => {
    await page.getByLabel('Buscar animales').fill(target.arete);
    await page.getByLabel('Filtrar por lote').selectOption(target.idLote);
    await expect(page.getByLabel(`Ver expediente de ${target.arete}`)).toBeVisible();
  });
  await measure('animalWithPhotoMs', async () => {
    await page.getByLabel(`Ver expediente de ${target.arete}`).click();
    await expect(page).toHaveURL(new RegExp(`${detail}$`));
    const photo = page.getByRole('img', { name: `Foto de perfil de ${target.arete}` });
    await expect.poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(320);
  });

  for (const [path, text, search] of [
    ['/lots', 'Potrero del Arroyo', ''],
    ['/feeding', 'Ensilado de maíz', 'Buscar alimentación'],
    ['/weighing', 'Báscula de campo simulada', 'Buscar pesajes'],
    ['/sanidad', 'Vacunación', 'Buscar en sanidad'],
    ['/alerts', 'Seguimiento de expediente de demostración', ''],
    ['/reproduction', 'Monta natural', 'Buscar eventos reproductivos'],
    ['/traceability', 'Registro inicial del animal', 'Buscar movimientos']
  ]) {
    await page.goto(path);
    if (search) await page.getByLabel(search).fill(text);
    await expect(page.getByText(text, { exact: false }).first()).toBeVisible();
  }

  const documented = cattle.filter((animal) => animal.idRancho === secondId)
    .sort((a, b) => a.arete.localeCompare(b.arete))[12];
  await page.goto(`/genealogy?animal=${documented.idAnimal}`);
  await expect(page.getByText('Fuente: Bitácora ficticia de sementales').first()).toBeVisible();
  await expect(page.getByText('Fuente: Libro ficticio de nacimientos').first()).toBeVisible();

  await measure('reportsMs', async () => {
    await page.goto('/reports');
    await page.getByLabel('Animal', { exact: true }).selectOption(target.idAnimal);
    await expect(page.getByRole('heading', { name: 'Alimentación', exact: true })).toBeVisible();
    await expect(page.getByText('Ensilado de maíz', { exact: true }).first()).toBeVisible();
  });
  for (const [name, button, extension] of [
    ['csvMs', 'Exportar CSV', '.csv'], ['pdfMs', 'PDF General del Hato', '.pdf']
  ]) {
    await measure(name, async () => {
      const download = page.waitForEvent('download');
      await page.getByRole('button', { name: button }).click();
      const result = await download;
      expect(result.suggestedFilename()).toMatch(new RegExp(`\\${extension}$`));
      const bytes = readFileSync((await result.path())!);
      expect(bytes.length).toBeGreaterThan(100);
      if (extension === '.pdf') expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    });
  }

  await page.goto(detail);
  const addPhoto = page.getByRole('link', { name: /^(Cambiar|Añadir) foto$/ });
  await expect(addPhoto).toBeVisible();
  console.log('PWA lectura y exportación:', JSON.stringify(metrics));
  await setNetworkOnlineState(context, [page], false);
  const syntheticHealth = 'Revisión offline masiva QA';
  const offlinePhoto = 'perfil-offline-qa.png';
  await measure('offlineWritesMs', async () => {
    await addPhoto.click();
    await page.locator('#boviscale-file-input').setInputFiles({
      name: offlinePhoto, mimeType: 'image/png',
      buffer: readFileSync(join(import.meta.dirname, '../../tools/GanaBivi.Demo/fixture-demo.png'))
    });
    await page.getByLabel(/Vista de la fotografía/).fill('Perfil sintético de QA');
    await page.getByRole('button', { name: 'Guardar Fotografía' }).click();
    await expect(page.getByRole('button', { name: `Eliminar fotografía ${offlinePhoto}` })).toBeVisible();

    await page.getByRole('link', { name: 'Pesajes', exact: true }).click();
    await page.getByRole('button', { name: 'Registrar Pesaje Oficial' }).first().click();
    const weighing = await chooseAnimal(page, target.arete);
    await weighing.getByLabel(/Peso Real de Báscula/i).fill('375.5');
    await weighing.getByLabel(/Fuente \/ Báscula/i).fill('Báscula de QA');
    await weighing.getByLabel(/^Responsable/i).fill('Operador de QA');
    await weighing.getByRole('button', { name: 'Guardar Pesaje' }).click();
    await expect(weighing).toBeHidden();

    await page.getByRole('link', { name: 'Salud y Tratamientos' }).click();
    await page.getByRole('button', { name: 'Registrar Evento Sanitario' }).first().click();
    const health = await chooseAnimal(page, target.arete);
    await health.getByLabel(/Tipo de Evento/i).fill(syntheticHealth);
    await health.getByLabel(/^Responsable/i).fill('Operador de QA');
    await health.getByRole('button', { name: 'Registrar Evento' }).click();
    await expect(health).toBeHidden();

    await page.getByRole('link', { name: 'Trazabilidad', exact: true }).click();
    await page.getByRole('button', { name: 'Registrar Movimiento' }).first().click();
    const movement = await chooseAnimal(page, target.arete);
    await movement.getByLabel('Lote de destino').selectOption(destination);
    await movement.getByLabel(/Motivo/).fill('Cambio de lote offline QA');
    await movement.getByRole('button', { name: 'Registrar Movimiento' }).click();
    await expect(movement).toBeHidden();
  });
  const queued = (await local(page)).outbox.filter((row) => row.estado === 'pending');
  expect(queued.map((row) => row.entidad).sort()).toEqual(['healthRecords', 'media', 'movements', 'weighings']);
  expect(queued.every((row) => row._ganabiviEncrypted && !row.payload)).toBe(true);
  expect(new Set(queued.map((row) => row.idOperacion)).size).toBe(4);
  expect((await local(page)).media.some((row) => row._ganabiviEncrypted && row.blobBytes === null)).toBe(true);

  await page.close();
  const reopened = await context.newPage();
  await reopened.goto(detail);
  await expect(reopened).toHaveURL(/\/unlock$/);
  await reopened.getByLabel(/PIN local/i).fill('482913');
  await reopened.getByRole('button', { name: 'Desbloquear datos locales' }).click();
  await expect(reopened).toHaveURL(new RegExp(`${detail}$`));
  await expect(reopened.getByText(syntheticHealth).first()).toBeVisible();
  expect((await local(reopened)).outbox.map((row) => row.idOperacion).sort())
    .toEqual(queued.map((row) => row.idOperacion).sort());
  await measure('syncMs', async () => {
    await setNetworkOnlineState(context, [reopened], true);
    await triggerManualSyncUi(reopened);
    await waitForZeroPendingOutbox(reopened, account.idUsuario, 60_000);
    const confirmed = (await local(reopened)).outbox;
    expect(confirmed.filter((row) => row.estado === 'confirmed')).toHaveLength(4);
  });
  const persisted = (await cattleFor(request, account.headers)).find((row) => row.idAnimal === target.idAnimal);
  expect(persisted?.idLote).toBe(destination);
  expect(persisted?.versionRegistro).toBe(target.versionRegistro + 1);
  const pictureList = await request.get(`/api/media/archivos?idAnimal=${target.idAnimal}`, { headers: account.headers });
  expect(pictureList.status()).toBe(200);
  const picture = (await pictureList.json() as Array<{ idArchivo: string; nombreArchivo: string }>)
    .filter((file) => file.nombreArchivo === offlinePhoto);
  expect(picture).toHaveLength(1);
  const content = await request.get(`/api/media/archivos/${picture[0].idArchivo}/contenido`, { headers: account.headers });
  expect(content.status()).toBe(200);
  expect(await content.body()).toEqual(readFileSync(join(import.meta.dirname, '../../tools/GanaBivi.Demo/fixture-demo.png')));

  const verificationClient = await browser.newContext({ baseURL: new URL(reopened.url()).origin });
  try {
    const second = await verificationClient.newPage();
    await loginViaUi(second, credential.correo, credential.contrasena);
    await second.getByLabel('Seleccionar rancho activo').selectOption(secondId);
    await triggerManualSyncUi(second);
    const operations = queued.filter((row) => row.entidad !== 'media')
      .map((row) => ({ entity: String(row.entidad), id: String(row.idEntidad) }));
    await expect.poll(async () => {
      const dbName = (await local(second)).dbName;
      return second.evaluate(({ name, entries }) => new Promise<number>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const database = open.result;
          const transaction = database.transaction(entries.map((entry) => entry.entity), 'readonly');
          const records = entries.map((entry) => transaction.objectStore(entry.entity).get(entry.id));
          transaction.oncomplete = () => {
            resolve(records.filter((row) => row.result?._ganabiviEncrypted).length);
            database.close();
          };
          transaction.onerror = () => { reject(transaction.error); database.close(); };
        };
      }), { name: dbName, entries: operations });
    }, { timeout: 75_000 }).toBe(3);
    await second.goto(detail);
    await expect(second.getByText(syntheticHealth).first()).toBeVisible();
    await expect(second.getByText(/375\.5 kg/).first()).toBeVisible();
  } finally {
    await verificationClient.close();
  }
  metrics.storageBytes = (await reopened.evaluate(() => navigator.storage.estimate())).usage ?? 0;
  const session = await context.newCDPSession(reopened);
  metrics.jsHeapBytes = (await session.send('Runtime.getHeapUsage')).usedSize;
  console.log('PWA 450 bovinos:', JSON.stringify(metrics));
});
