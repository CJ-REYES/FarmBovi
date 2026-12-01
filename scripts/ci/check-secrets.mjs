#!/usr/bin/env node
/**
 * Escáner determinista de secretos y configuraciones inseguras en archivos rastreados por Git.
 * Regla CI estricta: cualquier hallazgo termina con código de salida 1 (nunca ignora errores).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const REPO_ROOT = process.cwd();
const REPORT_ARG_IDX = process.argv.indexOf('--report');
const REPORT_PATH =
  REPORT_ARG_IDX !== -1 && process.argv[REPORT_ARG_IDX + 1]
    ? path.resolve(REPO_ROOT, process.argv[REPORT_ARG_IDX + 1])
    : null;

const FORBIDDEN_TRACKED_FILE_PATTERNS = [
  /(^|\/)\.env$/i,
  /(^|\/)\.env\.(?!example$)[^/]+$/i,
  /(^|\/)appsettings\.Production\.json$/i,
  /(^|\/)appsettings\.Local\.json$/i,
  /(^|\/)appsettings\.[^/]+\.Local\.json$/i,
  /(^|\/)secrets\.json$/i,
  /(^|\/)credentials\.json$/i,
  /\.(pem|key|pfx|p12)$/i
];

const BINARY_OR_SKIP_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.pdf',
  '.zip',
  '.gz',
  '.dll',
  '.exe',
  '.pdb',
  '.svg'
]);

const SKIP_EXACT_FILES = new Set([
  'FrontEnd/package-lock.json',
  'BackEnd/packages.lock.json',
  'BackEnd.Tests/packages.lock.json'
]);

const SECRET_PATTERNS = [
  {
    id: 'PRIVATE_KEY_BLOCK',
    description: 'Bloque de clave privada criptográfica en el repositorio',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/
  },
  {
    id: 'AWS_ACCESS_KEY_ID',
    description: 'Credencial AWS Access Key ID expuesta',
    regex: /\bAKIA[0-9A-Z]{16}\b/
  },
  {
    id: 'GITHUB_PERSONAL_ACCESS_TOKEN',
    description: 'Token personal de GitHub expuesto',
    regex: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/
  },
  {
    id: 'STRIPE_LIVE_SECRET',
    description: 'Clave secreta de producción Stripe expuesta',
    regex: /\bsk_live_[A-Za-z0-9]{20,}\b/
  },
  {
    id: 'SLACK_TOKEN',
    description: 'Token de Slack expuesto',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/
  },
  {
    id: 'GOOGLE_API_KEY',
    description: 'Clave API de Google Cloud expuesta',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/
  }
];
const DATASET_FIELDS = /"(?:password(?:Hash|Digest)?|contrasena|hashContrasena|accessToken|refreshToken|jwt|cookie|sessionId|privateKey|signingKey|connectionString)"\s*:/i;
const DATASET_SECRETS = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|\bPassword\s*=\s*[^;\s]+/i;

function getTrackedFiles() {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024
  });
  return output.split('\0').filter(Boolean);
}

const findings = [];
const files = getTrackedFiles();
let scannedCount = 0;

for (const relPath of files) {
  for (const forbiddenRe of FORBIDDEN_TRACKED_FILE_PATTERNS) {
    if (forbiddenRe.test(relPath)) {
      findings.push({
        rule: 'FORBIDDEN_TRACKED_SECRET_FILE',
        file: relPath,
        line: 0,
        message: 'Archivo de secretos o entorno privado rastreado en Git.'
      });
    }
  }

  if (SKIP_EXACT_FILES.has(relPath)) continue;
  const dataset = /^demo\/datasets\/v[0-9]+\/[^/]+\.jsonl\.gz$/.test(relPath);
  const ext = path.extname(relPath).toLowerCase();
  if (!dataset && BINARY_OR_SKIP_EXTENSIONS.has(ext)) continue;

  const absPath = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(absPath)) continue;
  const stat = fs.statSync(absPath);
  if (!stat.isFile() || (!dataset && stat.size > 2 * 1024 * 1024)) continue;

  const content = dataset
    ? gunzipSync(fs.readFileSync(absPath), { maxOutputLength: 40 * 1024 * 1024 }).toString('utf8')
    : fs.readFileSync(absPath, 'utf8');
  if (content.includes('\0')) continue;
  scannedCount += 1;

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (dataset && (DATASET_FIELDS.test(line) || DATASET_SECRETS.test(line))) {
      findings.push({
        rule: 'DEMO_DATASET_SECRET',
        file: relPath,
        line: i + 1,
        message: 'El dataset público contiene un campo de autenticación o material reservado.'
      });
    }
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(line)) {
        findings.push({
          rule: pattern.id,
          file: relPath,
          line: i + 1,
          message: pattern.description
        });
      }
    }
  }
}

// Regla específica de producción: BackEnd/appsettings.json no debe contener contraseñas ni API keys pobladas
const prodSettingsRel = 'BackEnd/appsettings.json';
const prodSettingsAbs = path.join(REPO_ROOT, prodSettingsRel);
if (fs.existsSync(prodSettingsAbs)) {
  const prodSettings = JSON.parse(fs.readFileSync(prodSettingsAbs, 'utf8'));
  const connStrings = prodSettings.ConnectionStrings || {};
  for (const [key, val] of Object.entries(connStrings)) {
    if (typeof val === 'string' && /Password\s*=\s*[^;\s]+/i.test(val)) {
      findings.push({
        rule: 'HARDCODED_DB_PASSWORD',
        file: prodSettingsRel,
        line: 0,
        message: `ConnectionStrings:${key} contiene una contraseña hardcodeada en appsettings.json.`
      });
    }
  }
  const boviKey = prodSettings.BoviScale?.ApiKey;
  if (typeof boviKey === 'string' && boviKey.trim().length > 0) {
    findings.push({
      rule: 'HARDCODED_API_KEY',
      file: prodSettingsRel,
      line: 0,
      message: 'BoviScale:ApiKey no debe almacenarse en appsettings.json.'
    });
  }
  const jwtKey = prodSettings.Jwt?.SigningKey;
  if (typeof jwtKey === 'string' && jwtKey.trim().length > 0) {
    findings.push({
      rule: 'HARDCODED_JWT_SIGNING_KEY',
      file: prodSettingsRel,
      line: 0,
      message: 'Jwt:SigningKey no debe almacenarse en appsettings.json.'
    });
  }
}

// Verificar que FarmBovi.Api.csproj excluye appsettings.Development.json de la publicación
const csprojRel = 'BackEnd/FarmBovi.Api.csproj';
const csprojAbs = path.join(REPO_ROOT, csprojRel);
if (fs.existsSync(csprojAbs)) {
  const csproj = fs.readFileSync(csprojAbs, 'utf8');
  if (!/appsettings\.Development\.json[^>]*CopyToPublishDirectory="Never"/i.test(csproj)) {
    findings.push({
      rule: 'DEV_SETTINGS_PUBLISHED',
      file: csprojRel,
      line: 0,
      message: 'appsettings.Development.json debe marcarse con CopyToPublishDirectory="Never".'
    });
  }
}

const report = {
  tool: 'farmbovi-secret-scan',
  timestampUtc: new Date().toISOString(),
  scannedFiles: scannedCount,
  totalTrackedFiles: files.length,
  passed: findings.length === 0,
  findings
};

if (REPORT_PATH) {
  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
}

if (findings.length > 0) {
  console.error(`❌ Escaneo de secretos fallido: ${findings.length} hallazgo(s) detectado(s).`);
  for (const f of findings) {
    console.error(`  - [${f.rule}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.message}`);
  }
  process.exit(1);
}

console.log(`✅ Escaneo de secretos superado (${scannedCount} archivos analizados, 0 hallazgos).`);
