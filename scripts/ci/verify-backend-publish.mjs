#!/usr/bin/env node
/**
 * Verifica el artefacto publicado del Backend ASP.NET Core (.NET 10):
 * - Existe FarmBovi.Api.dll
 * - NO incluye appsettings.Development.json (claves de desarrollo excluidas)
 * - appsettings.json no contiene contraseñas ni secretos hardcodeados
 */
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const args = process.argv.slice(2);
const dirIdx = args.indexOf('--dir');
const publishDir = path.resolve(
  REPO_ROOT,
  dirIdx !== -1 && args[dirIdx + 1] ? args[dirIdx + 1] : 'artifacts/backend-publish'
);
const reportIdx = args.indexOf('--report');
const reportPath =
  reportIdx !== -1 && args[reportIdx + 1]
    ? path.resolve(REPO_ROOT, args[reportIdx + 1])
    : null;

const errors = [];

const apiDll = path.join(publishDir, 'FarmBovi.Api.dll');
if (!fs.existsSync(apiDll)) {
  errors.push('No se encontró FarmBovi.Api.dll en el directorio publicado.');
}

const devSettings = path.join(publishDir, 'appsettings.Development.json');
if (fs.existsSync(devSettings)) {
  errors.push('appsettings.Development.json NO debe incluirse en el artefacto publicado de producción.');
}

const prodSettingsPath = path.join(publishDir, 'appsettings.json');
if (!fs.existsSync(prodSettingsPath)) {
  errors.push('No se encontró appsettings.json en el directorio publicado.');
} else {
  const prodSettings = JSON.parse(fs.readFileSync(prodSettingsPath, 'utf8'));
  const connStrings = prodSettings.ConnectionStrings || {};
  for (const [key, value] of Object.entries(connStrings)) {
    if (typeof value === 'string' && /Password\s*=\s*[^;\s]+/i.test(value)) {
      errors.push(`appsettings.json publicado contiene contraseña en ConnectionStrings:${key}.`);
    }
  }
}

const report = {
  tool: 'farmbovi-backend-publish-verify',
  timestampUtc: new Date().toISOString(),
  publishDir: path.relative(REPO_ROOT, publishDir),
  passed: errors.length === 0,
  dllBytes: fs.existsSync(apiDll) ? fs.statSync(apiDll).size : 0,
  devSettingsExcluded: !fs.existsSync(devSettings),
  errors
};

if (reportPath) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
}

if (errors.length > 0) {
  console.error('❌ Verificación de artefacto publicado del Backend fallida:');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(
  `✅ Artefacto Backend publicado verificado (FarmBovi.Api.dll=${Math.round(report.dllBytes / 1024)} KB, sin appsettings.Development.json).`
);
