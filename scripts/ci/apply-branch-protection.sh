#!/usr/bin/env bash
# Aplica de forma idempotente los GitHub Rulesets oficiales de protección de ramas
# (main y develop) en el repositorio CJ-REYES/FarmBovi.
# Requiere: GitHub CLI (`gh`) autenticado con permisos de administración del repositorio.

set -euo pipefail

REPO="${1:-CJ-REYES/FarmBovi}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
RULESET_DIR="${REPO_ROOT}/.github/branch-protection"

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI (gh) no está instalado." >&2
  exit 1
fi

echo "Verificando autenticación de GitHub CLI..."
gh auth status >/dev/null

apply_ruleset() {
  local ruleset_file="$1"
  local ruleset_name
  ruleset_name="$(node -e "const fs=require('fs'); console.log(JSON.parse(fs.readFileSync(process.argv[1],'utf8')).name)" "$ruleset_file")"

  local existing_id
  existing_id="$(gh api "repos/${REPO}/rulesets" --jq ".[] | select(.name == \"${ruleset_name}\") | .id" | head -n 1)"

  if [[ -n "${existing_id}" ]]; then
    echo "Actualizando ruleset existente '${ruleset_name}' (ID: ${existing_id}) en ${REPO}..."
    gh api --method PUT "repos/${REPO}/rulesets/${existing_id}" --input "${ruleset_file}" >/dev/null
  else
    echo "Creando ruleset '${ruleset_name}' en ${REPO}..."
    gh api --method POST "repos/${REPO}/rulesets" --input "${ruleset_file}" >/dev/null
  fi
  echo "Ruleset aplicado correctamente: ${ruleset_name}"
}

apply_ruleset "${RULESET_DIR}/main.ruleset.json"
apply_ruleset "${RULESET_DIR}/develop.ruleset.json"

echo "Protección de ramas main y develop sincronizada correctamente en ${REPO}."
