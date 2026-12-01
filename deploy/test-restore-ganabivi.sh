#!/usr/bin/env bash
set -euo pipefail
umask 077

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$project_dir/deploy/test-restore-ganabivi.sh"

nginx_probe() {
    local base_url=$1 certificate=$2
    local ranch_id animal_id photo_id
    local origin=(-H "Origin: $base_url")
    local json=(-H 'Content-Type: application/json')
    local body="$GANABIVI_FIXTURE/body" headers="$GANABIVI_FIXTURE/headers"
    local cookie="$GANABIVI_FIXTURE/cookies" photo="$GANABIVI_FIXTURE/fixture.png"
    local request_id="$GANABIVI_FIXTURE/id" envelope="$GANABIVI_FIXTURE/envelope"
    local expected="$GANABIVI_FIXTURE/key.sha256"
    local login_payload
    login_payload='{"correo":"restore@example.test","contrasena":"Fixture-restore-7201!","idDispositivo":"restore-fixture"}'
    request() {
        local expected_status=$1 route=$2 status
        shift 2
        status=$(curl --silent --show-error --max-time 20 --cacert "$certificate" \
            --output "$body" --dump-header "$headers" --write-out '%{http_code}' "$@" "$base_url$route")
        if [[ $status != "$expected_status" ]]; then
            printf '%s esperaba HTTP %s y recibió %s\n' "$route" "$expected_status" "$status" >&2
            return 1
        fi
    }
    private_response() {
        rg -qi '^Cache-Control: no-store' "$headers"
        [[ $(rg -ci '^Cache-Control:' "$headers") == 1 ]]
    }

    if [[ ! -f $request_id ]]; then
        request 201 /api/auth/register "${json[@]}" --data '{"nombre":"Restauración sintética","correo":"restore@example.test","contrasena":"Fixture-restore-7201!"}'
        request 200 /api/auth/login "${origin[@]}" "${json[@]}" --cookie-jar "$cookie" --data "$login_payload"
        rg -qi '^Set-Cookie:.*; secure;.*httponly' "$headers"
        rg -qi '^Set-Cookie:.*; samesite=lax' "$headers"
        private_response
        request 403 /api/auth/local-storage-key --cookie "$cookie" "${json[@]}" \
            -H 'Origin: https://other.example.test' --data '{}'
        request 204 /api/auth/local-storage-key "${origin[@]}" -X OPTIONS -H 'Access-Control-Request-Method: POST'
        rg -qi -F "Access-Control-Allow-Origin: $base_url" "$headers"
        request 204 /api/auth/local-storage-key -X OPTIONS -H 'Origin: https://other.example.test' \
            -H 'Access-Control-Request-Method: POST'
        if rg -qi '^Access-Control-Allow-Origin:' "$headers"; then return 1; fi

        request 200 /api/auth/local-storage-key --cookie "$cookie" "${origin[@]}" "${json[@]}" --data '{}'
        private_response
        jq -e '{envelope: (.envelope | strings | select(length > 0))}' "$body" >"$envelope"
        jq -er '.dataKey | strings | select(length > 0)' "$body" | sha256sum >"$expected"

        request 201 /api/ranchos --cookie "$cookie" "${origin[@]}" "${json[@]}" \
            --data '{"nombre":"Rancho restaurable","ubicacionGeneral":"Prueba","estado":"Activo"}'
        ranch_id=$(jq -er .idRancho "$body")
        request 201 /api/animales --cookie "$cookie" "${origin[@]}" "${json[@]}" \
            --data "{\"idRancho\":\"$ranch_id\",\"arete\":\"00007201\",\"raza\":\"Criollo\",\"sexo\":\"Hembra\",\"fechaIngreso\":\"2026-01-01\",\"procedencia\":\"PROPIO\",\"estado\":\"Activo\"}"
        animal_id=$(jq -er .idAnimal "$body")
        base64 -d >"$photo" <<'PNG'
iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=
PNG
        request 201 /api/media/archivos --cookie "$cookie" "${origin[@]}" \
            -F "idRancho=$ranch_id" -F "idAnimal=$animal_id" -F tipo=FotoPerfil \
            -F "archivo=@$photo;type=image/png"
        photo_id=$(jq -er .idArchivo "$body")
        printf '%s %s %s\n' "$ranch_id" "$animal_id" "$photo_id" >"$request_id"
    fi

    read -r ranch_id animal_id photo_id <"$request_id"
    request 200 /api/usuarios/me --cookie "$cookie"
    private_response
    request 200 "/api/animales/$animal_id" --cookie "$cookie"
    jq -e --arg ranch "$ranch_id" --arg animal "$animal_id" \
        '.idAnimal == $animal and .idRancho == $ranch and .arete == "00007201"' "$body" >/dev/null
    request 200 "/api/media/archivos/$photo_id" --cookie "$cookie"
    jq -e --arg ranch "$ranch_id" --arg animal "$animal_id" \
        '.idRancho == $ranch and .idAnimal == $animal and .tipo == "FotoPerfil"' "$body" >/dev/null
    request 200 "/api/media/archivos/$photo_id/contenido" --cookie "$cookie"
    private_response
    cmp "$photo" "$body"
    request 401 "/api/media/archivos/$photo_id/contenido"
    private_response
    if [[ ${GANABIVI_UNRELATED_TEST_RING:-} == 1 ]]; then
        request 400 /api/auth/local-storage-key --cookie "$cookie" "${origin[@]}" "${json[@]}" --data "@$envelope"
        private_response
        jq -e '.errorCode == "LOCAL_STORAGE_ENVELOPE_UNAVAILABLE"' "$body" >/dev/null
        printf 'El anillo ajeno rechazó el sobre y la sesión online permaneció vigente.\n'
        return
    fi
    request 200 /api/auth/local-storage-key --cookie "$cookie" "${origin[@]}" "${json[@]}" --data "@$envelope"
    private_response
    jq -er .dataKey "$body" | sha256sum --check --status "$expected"
    printf 'Foto privada idéntica, sesión vigente, UUID y arete preservados, sobre recuperado.\n'

    if [[ ${GANABIVI_TEST_BROWSER:-} == 1 && ${GANABIVI_RESTORED_FIXTURE:-} == 1 ]]; then
        node "$project_dir/FrontEnd/e2e/support/nginx-browser-probe.mjs" "$base_url" "$certificate"
    fi
}

if [[ ${1:-} == --nginx-probe ]]; then
    nginx_probe "$2" "$3"
    exit
fi

backend=$(realpath "${1:?Indica la ruta al artefacto FarmBovi.Api.dll publicado}")
dist=$(realpath "${2:-$project_dir/FrontEnd/dist}")
db_port=${GANABIVI_TEST_DB_PORT:?Indica el puerto del motor desechable en 127.0.0.1}
export MYSQL_PWD=${GANABIVI_TEST_DB_PASSWORD:?Indica la contraseña del motor desechable}
db_user=${GANABIVI_TEST_DB_USER:-root}
sql_client=${GANABIVI_TEST_SQL_CLIENT:-mariadb}
sql_dump=${GANABIVI_TEST_SQL_DUMP:-mariadb-dump}
dump_container=${GANABIVI_TEST_DUMP_CONTAINER:-}
export GANABIVI_TEST_UPSTREAM_PORT=${GANABIVI_TEST_UPSTREAM_PORT:-15080}
[[ $db_port =~ ^[1-9][0-9]{3,4}$ && $db_port -le 65535 ]]

db_args=(--no-defaults --protocol=tcp --host=127.0.0.1 "--port=$db_port" "--user=$db_user")
sql() { "$sql_client" "${db_args[@]}" "$@"; }
dump() {
    if [[ -n $dump_container ]]; then
        docker exec --env MYSQL_PWD "$dump_container" "$sql_dump" --no-defaults --protocol=tcp \
            --host=127.0.0.1 --port=3306 "--user=$db_user" "$@"
    else
        "$sql_dump" "${db_args[@]}" "$@"
    fi
}
run_dir=$(mktemp -d)
export GANABIVI_FIXTURE="$run_dir/fixture"
mkdir -m 700 "$GANABIVI_FIXTURE"
nonce=$(openssl rand -hex 6)
source_db="ganabivi_fixture_${nonce}"
restored_db="ganabivi_restore_${nonce}"

stop_api() {
    if [[ -n ${api_pid:-} ]]; then
        kill "$api_pid" 2>/dev/null || true
        wait "$api_pid" 2>/dev/null || true
        unset api_pid
    fi
}

cleanup() {
    stop_api
    if [[ ${created_source:-} == 1 ]]; then sql -e "DROP DATABASE \`$source_db\`;" || true; fi
    if [[ ${created_restored:-} == 1 ]]; then sql -e "DROP DATABASE \`$restored_db\`;" || true; fi
    rm -rf -- "$run_dir"
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=GanaBivi-Synthetic-Key-Ring \
    -keyout "$run_dir/ring.key" -out "$run_dir/ring.pem" >/dev/null 2>&1
openssl pkcs12 -export -inkey "$run_dir/ring.key" -in "$run_dir/ring.pem" \
    -out "$run_dir/ring.pfx" -passout pass:
export LocalStorage__KeyEncryptionCertificatePath="$run_dir/ring.pfx"
export LocalStorage__KeyEncryptionCertificatePassword=''

set_api_configuration() {
    local database=$1 private_root=$2
    export ConnectionStrings__GanaBivi="Server=127.0.0.1;Port=$db_port;Database=$database;User ID=$db_user;Password=$MYSQL_PWD;SslMode=Disabled;AllowPublicKeyRetrieval=True;"
    export ASPNETCORE_ENVIRONMENT=Production ASPNETCORE_URLS="http://127.0.0.1:$GANABIVI_TEST_UPSTREAM_PORT"
    export Cors__AllowedOrigins__0="https://127.0.0.1:${GANABIVI_TEST_TLS_PORT:-18443}" Cors__AllowLocalNetworkOrigins=false
    export LocalStorage__KeyRingPath="$private_root/keys" MediaStorage__PrivateRootPath="$private_root/media"
}

verify_proxy_and_api() {
    (cd -- "$(dirname -- "$backend")" && exec dotnet "$backend") >"$run_dir/backend.log" 2>&1 &
    api_pid=$!
    if ! GANABIVI_TEST_API_PROBE="$script" bash "$project_dir/deploy/test-nginx-ganabivi-pwa.sh" "$dist"; then
        tail -40 "$run_dir/backend.log" >&2
        return 1
    fi
    stop_api
}

export Jwt__SigningKey=$(openssl rand -hex 32) Jwt__Issuer=GanaBivi.Fixture Jwt__Audience=GanaBivi.Restore
db_version=$(sql -N -e 'SELECT VERSION();')
dump_version=$(dump --version)
printf 'Motor %s\n%s\n' "$db_version" "$dump_version"
if [[ ( $db_version == *MariaDB* && $dump_version != *MariaDB* ) ||
      ( $db_version != *MariaDB* && $dump_version == *MariaDB* ) ]]; then
    printf 'Usa el cliente de volcado nativo del motor. El formato de columnas generadas puede diferir.\n' >&2
    exit 1
fi
sql -e "CREATE DATABASE \`$source_db\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
created_source=1
mkdir "$run_dir/original" "$run_dir/restored" "$run_dir/backup"
set_api_configuration "$source_db" "$run_dir/original"
dotnet "$backend" --preflight-ear-tags
dotnet "$backend" --migrate-database
dotnet "$backend" --migrate-database
verify_proxy_and_api
if ! rg -q 'encryptedSecret' "$run_dir/original/keys" || rg -q '<masterKey' "$run_dir/original/keys"; then
    printf 'El anillo sintético contiene material sin protección.\n' >&2
    exit 1
fi
(
    export LocalStorage__KeyRingPath="$run_dir/unrelated-keys" GANABIVI_UNRELATED_TEST_RING=1
    verify_proxy_and_api
)

sql "$source_db" -e "INSERT INTO AreteReservado (Arete) VALUES ('00007200');"
sql "$source_db" -N -e 'SELECT MigrationId, ProductVersion FROM __EFMigrationsHistory ORDER BY MigrationId;' >"$run_dir/history"
dump --single-transaction --triggers "$source_db" >"$run_dir/backup/database.sql"
tar -C "$run_dir/original" -cf "$run_dir/backup/private.tar" keys media
install -m 600 "$run_dir/ring.pfx" "$run_dir/backup/ring.pfx"
(cd "$run_dir/backup" && sha256sum database.sql private.tar ring.pfx > SHA256SUMS && sha256sum -c SHA256SUMS)

sql -e "CREATE DATABASE \`$restored_db\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
created_restored=1
sql "$restored_db" <"$run_dir/backup/database.sql"
tar -C "$run_dir/restored" -xf "$run_dir/backup/private.tar"
install -m 600 "$run_dir/backup/ring.pfx" "$run_dir/restored/ring.pfx"
export LocalStorage__KeyEncryptionCertificatePath="$run_dir/restored/ring.pfx"
set_api_configuration "$restored_db" "$run_dir/restored"
dotnet "$backend" --preflight-ear-tags
dotnet "$backend" --migrate-database
sql "$restored_db" -N -e 'SELECT MigrationId, ProductVersion FROM __EFMigrationsHistory ORDER BY MigrationId;' >"$run_dir/restored-history"
cmp "$run_dir/history" "$run_dir/restored-history"
[[ $(sql "$restored_db" -N -e "SELECT COUNT(*) FROM AreteReservado WHERE Arete = '00007200';") == 1 ]]
[[ $(sql "$restored_db" -N -e "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ('TR_Animal_AreteReservado_Insert', 'TR_Animal_AreteReservado_Update');") == 2 ]]
export GANABIVI_RESTORED_FIXTURE=1
verify_proxy_and_api
printf 'Restauración sintética aprobada. Historial EF, reserva y triggers comprobados.\n'
