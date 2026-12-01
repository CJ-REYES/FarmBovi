#!/usr/bin/env node
/**
 * Analizador estricto de vulnerabilidades NuGet para FarmBovi.sln.
 * `dotnet list package --vulnerable` retorna exit code 0 aun cuando reporta CVEs;
 * este script parsea `--format json` y falla con exit code 1 ante cualquier
 * vulnerabilidad de severidad High o Critical (o si el comando dotnet falla).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const args = process.argv.slice(2);

function getArg(flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : null;
}

const inputPath = getArg('--input');
const reportPath = getArg('--report');
const failSeverities = new Set(['high', 'critical']);

let rawJson;
if (inputPath) {
  rawJson = fs.readFileSync(path.resolve(REPO_ROOT, inputPath), 'utf8');
} else {
  rawJson = execFileSync(
    'dotnet',
    ['package', 'list', '--project', 'FarmBovi.sln', '--vulnerable', '--include-transitive', '--format', 'json', '--no-restore'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024
    }
  );
}

const parsed = JSON.parse(rawJson);
if (!Array.isArray(parsed.projects) || parsed.projects.length === 0) {
  throw new Error('El informe NuGet no contiene proyectos auditados.');
}
const problems = Array.isArray(parsed.problems) ? parsed.problems : [];
const vulnerabilities = [];

for (const project of parsed.projects) {
  const projectName = path.basename(project.path || 'unknown');
  for (const framework of project.frameworks || []) {
    const tfm = framework.framework || 'unknown';
    const groups = [
      { kind: 'top-level', list: framework.topLevelPackages || [] },
      { kind: 'transitive', list: framework.transitivePackages || [] }
    ];
    for (const group of groups) {
      for (const pkg of group.list) {
        for (const vuln of pkg.vulnerabilities || []) {
          vulnerabilities.push({
            project: projectName,
            framework: tfm,
            dependencyType: group.kind,
            packageId: pkg.id,
            resolvedVersion: pkg.resolvedVersion,
            severity: vuln.severity || 'Unknown',
            advisoryUrl: vuln.advisoryurl || vuln.advisoryUrl || ''
          });
        }
      }
    }
  }
}

const blocking = vulnerabilities.filter((v) =>
  failSeverities.has(String(v.severity).toLowerCase())
);
const fatalProblems = problems.filter(
  (p) => String(p.level || '').toLowerCase() === 'error' ||
    /\bNU190[05]\b/i.test(`${p.code || ''} ${p.text || ''}`)
);

const report = {
  tool: 'dotnet-list-package-vulnerable',
  timestampUtc: new Date().toISOString(),
  totalVulnerabilities: vulnerabilities.length,
  blockingVulnerabilities: blocking.length,
  problems,
  passed: blocking.length === 0 && fatalProblems.length === 0,
  vulnerabilities
};

if (reportPath) {
  const resolved = path.resolve(REPO_ROOT, reportPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(report, null, 2));
}

if (fatalProblems.length > 0) {
  console.error('❌ dotnet list package reportó errores durante el análisis de dependencias:');
  for (const p of fatalProblems) {
    console.error(`  - [${p.level}] ${p.text}`);
  }
  process.exit(1);
}

if (blocking.length > 0) {
  console.error(`❌ Se detectaron ${blocking.length} vulnerabilidad(es) High/Critical en paquetes NuGet:`);
  for (const v of blocking) {
    console.error(
      `  - [${v.severity}] ${v.packageId}@${v.resolvedVersion} (${v.project}/${v.dependencyType}) ${v.advisoryUrl}`
    );
  }
  process.exit(1);
}

console.log(
  `✅ Análisis de dependencias .NET superado (${vulnerabilities.length} total, 0 High/Critical).`
);
