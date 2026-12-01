import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const [origin, privateKey, unrelatedKey, outputDirectory] = process.argv.slice(2);
if (!origin || !privateKey || !unrelatedKey || !outputDirectory) {
  throw new Error('Indica el origen local, las dos llaves sintéticas y un directorio privado vacío.');
}
const originUrl = new URL(origin);
assert.equal(originUrl.hostname, '127.0.0.1', 'El ensayo usa un origen de loopback y un perfil de navegador separado.');
const recovery = fileURLToPath(new URL('../../../scripts/recover-historical-custody.mjs', import.meta.url));
const archivePath = join(outputDirectory, 'historial-fixture.gac');
const audit = join(outputDirectory, 'bitacora-fixture.jsonl');
const recovered = join(outputDirectory, 'historial-fixture.json');
const marker = 'UUID-AUDITORIA-6852-A';
const bytes = [3, 14, 17, 0, 229, 255];
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined),
  args: ['--no-sandbox']
});

try {
  const page = await browser.newPage();
  await page.goto(new URL('/custodia-historica', originUrl).href);
  await expect(page.getByRole('heading', { name: 'Custodia del historial local' })).toBeVisible();
  await page.evaluate(({ marker, bytes }) => new Promise((resolve, reject) => {
    const request = indexedDB.open('FarmBoviLocalDB', 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore('cattle', { keyPath: 'id' });
      database.createObjectStore('outbox', { keyPath: 'id' });
      database.createObjectStore('media', { keyPath: 'id' });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction(['cattle', 'outbox', 'media'], 'readwrite');
      transaction.objectStore('cattle').add({ id: marker, version: 3, notes: 'Datos sintéticos' });
      transaction.objectStore('outbox').add({ id: 'pendiente-auditoria', idEntidad: marker, estado: 'pending', payload: marker });
      transaction.objectStore('media').add({ id: 'archivo-auditoria', idEntidad: marker, blobData: new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }) });
      transaction.oncomplete = () => { database.close(); resolve(); };
      transaction.onerror = () => reject(transaction.error);
    };
  }), { marker, bytes });

  const button = page.getByRole('button', { name: 'Sellar copia cifrada' });
  await expect(button).toBeDisabled();
  await page.getByRole('checkbox').check();
  await button.click();
  await expect(page.getByRole('status')).toContainText('Copia cifrada guardada');
  await page.reload();
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Descargar archivo cifrado' }).click();
  await (await downloadEvent).saveAs(archivePath);

  const archive = readFileSync(archivePath);
  assert.ok(!archive.includes(marker));
  assert.ok(!archive.includes('pendiente-auditoria'));
  assert.ok(!archive.includes('image/jpeg'));
  const persisted = await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('FarmBoviLocalDB');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('outbox');
      const row = transaction.objectStore('outbox').get('pendiente-auditoria');
      row.onsuccess = () => { database.close(); resolve(row.result); };
      row.onerror = () => reject(row.error);
    };
  }));
  assert.equal(persisted?.estado, 'pending');
  assert.equal(persisted?.payload, marker);

  const sha256 = createHash('sha256').update(archive).digest('hex');
  const args = [
    '--experimental-strip-types', recovery, '--archive', archivePath, '--sha256', sha256,
    '--authorization', 'fixture-H03', '--audit', audit, '--output', recovered
  ];
  const rejected = spawnSync(process.execPath, [...args, '--private-key', unrelatedKey]);
  assert.equal(rejected.status, 1);
  assert.equal(existsSync(recovered), false);
  assert.equal(existsSync(audit), false);
  execFileSync(process.execPath, [...args, '--private-key', privateKey], { stdio: 'inherit' });
  assert.equal(statSync(recovered).mode & 0o777, 0o600);
  assert.equal(statSync(audit).mode & 0o777, 0o600);
  const snapshot = JSON.parse(readFileSync(recovered, 'utf-8'));
  assert.equal(snapshot.rows.length, 3);
  const cattle = Object.fromEntries(snapshot.rows.find((row) => row.store === 'cattle').value[1]);
  const outbox = Object.fromEntries(snapshot.rows.find((row) => row.store === 'outbox').value[1]);
  const media = Object.fromEntries(snapshot.rows.find((row) => row.store === 'media').value[1]);
  assert.equal(cattle.id, marker);
  assert.equal(cattle.version, 3);
  assert.equal(outbox.payload, marker);
  assert.deepEqual(Array.from(Buffer.from(media.blobData[1], 'base64')), bytes);
  const journal = JSON.parse(readFileSync(audit, 'utf-8'));
  assert.equal(journal.action, 'recovered');
  assert.equal(journal.authorization, 'fixture-H03');
  assert.ok(!JSON.stringify(journal).includes(marker));
  console.log('Chromium: perfil nativo separado, archivo sellado y persistido, origen intacto y recuperación CLI de UUID, versión, cola y adjunto exactos.');
} finally {
  await browser.close();
}
