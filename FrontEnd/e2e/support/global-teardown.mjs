import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RUNTIME_FILE = path.join(os.tmpdir(), 'farmbovi-e2e-runtime.json');

export default async function globalTeardown() {
  if (!fs.existsSync(RUNTIME_FILE)) return;

  let runtime = null;
  try {
    runtime = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
  } catch {
    return;
  }

  for (const pid of runtime.pids || []) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already exited
    }
  }

  await new Promise((r) => setTimeout(r, 600));

  for (const pid of runtime.pids || []) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }

  if (runtime.runRoot && fs.existsSync(runtime.runRoot)) {
    fs.rmSync(runtime.runRoot, { recursive: true, force: true });
  }
  fs.rmSync(RUNTIME_FILE, { force: true });
}
