#!/usr/bin/env node
/**
 * Verifica que el artefacto compilado de la PWA (FrontEnd/dist) esté completo y sea instalable.
 * Falla con exit code 1 si falta cualquier recurso obligatorio del App Shell, SW o manifiesto.
 */
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const args = process.argv.slice(2);
const distArgIdx = args.indexOf('--dist');
const distDir = path.resolve(
  REPO_ROOT,
  distArgIdx !== -1 && args[distArgIdx + 1] ? args[distArgIdx + 1] : 'FrontEnd/dist'
);
const reportArgIdx = args.indexOf('--report');
const reportPath =
  reportArgIdx !== -1 && args[reportArgIdx + 1]
    ? path.resolve(REPO_ROOT, args[reportArgIdx + 1])
    : null;

const errors = [];
const requiredFiles = ['index.html', 'sw.js', 'manifest.webmanifest'];
const fileSizes = {};

for (const rel of requiredFiles) {
  const full = path.join(distDir, rel);
  if (!fs.existsSync(full)) {
    errors.push(`Archivo obligatorio faltante en build PWA: ${rel}`);
    continue;
  }
  const stat = fs.statSync(full);
  if (stat.size === 0) {
    errors.push(`Archivo obligatorio vacío en build PWA: ${rel}`);
  }
  fileSizes[rel] = stat.size;
}

const assetsDir = path.join(distDir, 'assets');
let assetCount = 0;
let jsBundleBytes = 0;
let cssBundleBytes = 0;
if (!fs.existsSync(assetsDir)) {
  errors.push('Directorio FrontEnd/dist/assets faltante.');
} else {
  const assets = fs.readdirSync(assetsDir);
  assetCount = assets.length;
  if (assetCount === 0) {
    errors.push('Directorio FrontEnd/dist/assets no contiene bundles generados.');
  }
  for (const name of assets) {
    const size = fs.statSync(path.join(assetsDir, name)).size;
    if (name.endsWith('.js')) jsBundleBytes += size;
    if (name.endsWith('.css')) cssBundleBytes += size;
  }
}

const manifestPath = path.join(distDir, 'manifest.webmanifest');
let manifestSummary = null;
if (fs.existsSync(manifestPath)) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!manifest.name || !manifest.short_name) {
      errors.push('manifest.webmanifest debe declarar name y short_name.');
    }
    if (manifest.display !== 'standalone') {
      errors.push(`manifest.webmanifest display debe ser "standalone" (actual: ${manifest.display}).`);
    }
    if (!manifest.start_url) {
      errors.push('manifest.webmanifest debe declarar start_url.');
    }
    const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
    if (icons.length < 2) {
      errors.push('manifest.webmanifest debe declarar al menos iconos 192x192 y 512x512.');
    }
    for (const icon of icons) {
      const iconRel = String(icon.src || '').replace(/^\//, '');
      if (!iconRel || !fs.existsSync(path.join(distDir, iconRel))) {
        errors.push(`Icono declarado en manifest.webmanifest no encontrado en dist/: ${icon.src}`);
      }
    }
    manifestSummary = {
      name: manifest.name,
      shortName: manifest.short_name,
      display: manifest.display,
      startUrl: manifest.start_url,
      iconCount: icons.length
    };
  } catch (err) {
    errors.push(`manifest.webmanifest no es JSON válido: ${err.message}`);
  }
}

// Verificar que no se hayan empaquetado archivos sensibles en dist/
for (const forbidden of ['.env', '.env.local', '.env.production']) {
  if (fs.existsSync(path.join(distDir, forbidden))) {
    errors.push(`Archivo sensible encontrado en dist/: ${forbidden}`);
  }
}

const report = {
  tool: 'farmbovi-pwa-build-verify',
  timestampUtc: new Date().toISOString(),
  distDir: path.relative(REPO_ROOT, distDir),
  passed: errors.length === 0,
  fileSizes,
  assetCount,
  jsBundleKb: Math.round((jsBundleBytes / 1024) * 10) / 10,
  cssBundleKb: Math.round((cssBundleBytes / 1024) * 10) / 10,
  manifest: manifestSummary,
  errors
};

if (reportPath) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
}

if (errors.length > 0) {
  console.error('❌ Verificación de build PWA fallida:');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(
  `✅ Build PWA verificado (${assetCount} assets, JS=${report.jsBundleKb} KB, CSS=${report.cssBundleKb} KB, ${manifestSummary?.iconCount ?? 0} iconos).`
);
