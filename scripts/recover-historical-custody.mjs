#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { open, readFile, unlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { openHistoricalArchive } from '../FrontEnd/src/lib/security/historical-custody-format.ts';

const { values } = parseArgs({
  options: {
    archive: { type: 'string' },
    'private-key': { type: 'string' },
    sha256: { type: 'string' },
    authorization: { type: 'string' },
    audit: { type: 'string' },
    output: { type: 'string' }
  }
});

async function recover() {
  const { archive, sha256, authorization, audit, output } = values;
  if (!archive || !values['private-key'] || !audit || !/^[a-f0-9]{64}$/i.test(sha256 ?? '') ||
      !/^[A-Za-z0-9._-]{3,80}$/.test(authorization ?? '')) {
    throw new Error('Indica archivo, llave privada, SHA-256 autorizado, referencia de autorización y bitácora.');
  }
  const privateFile = await open(values['private-key'], constants.O_RDONLY | constants.O_NOFOLLOW);
  let pem;
  try {
    const metadata = await privateFile.stat();
    if (!metadata.isFile() || (metadata.mode & 0o077) !== 0) {
      throw new Error('La llave privada debe ser un archivo con acceso restringido al custodio.');
    }
    pem = await readFile(privateFile);
  } finally {
    await privateFile.close();
  }
  let keyObject;
  try {
    keyObject = createPrivateKey({ key: pem, passphrase: process.env.GANABIVI_CUSTODY_KEY_PASSPHRASE });
  } finally {
    pem.fill(0);
  }
  const publicKey = createPublicKey(keyObject).export({ type: 'spki', format: 'der' });
  const fingerprint = createHash('sha256').update(publicKey).digest('hex');
  const pkcs8 = keyObject.export({ type: 'pkcs8', format: 'der' });
  let privateKey;
  try {
    privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']);
  } finally {
    pkcs8.fill(0);
  }

  const digest = createHash('sha256');
  const stream = createReadStream(archive);
  stream.on('data', (block) => digest.update(block));
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let restored;
  try {
    restored = await openHistoricalArchive(lines, privateKey, fingerprint);
  } catch {
    throw new Error('El archivo no se pudo verificar con la llave y la integridad requeridas.');
  } finally {
    lines.close();
    stream.destroy();
  }
  if (digest.digest('hex') !== sha256.toLowerCase()) throw new Error('El archivo no coincide con el SHA-256 autorizado.');

  const log = await open(audit, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  let outputCreated = false;
  try {
    const metadata = await log.stat();
    if (!metadata.isFile() || (metadata.mode & 0o077) !== 0) {
      throw new Error('La bitácora debe ser un archivo de acceso restringido.');
    }
    if (output) {
      const recovered = await open(output, 'wx', 0o600);
      outputCreated = true;
      try {
        await writeFile(recovered, JSON.stringify({
          format: 'ganabivi-restored-historical-custody-v1',
          manifest: restored.manifest,
          rows: restored.rows
        }) + '\n');
      } finally {
        await recovered.close();
      }
    }
    await log.appendFile(JSON.stringify({
      action: output ? 'recovered' : 'verified',
      authorization, archiveId: restored.header.id, fingerprint, sha256: sha256.toLowerCase(),
      records: restored.rows.length, occurredAt: new Date().toISOString()
    }) + '\n');
  } catch (error) {
    if (outputCreated) await unlink(output);
    throw error;
  } finally {
    await log.close();
  }
  console.log(output ? 'Copia verificada y recuperada en archivo de acceso restringido.' : 'Copia verificada.');
}

try {
  await recover();
} catch (error) {
  const expected = error?.constructor === Error && !error.code &&
    /^(Indica archivo|La llave privada debe|El archivo|La bitácora)/.test(error.message);
  console.error(expected ? error.message : 'No se pudo recuperar la copia. Revisa la llave, rutas y permisos.');
  process.exitCode = 1;
}
