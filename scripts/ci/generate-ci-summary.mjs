#!/usr/bin/env node
/**
 * Genera reportes Markdown estructurados para GitHub Actions Job Summary ($GITHUB_STEP_SUMMARY)
 * a partir de los reportes reales producidos por cada quality gate (TRX, JUnit, Coverage, Audit).
 */
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const args = process.argv.slice(2);

function getArg(flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : null;
}

const title = getArg('--title') || 'FarmBovi CI Report';
const trxFile = getArg('--trx');
const junitFile = getArg('--junit');
const coverageJsonFile = getArg('--coverage-json');
const coberturaFile = getArg('--cobertura');
const pwaReportFile = getArg('--pwa-report');
const backendPublishFile = getArg('--backend-publish-report');
const secretReportFile = getArg('--secret-report');
const dotnetAuditFile = getArg('--dotnet-audit-report');
const npmAuditFile = getArg('--npm-audit-report');

const lines = [`## ${title}`, ''];

function readIfExists(relPath) {
  if (!relPath) return null;
  const full = path.resolve(REPO_ROOT, relPath);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
}

function parseAttr(xml, attr) {
  const m = xml.match(new RegExp(`\\b${attr}="([^"]+)"`));
  return m ? m[1] : null;
}

const trxXml = readIfExists(trxFile);
if (trxXml) {
  const countersMatch = trxXml.match(/<Counters\s+([^>]+)\/>/);
  if (countersMatch) {
    const attrs = countersMatch[1];
    const total = parseAttr(attrs, 'total') ?? '0';
    const executed = parseAttr(attrs, 'executed') ?? '0';
    const passed = parseAttr(attrs, 'passed') ?? '0';
    const failed = parseAttr(attrs, 'failed') ?? '0';
    const skipped = Number(total) - Number(executed);
    lines.push('### Resultados xUnit (.NET 10)');
    lines.push('| Total | Ejecutadas | Superadas | Fallidas | Omitidas |');
    lines.push('|---:|---:|---:|---:|---:|');
    lines.push(`| ${total} | ${executed} | ${passed} | ${failed} | ${Math.max(0, skipped)} |`);
    lines.push('');
  }
}

const coberturaXml = readIfExists(coberturaFile);
if (coberturaXml) {
  const covTag = coberturaXml.match(/<coverage\s+([^>]+)>/);
  if (covTag) {
    const lineRate = Number(parseAttr(covTag[1], 'line-rate') ?? '0') * 100;
    const branchRate = Number(parseAttr(covTag[1], 'branch-rate') ?? '0') * 100;
    lines.push('### Cobertura Backend (.NET Cobertura)');
    lines.push('| Líneas | Ramas |');
    lines.push('|---:|---:|');
    lines.push(`| ${lineRate.toFixed(1)}% | ${branchRate.toFixed(1)}% |`);
    lines.push('');
  }
}

const junitXml = readIfExists(junitFile);
if (junitXml) {
  const rootMatch = junitXml.match(/<testsuites\s+([^>]+)>/);
  if (rootMatch) {
    const attrs = rootMatch[1];
    const tests = parseAttr(attrs, 'tests') ?? '0';
    const failures = parseAttr(attrs, 'failures') ?? '0';
    const errors = parseAttr(attrs, 'errors') ?? '0';
    const skipped = parseAttr(attrs, 'skipped') ?? '0';
    const time = parseAttr(attrs, 'time') ?? '0';
    lines.push('### Resultados Vitest (Frontend)');
    lines.push('| Pruebas | Fallos | Errores | Omitidas | Duración (s) |');
    lines.push('|---:|---:|---:|---:|---:|');
    lines.push(`| ${tests} | ${failures} | ${errors} | ${skipped} | ${time} |`);
    lines.push('');
  }
}

const covJsonRaw = readIfExists(coverageJsonFile);
if (covJsonRaw) {
  const cov = JSON.parse(covJsonRaw).total || {};
  lines.push('### Cobertura Frontend (Vitest V8)');
  lines.push('| Líneas | Sentencias | Funciones | Ramas |');
  lines.push('|---:|---:|---:|---:|');
  lines.push(
    `| ${cov.lines?.pct ?? 0}% | ${cov.statements?.pct ?? 0}% | ${cov.functions?.pct ?? 0}% | ${cov.branches?.pct ?? 0}% |`
  );
  lines.push('');
}

const pwaRaw = readIfExists(pwaReportFile);
if (pwaRaw) {
  const pwa = JSON.parse(pwaRaw);
  lines.push('### Artefacto PWA (Vite + Workbox)');
  lines.push('| Estado | Assets | JS Total | CSS Total | Display | Iconos |');
  lines.push('|---|---:|---:|---:|---|---:|');
  lines.push(
    `| ${pwa.passed ? 'OK' : 'FAIL'} | ${pwa.assetCount} | ${pwa.jsBundleKb} KB | ${pwa.cssBundleKb} KB | ${pwa.manifest?.display ?? '-'} | ${pwa.manifest?.iconCount ?? 0} |`
  );
  lines.push('');
}

const pubRaw = readIfExists(backendPublishFile);
if (pubRaw) {
  const pub = JSON.parse(pubRaw);
  lines.push('### Artefacto Backend Publicado');
  lines.push('| Estado | FarmBovi.Api.dll | appsettings.Development.json excluido |');
  lines.push('|---|---:|---|');
  lines.push(
    `| ${pub.passed ? 'OK' : 'FAIL'} | ${Math.round((pub.dllBytes || 0) / 1024)} KB | ${pub.devSettingsExcluded ? 'Sí' : 'NO'} |`
  );
  lines.push('');
}

const secretRaw = readIfExists(secretReportFile);
if (secretRaw) {
  const sec = JSON.parse(secretRaw);
  lines.push('### Escaneo de Secretos');
  lines.push('| Estado | Archivos Escaneados | Hallazgos |');
  lines.push('|---|---:|---:|');
  lines.push(`| ${sec.passed ? 'OK' : 'FAIL'} | ${sec.scannedFiles} | ${sec.findings?.length ?? 0} |`);
  lines.push('');
}

const dotnetAuditRaw = readIfExists(dotnetAuditFile);
if (dotnetAuditRaw) {
  const audit = JSON.parse(dotnetAuditRaw);
  lines.push('### Auditoría de Dependencias NuGet (.NET)');
  lines.push('| Estado | Total Vulnerabilidades | Bloqueantes (High/Critical) |');
  lines.push('|---|---:|---:|');
  lines.push(`| ${audit.passed ? 'OK' : 'FAIL'} | ${audit.totalVulnerabilities} | ${audit.blockingVulnerabilities} |`);
  lines.push('');
}

const npmAuditRaw = readIfExists(npmAuditFile);
if (npmAuditRaw) {
  try {
    const npmAudit = JSON.parse(npmAuditRaw);
    const v = npmAudit.metadata?.vulnerabilities || {};
    lines.push('### Auditoría de Dependencias npm (Frontend)');
    lines.push('| Critical | High | Moderate | Low | Info |');
    lines.push('|---:|---:|---:|---:|---:|');
    lines.push(`| ${v.critical ?? 0} | ${v.high ?? 0} | ${v.moderate ?? 0} | ${v.low ?? 0} | ${v.info ?? 0} |`);
    lines.push('');
  } catch {
    // Si el archivo no es JSON estándar, ignorar en tabla resumen
  }
}

const markdown = `${lines.join('\n')}\n`;
const summaryPath = process.env.GITHUB_STEP_SUMMARY;
if (summaryPath) {
  fs.appendFileSync(summaryPath, markdown, 'utf8');
} else {
  process.stdout.write(markdown);
}
