# Pipeline CI y Quality Gates de Producción (FarmBovi / GanaBivi)

## 1. Objetivo y Política de Integración

El pipeline de integración continua de **CJ-REYES/FarmBovi** (`.github/workflows/ci.yml`) impide integrar código incompleto, no compilable, con pruebas rotas, migraciones inconsistentes, contratos divergentes, secretos expuestos o dependencias vulnerables en las ramas protegidas `develop` y `main`.

### Reglas inviolables del pipeline
- **Cero comandos que ignoren errores**: está prohibido el uso de `|| true`, `|| exit 0` o `continue-on-error: true` en cualquiera de los quality gates.
- Un error de compilación, una advertencia de C# o ESLint, una prueba fallida, la falta de BD real, un cambio de modelo EF Core sin migración, una auditoría obligatoria fallida o un secreto detectado bloquean la puerta de calidad.
- **Principio de mínimo privilegio**: el workflow declara `permissions: contents: read` a nivel global y nunca expone secretos ni credenciales de producción en logs ni artefactos.

---

## 2. Disparadores y Concurrencia

| Evento | Ramas objetivo | Comportamiento |
|---|---|---|
| `push` | `develop`, `main` | Ejecuta el pipeline completo sin cancelación en vuelo. |
| `pull_request` | `develop`, `main` | Ejecuta el pipeline completo (incluyendo `dependency-review-action`) cancelando ejecuciones obsoletas del mismo PR. |
| `workflow_dispatch` | Manual | Permite re-ejecutar manualmente todos los quality gates bajo demanda. |

---

## 3. Arquitectura de Jobs y Quality Gates Obligatorios

```mermaid
flowchart LR
    Trigger["Push / PR (develop, main)"] --> FE["Frontend Quality, Tests & PWA Build"]
    Trigger --> MySQL["Backend Build, Tests & Coverage (MySQL 8.0)"]
    Trigger --> MariaDB["Backend Build, Tests & Coverage (MariaDB 11)"]
    Trigger --> Mig["EF Core Migrations & DB Integrity"]
    Trigger --> Contracts["API & Sync Contract Validation"]
    Trigger --> Sec["Dependency & Secret Security Audit"]
    Trigger --> Playwright["Playwright PWA & Offline Integration"]

    FE --> Gate["CI Quality Gate"]
    MySQL --> Gate
    MariaDB --> Gate
    Mig --> Gate
    Contracts --> Gate
    Sec --> Gate
    Playwright --> Gate
```

### 3.1 `Frontend Quality, Tests & PWA Build` (`frontend-quality-and-build`)
- **Instalación determinista**: `npm ci` usando `FrontEnd/package-lock.json` en Node.js 24.
- **TypeScript strict type checking**: `npm run typecheck` (`tsc -b`).
- **ESLint estricto**: `npm run lint` (`eslint . --max-warnings=0`).
- **Pruebas unitarias e integración + cobertura V8**: `npm run test:ci` (Vitest con reporte `junit.xml`, `coverage-summary.json` y `lcov.info`).
- **Compilación de producción PWA**: `npm run build` (`tsc -b && vite build` con `vite-plugin-pwa` `injectManifest`).
- **Verificación del artefacto PWA**: `node scripts/ci/verify-pwa-build.mjs` valida `index.html`, `sw.js`, `manifest.webmanifest` (`display: standalone`, `start_url`, iconos existentes en `dist/`), bundles JS/CSS en `dist/assets/` y ausencia de archivos `.env`.
- **Artefactos y reportes**: sube `frontend-pwa-dist` (`FrontEnd/dist`) y `frontend-test-and-coverage-reports` + resumen en `$GITHUB_STEP_SUMMARY`.

### 3.2 `Backend Build, Tests & Coverage (MySQL 8.0)` (`backend-mysql-tests`)
- **Servicio real**: contenedor `mysql:8.0` con healthcheck activo.
- **Restauración bloqueada**: `dotnet restore FarmBovi.sln --locked-mode`.
- **Compilación Release estricta**: `dotnet build FarmBovi.sln --configuration Release --no-restore -warnaserror`.
- **Pruebas xUnit + integración MySQL real**: ejecuta `dotnet test` con `FARMBOVI_REQUIRE_REAL_DB=true`, generando resultados `.trx` y cobertura `XPlat Code Coverage` (Cobertura XML).
- **Publicación y verificación de artefacto**: `dotnet publish BackEnd/FarmBovi.Api.csproj --configuration Release --no-build --output artifacts/backend-publish` + `node scripts/ci/verify-backend-publish.mjs` (valida `FarmBovi.Api.dll`, ausencia de `appsettings.Development.json` y ausencia de contraseñas hardcodeadas en `appsettings.json`).
- **Artefactos y reportes**: sube `backend-api-publish` y `backend-mysql-reports` + resumen en `$GITHUB_STEP_SUMMARY`.

### 3.3 `Backend Build, Tests & Coverage (MariaDB 11)` (`backend-mariadb-tests`)
- **Servicio real**: contenedor `mariadb:11` con `healthcheck.sh --connect --innodb_initialized`.
- Ejecuta compilación Release con `-warnaserror` y la suite completa xUnit + integración real contra MariaDB (`FARMBOVI_REQUIRE_REAL_DB=true`), publicando `.trx`, Cobertura XML y `$GITHUB_STEP_SUMMARY`.

### 3.4 `EF Core Migrations & DB Integrity` (`migrations-and-db-integrity`)
- Restaura herramientas locales (`dotnet tool restore` desde `.config/dotnet-tools.json`, `dotnet-ef 10.0.14`).
- **Detección de cambios de modelo sin migración**: `dotnet ef migrations has-pending-model-changes --project BackEnd/FarmBovi.Api.csproj --configuration Release --no-build`. Falla inmediatamente si `FarmDbContext` difiere del `FarmDbContextModelSnapshot`.
- **Aplicación y segunda ejecución** en servicios reales de MariaDB 11 y MySQL 8.0 con el [migrador del artefacto publicado](04-api-y-datos.md#migraciones-de-despliegue).
- **Integridad y recuperación** en ambos motores con pruebas de instalación, actualización incremental, historial, definiciones de índice y triggers, reservas y conservación de datos ante colisiones o interrupciones.
- **Artefacto** `ef-migrations-reports` con un reporte `.trx` por motor.

### 3.5 `API & Sync Contract Validation` (`contract-validation`)
- **Contratos Backend**: ejecuta `ApiContractUnificationTests`, `ContractsValidationAndProblemDetailsTests`, `SyncPushAndAuditTests`, `SyncPullTests` y `SyncReconciliationTests` (valida OpenAPI/Swagger v1, ausencia de rutas duplicadas/obsoletas, RFC 7807 `ProblemDetails`, `camelCase`, `X-Api-Contract-Version` y paginación por `cursorOpaco`).
- **Alineación Frontend/Backend**: ejecuta `src/lib/api-contract.test.ts`, `src/services/sync/push-pull.e2e.test.ts`, `src/services/sync/reconciliation.e2e.test.ts` y `src/services/livestock-module-integration.e2e.test.ts`.
- **Reportes**: publica `contract-validation-reports` (`.trx` + `junit.xml`) y tabla en `$GITHUB_STEP_SUMMARY`.

### Pruebas de navegador de la PWA (`playwright-pwa`)

Playwright usa el `frontend-pwa-dist` del mismo workflow, el binario .NET publicado en Release y un MariaDB desechable. Chromium ejecuta la suite completa y WebKit ejecuta los recorridos responsive marcados. El entorno aplica las migraciones del candidato al arrancar. `Playwright PWA & Offline Integration` forma parte de `CI Quality Gate` y figura en ambos rulesets locales. Para repetir el segundo motor localmente, instala Chromium y WebKit con Playwright y ejecuta `PLAYWRIGHT_WEBKIT=1 npm run test:e2e` en `FrontEnd`.

### 3.6 `Dependency & Secret Security Audit` (`dependency-and-secret-audit`)
- **Auto-verificación del pipeline**: `node --test scripts/ci/ci-quality-gates.test.mjs` verifica que `ci.yml` nunca incluya `continue-on-error: true` ni `|| true` y que los status checks de los rulesets coincidan exactamente con los job names del workflow.
- **Escaneo de secretos**: `node scripts/ci/check-secrets.mjs` analiza todos los archivos rastreados en Git buscando claves privadas, tokens cloud/GitHub/Stripe/Slack/Google, archivos `.env`/`appsettings.Production.json`/`*.pem`/`*.key` rastreados, contraseñas hardcodeadas en `BackEnd/appsettings.json` y exclusión de `appsettings.Development.json` en publicación.
- **GitHub Dependency Review (en PRs)**: `actions/dependency-review-action@v4` con `fail-on-severity: high`.
- **Auditoría npm.** `npm audit --audit-level=moderate --json` bloquea avisos moderados y superiores, así como errores de consulta. El override de `glob@14.0.7` se aplica solo a `workbox-build`. Workbox 7.4.1 sigue usando `globSync` con `cwd`, `follow` e `ignore`. El lockfile resuelve `minimatch@11.0.10`. Revisa el override cuando Workbox publique una versión que incluya la corrección compatible. [Seguimiento de Workbox](https://github.com/GoogleChrome/workbox/issues/3599)
- **Auditoría NuGet.** Tras restaurar en modo bloqueado, `node scripts/ci/check-dotnet-vulnerabilities.mjs` audita dependencias directas y transitivas. Falla si la fuente de avisos da error o el informe carece de proyectos, y bloquea vulnerabilidades `High` o `Critical`.
- **Actualizaciones proactivas**: `.github/dependabot.yml` monitorea semanalmente `npm`, `nuget` y `github-actions`.

### 3.7 `CI Quality Gate` (`ci-quality-gate`)
- Job agregador con `if: always()` que depende de los 7 jobs anteriores.
- Verifica estrictamente que **todos y cada uno** hayan finalizado con `result == "success"` (rechaza `failure`, `cancelled` y `skipped`).
- Publica la tabla consolidada en `$GITHUB_STEP_SUMMARY` y falla con exit code `1` si cualquier gate obligatorio falló.

---

## 4. Protección de Ramas (`main` y `develop`)

Los rulesets declarativos están versionados en:
- `.github/branch-protection/main.ruleset.json`
- `.github/branch-protection/develop.ruleset.json`
- `.github/CODEOWNERS`

### Reglas aplicadas

| Regla | `main` | `develop` |
|---|---|---|
| Prohibir eliminación de rama (`deletion`) | Sí | Sí |
| Prohibir force-push (`non_fast_forward`) | Sí | Sí |
| Historial lineal (`required_linear_history`) | Sí | No |
| Pull Request obligatorio | Sí (mín. 1 aprobación) | Sí (mín. 1 aprobación) |
| Invalidar aprobaciones al subir commits | Sí | Sí |
| Revisión de `CODEOWNERS` | Sí | No |
| Resolución obligatoria de conversaciones | Sí | Sí |
| Rama actualizada con base (`strict_required_status_checks_policy`) | Sí | Sí |
| Actores con bypass (`bypass_actors`) | Ninguno (`[]`) | Ninguno (`[]`) |
| Status checks obligatorios (8) | Todos (7 jobs + `CI Quality Gate`) | Todos (7 jobs + `CI Quality Gate`) |

### Aplicación automática mediante GitHub CLI

Una vez autenticado con una cuenta administradora del repositorio (`gh auth login`):

```bash
./scripts/ci/apply-branch-protection.sh CJ-REYES/FarmBovi
```

El script crea o actualiza de forma idempotente ambos rulesets vía la API oficial de GitHub (`POST/PUT /repos/CJ-REYES/FarmBovi/rulesets`).

---

## 5. Ejecución Local Equivalente Antes de Abrir un PR

```bash
# 1. Validación de scripts CI y escaneo de secretos
node --test scripts/ci/ci-quality-gates.test.mjs
node scripts/ci/check-secrets.mjs

# 2. Frontend completo (TypeScript, ESLint estricto, Vitest + cobertura, build PWA)
npm --prefix FrontEnd run typecheck
npm --prefix FrontEnd run lint
npm --prefix FrontEnd run test:ci
npm --prefix FrontEnd run build
node scripts/ci/verify-pwa-build.mjs --dist FrontEnd/dist

# 3. Backend Release (-warnaserror) + publicación + verificación de artefacto
dotnet restore FarmBovi.sln --locked-mode
dotnet build FarmBovi.sln --configuration Release --no-restore -warnaserror
dotnet publish BackEnd/FarmBovi.Api.csproj --configuration Release --no-build --output artifacts/backend-publish
node scripts/ci/verify-backend-publish.mjs --dir artifacts/backend-publish

# 4. Migraciones EF Core
dotnet tool restore
dotnet ef migrations has-pending-model-changes --project BackEnd/FarmBovi.Api.csproj --configuration Release --no-build
ConnectionStrings__GanaBivi="<cadena-efimera>" dotnet artifacts/backend-publish/FarmBovi.Api.dll --migrate-database
ConnectionStrings__GanaBivi="<cadena-efimera>" dotnet artifacts/backend-publish/FarmBovi.Api.dll --migrate-database

# 5. Pruebas Backend (con MariaDB/MySQL real vía FARMBOVI_TEST_CONNECTION)
FARMBOVI_REQUIRE_REAL_DB=true FARMBOVI_TEST_CONNECTION="<cadena-efimera>" \
  dotnet test FarmBovi.sln --configuration Release --no-build
```
