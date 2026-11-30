#!/usr/bin/env node
/**
 * Pruebas automatizadas de los quality gates y scripts CI de FarmBovi.
 * Verifica sintaxis, ausencia de comandos que ignoren errores, alineación exacta entre
 * ci.yml y los rulesets de protección de ramas, y detección real de fallos en los scripts CI.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = process.cwd();
const CI_WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/ci.yml');
const MAIN_RULESET_PATH = path.join(REPO_ROOT, '.github/branch-protection/main.ruleset.json');
const DEV_RULESET_PATH = path.join(REPO_ROOT, '.github/branch-protection/develop.ruleset.json');

test('ci.yml se dispara en develop/main y PRs y nunca usa continue-on-error ni || true', () => {
  assert.ok(fs.existsSync(CI_WORKFLOW_PATH), 'Debe existir .github/workflows/ci.yml');
  assert.ok(
    !fs.existsSync(path.join(REPO_ROOT, '.github/workflows/build.yml')),
    'No debe coexistir el workflow legado build.yml'
  );

  const yaml = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8');
  assert.match(yaml, /push:\s*\n\s*branches:\s*\n\s*-\s*develop\s*\n\s*-\s*main/);
  assert.match(yaml, /pull_request:\s*\n\s*branches:\s*\n\s*-\s*develop\s*\n\s*-\s*main/);
  assert.doesNotMatch(yaml, /continue-on-error\s*:\s*true/i, 'No se permite continue-on-error: true');
  assert.doesNotMatch(yaml, /\|\|\s*true\b/, 'No se permite || true en el pipeline CI');
  assert.doesNotMatch(yaml, /\|\|\s*exit\s+0\b/, 'No se permite || exit 0 en el pipeline CI');
  assert.match(yaml, /FARMBOVI_REQUIRE_REAL_DB:\s*"true"/, 'Debe exigir BD real en pruebas de integración');
  assert.match(yaml, /-warnaserror/, 'Debe compilar backend tratando warnings como errores');
  assert.match(yaml, /dotnet ef migrations has-pending-model-changes/, 'Debe validar migraciones pendientes');
  assert.equal((yaml.match(/dotnet artifacts\/migration-app\/FarmBovi\.Api\.dll --migrate-database/g) ?? []).length,
    2, 'Debe aplicar y reaplicar el comando de despliegue');
  assert.match(yaml, /for connection in "\$MIGRATION_MARIADB" "\$MIGRATION_MYSQL"/,
    'Debe aplicar el mismo comando en ambos motores');
  assert.doesNotMatch(yaml, /dotnet ef migrations script --idempotent/, 'CI no debe publicar el SQL incompatible');
  assert.match(yaml, /npm audit --audit-level=high/, 'Debe ejecutar auditoría de dependencias npm');
});

test('los rulesets de main y develop coinciden exactamente con los job names de ci.yml', () => {
  const yaml = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8');
  const jobNames = new Set(
    [...yaml.matchAll(/^ {4}name:\s*(.+)$/gm)].map((m) => m[1].trim().replace(/^["']|["']$/g, ''))
  );

  for (const rulesetPath of [MAIN_RULESET_PATH, DEV_RULESET_PATH]) {
    const ruleset = JSON.parse(fs.readFileSync(rulesetPath, 'utf8'));
    assert.equal(ruleset.enforcement, 'active');
    assert.deepEqual(ruleset.bypass_actors, [], 'No debe permitir bypass de verificaciones');

    const statusRule = ruleset.rules.find((r) => r.type === 'required_status_checks');
    assert.ok(statusRule, `${path.basename(rulesetPath)} debe declarar required_status_checks`);
    assert.equal(statusRule.parameters.strict_required_status_checks_policy, true);

    const contexts = statusRule.parameters.required_status_checks.map((c) => c.context);
    assert.ok(contexts.includes('CI Quality Gate'), 'Debe exigir CI Quality Gate');
    assert.ok(contexts.length >= 7, 'Debe exigir todos los jobs obligatorios');

    for (const ctx of contexts) {
      assert.ok(
        jobNames.has(ctx),
        `Status check '${ctx}' en ${path.basename(rulesetPath)} no coincide con ningún job name en ci.yml`
      );
    }
  }
});

test('check-dotnet-vulnerabilities.mjs pasa sin CVEs y falla ante severidad High/Critical', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farmbovi-ci-test-'));
  try {
    const cleanJson = path.join(tmpDir, 'clean.json');
    fs.writeFileSync(
      cleanJson,
      JSON.stringify({
        projects: [{ path: 'BackEnd/FarmBovi.Api.csproj', frameworks: [{ framework: 'net10.0', topLevelPackages: [] }] }]
      })
    );
    execFileSync(
      'node',
      ['scripts/ci/check-dotnet-vulnerabilities.mjs', '--input', cleanJson],
      { cwd: REPO_ROOT, stdio: 'pipe' }
    );

    const vulnJson = path.join(tmpDir, 'vuln.json');
    fs.writeFileSync(
      vulnJson,
      JSON.stringify({
        projects: [
          {
            path: 'BackEnd/FarmBovi.Api.csproj',
            frameworks: [
              {
                framework: 'net10.0',
                topLevelPackages: [
                  {
                    id: 'Example.Vulnerable',
                    resolvedVersion: '1.0.0',
                    vulnerabilities: [{ severity: 'High', advisoryurl: 'https://example.test/cve' }]
                  }
                ]
              }
            ]
          }
        ]
      })
    );
    assert.throws(() => {
      execFileSync(
        'node',
        ['scripts/ci/check-dotnet-vulnerabilities.mjs', '--input', vulnJson],
        { cwd: REPO_ROOT, stdio: 'pipe' }
      );
    }, 'Debe fallar con exit code != 0 ante vulnerabilidad High');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('verify-backend-publish.mjs falla si appsettings.Development.json fue publicado', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farmbovi-pub-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'FarmBovi.Api.dll'), 'mock-dll');
    fs.writeFileSync(path.join(tmpDir, 'appsettings.json'), JSON.stringify({ ConnectionStrings: { FarmBovi: '' } }));
    execFileSync('node', ['scripts/ci/verify-backend-publish.mjs', '--dir', tmpDir], {
      cwd: REPO_ROOT,
      stdio: 'pipe'
    });

    fs.writeFileSync(path.join(tmpDir, 'appsettings.Development.json'), '{}');
    assert.throws(() => {
      execFileSync('node', ['scripts/ci/verify-backend-publish.mjs', '--dir', tmpDir], {
        cwd: REPO_ROOT,
        stdio: 'pipe'
      });
    }, 'Debe fallar si appsettings.Development.json está presente en publish');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('verify-pwa-build.mjs falla si falta sw.js o manifest.webmanifest', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farmbovi-pwa-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html></html>');
    assert.throws(() => {
      execFileSync('node', ['scripts/ci/verify-pwa-build.mjs', '--dist', tmpDir], {
        cwd: REPO_ROOT,
        stdio: 'pipe'
      });
    }, 'Debe fallar cuando faltan sw.js y manifest.webmanifest');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
