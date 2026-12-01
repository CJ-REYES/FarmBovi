import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(FRONTEND_DIR, '..');
const BACKEND_DLL = process.env.E2E_BACKEND_DLL || path.join(REPO_ROOT, 'BackEnd', 'bin', 'Debug', 'net10.0', 'FarmBovi.Api.dll');
const DIST_SW = path.join(FRONTEND_DIR, 'dist', 'sw.js');
const RUNTIME_FILE = path.join(os.tmpdir(), 'farmbovi-e2e-runtime.json');

const DB_PORT = Number(process.env.E2E_DB_PORT || 3319);
const API_PORT = Number(process.env.E2E_API_PORT || 5189);
const APP_PORT = Number(process.env.E2E_APP_PORT || 4179);

async function waitForHttpOk(url, timeoutMs = 45_000, label = url) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastError = new Error(`HTTP ${res.status} on ${url}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${label}: ${lastError?.message || lastError}`);
}

async function waitForMariaDb(socketPath, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      execFileSync('mariadb', ['--socket', socketPath, '-e', 'SELECT 1;'], {
        stdio: 'ignore'
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error('Timed out waiting for isolated MariaDB E2E server');
}

export default async function globalSetup() {
  // Limpiar cualquier instancia previa huérfana si existiera
  if (fs.existsSync(RUNTIME_FILE)) {
    try {
      const prev = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
      for (const pid of prev.pids || []) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    fs.rmSync(RUNTIME_FILE, { force: true });
  }

  if (!process.env.E2E_BACKEND_DLL) {
    execFileSync('dotnet', ['build', path.join(REPO_ROOT, 'BackEnd', 'FarmBovi.Api.csproj'), '--no-restore', '-warnaserror'], {
      cwd: REPO_ROOT,
      stdio: 'inherit'
    });
  }
  if (!fs.existsSync(BACKEND_DLL)) throw new Error(`No existe el artefacto backend E2E: ${BACKEND_DLL}`);

  if (!fs.existsSync(DIST_SW)) {
    execFileSync('npm', ['run', 'build'], {
      cwd: FRONTEND_DIR,
      stdio: 'inherit'
    });
  }

  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'farmbovi-e2e-'));
  const dbDataDir = path.join(runRoot, 'mariadb-data');
  const dbTmpDir = path.join(runRoot, 'mariadb-tmp');
  const dbSocket = path.join(runRoot, 'mysqld.sock');
  const dbPidFile = path.join(runRoot, 'mysqld.pid');
  const mediaDir = path.join(runRoot, 'media');
  const logsDir = path.join(runRoot, 'logs');
  fs.mkdirSync(dbDataDir, { recursive: true });
  fs.mkdirSync(dbTmpDir, { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  // 1. Inicializar MariaDB efímero aislado (sin tocar datos de producción)
  execFileSync(
    'mariadb-install-db',
    ['--no-defaults', `--datadir=${dbDataDir}`, '--skip-test-db'],
    { stdio: 'ignore' }
  );

  const dbLog = fs.openSync(path.join(logsDir, 'mariadb.log'), 'a');
  const mariadbProc = spawn(
    'mariadbd',
    [
      '--no-defaults',
      `--datadir=${dbDataDir}`,
      `--tmpdir=${dbTmpDir}`,
      `--socket=${dbSocket}`,
      `--pid-file=${dbPidFile}`,
      `--port=${DB_PORT}`,
      '--bind-address=127.0.0.1',
      '--innodb-use-native-aio=0',
      '--lower-case-table-names=0',
      '--innodb-buffer-pool-size=64M',
      '--innodb-flush-log-at-trx-commit=2',
      '--max-connections=100'
    ],
    {
      detached: true,
      stdio: ['ignore', dbLog, dbLog]
    }
  );
  mariadbProc.unref();

  try {
    await waitForMariaDb(dbSocket);
  } catch (err) {
    try { process.kill(mariadbProc.pid, 'SIGTERM'); } catch { /* ignore */ }
    throw err;
  }
  execFileSync(
    'mariadb',
    [
      '--socket',
      dbSocket,
      '-e',
      [
        'CREATE DATABASE farmbovi_e2e CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
        "CREATE USER 'farmbovi_e2e'@'127.0.0.1' IDENTIFIED BY 'e2e_test_pass';",
        "GRANT ALL PRIVILEGES ON farmbovi_e2e.* TO 'farmbovi_e2e'@'127.0.0.1';",
        'FLUSH PRIVILEGES;'
      ].join(' ')
    ],
    { stdio: 'inherit' }
  );

  // 2. Arrancar Backend ASP.NET Core .NET 10 real apuntando al MariaDB aislado (auto-migra EF Core)
  const apiLog = fs.openSync(path.join(logsDir, 'backend.log'), 'a');
  const apiProc = spawn('dotnet', [BACKEND_DLL], {
    cwd: path.join(REPO_ROOT, 'BackEnd'),
    detached: true,
    stdio: ['ignore', apiLog, apiLog],
    env: {
      ...process.env,
      ASPNETCORE_ENVIRONMENT: 'Development',
      ASPNETCORE_URLS: `http://127.0.0.1:${API_PORT}`,
      ConnectionStrings__GanaBivi: `Server=127.0.0.1;Port=${DB_PORT};Database=farmbovi_e2e;User ID=farmbovi_e2e;Password=e2e_test_pass;SslMode=Disabled;`,
      Jwt__SigningKey: 'FarmBovi-E2E-Test-Signing-Key-Min-32-Chars-2026!',
      Jwt__Issuer: 'FarmBovi.E2E',
      Jwt__Audience: 'FarmBovi.E2E.Client',
      Jwt__TokenMinutes: '60',
      LocalStorage__KeyRingPath: path.join(runRoot, 'data-protection'),
      Cors__AllowedOrigins__0: `http://127.0.0.1:${APP_PORT}`,
      Cors__AllowedOrigins__1: `http://localhost:${APP_PORT}`,
      Cors__AllowLocalNetworkOrigins: 'false',
      BoviScale__BaseUrl: '',
      MediaStorage__PrivateRootPath: mediaDir
    }
  });
  apiProc.unref();

  try {
    await waitForHttpOk(`http://127.0.0.1:${API_PORT}/health`, 120_000, 'Backend API /health');
  } catch (err) {
    const tail = fs.readFileSync(path.join(logsDir, 'backend.log'), 'utf8').slice(-2000);
    try { process.kill(apiProc.pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(mariadbProc.pid, 'SIGTERM'); } catch { /* ignore */ }
    throw new Error(`${err.message}\n--- backend.log ---\n${tail}`);
  }

  // 3. Arrancar servidor PWA real sobre FrontEnd/dist + proxy /api -> Backend real
  const appLog = fs.openSync(path.join(logsDir, 'app-server.log'), 'a');
  const appProc = spawn('node', [path.join(__dirname, 'e2e-app-server.mjs')], {
    cwd: FRONTEND_DIR,
    detached: true,
    stdio: ['ignore', appLog, appLog],
    env: {
      ...process.env,
      E2E_APP_PORT: String(APP_PORT),
      E2E_API_HOST: '127.0.0.1',
      E2E_API_PORT: String(API_PORT)
    }
  });
  appProc.unref();

  await waitForHttpOk(`http://127.0.0.1:${APP_PORT}/manifest.webmanifest`, 15_000, 'PWA App Server');

  fs.writeFileSync(
    RUNTIME_FILE,
    JSON.stringify(
      {
        runRoot,
        dbPort: DB_PORT,
        apiPort: API_PORT,
        appPort: APP_PORT,
        pids: [appProc.pid, apiProc.pid, mariadbProc.pid].filter(Boolean)
      },
      null,
      2
    )
  );
}
