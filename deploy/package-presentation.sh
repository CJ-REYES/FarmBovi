#!/usr/bin/env bash
set -euo pipefail
umask 022

project=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
requested=${1:?Indica el SHA completo a empaquetar}
destination=$(realpath -m -- "${2:?Indica un directorio nuevo para el artefacto}")
[[ $requested =~ ^[0-9a-f]{40}$ ]]
sha=$(git -C "$project" rev-parse --verify "$requested^{commit}")
[[ "$sha" == "$requested" && ! -e "$destination" ]]
work=$(mktemp -d)
parent=$(dirname -- "$destination")
mkdir -p -- "$parent"
stage=$(mktemp -d "$parent/.ganabivi-presentacion.XXXXXX")

cleanup() {
    rm -rf -- "$work" "$stage"
}
trap cleanup EXIT

git -C "$project" archive "$sha" | tar -x -C "$work"
cd "$work"
frozen_nuget=()
if [[ -n ${GANABIVI_PACKAGE_NUGET_SOURCE:-} ]]; then
    frozen_nuget=(--source "$GANABIVI_PACKAGE_NUGET_SOURCE" -p:NuGetAudit=false)
fi
dotnet restore FarmBovi.sln --locked-mode "${frozen_nuget[@]}"
dotnet publish BackEnd/FarmBovi.Api.csproj -c Release --no-restore -warnaserror -p:SourceRevisionId="$sha" -o "$stage/backend"
dotnet publish tools/GanaBivi.Demo/GanaBivi.Demo.csproj -c Release --no-restore -warnaserror -p:SourceRevisionId="$sha" -o "$stage/admin"
npm --prefix FrontEnd ci
npm --prefix FrontEnd run build
mv FrontEnd/dist "$stage/pwa"
node scripts/ci/verify-backend-publish.mjs --dir "$stage/backend"
node scripts/ci/verify-pwa-build.mjs --dist "$stage/pwa"
dotnet "$stage/admin/GanaBivi.Demo.dll" verify-dataset --dataset demo/datasets/v1

mkdir -p "$stage/deploy" "$stage/datasets" "$stage/docs" "$stage/tools/GanaBivi.Demo"
cp -a demo/datasets/v1 "$stage/datasets/v1"
cp deploy/{ganabivi-presentacion.service,ganabivi-presentacion.env.example,nginx-ganabivi-pwa.conf} "$stage/deploy/"
cp docs/{28-pwa-first-instalacion-y-despliegue-https,29-presentacion-persistente}.md "$stage/docs/"
cp tools/GanaBivi.Demo/config.example.json "$stage/tools/GanaBivi.Demo/"
printf '%s\n' "$sha" > "$stage/SOURCE_SHA"
(cd "$stage" && find . -type f ! -name SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS)
mv -T -- "$stage" "$destination"
printf 'Artefacto Release %s preparado en %s\n' "$sha" "$destination"
