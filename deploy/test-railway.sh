#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

image=${1:?Indica la imagen Docker de GanaBivi que quieres probar.}
scratch=$(mktemp -d)
prefix=gb-railway-$(openssl rand -hex 5)
network=$prefix
db=$prefix-mysql
dbvolume=$prefix-sql
appvolume=$prefix-data
app=$prefix-app
replacement=$prefix:rebuild
domain=ganabivi.up.railway.app
dbhost=mysql.railway.internal
edge_pid=

cleanup() {
    local status=$?
    if [[ $status != 0 ]]; then
        docker logs "$app" 2>/dev/null || true
    fi
    if [[ -n $edge_pid ]]; then kill "$edge_pid" 2>/dev/null || true; fi
    docker rm -fv "$app" "$db" >/dev/null 2>&1 || true
    docker volume rm "$appvolume" "$dbvolume" >/dev/null 2>&1 || true
    docker network rm "$network" >/dev/null 2>&1 || true
    docker image rm "$replacement" >/dev/null 2>&1 || true
    rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'printf "Falló el ensayo Railway en la línea %s.\n" "$LINENO" >&2' ERR

root_secret=$(openssl rand -hex 24)
admin_secret=$(openssl rand -hex 24)
runtime_secret="$(openssl rand -hex 24);app=qa"
pfx_secret=$(openssl rand -hex 24)
export GANABIVI_RAILWAY_TEST_PFX_PASSWORD=$pfx_secret
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=ganabivi-railway-qa \
    -addext 'subjectAltName=IP:127.0.0.1' -keyout "$scratch/tls.key" -out "$scratch/tls.crt" 2>/dev/null
openssl pkcs12 -export -inkey "$scratch/tls.key" -in "$scratch/tls.crt" \
    -out "$scratch/protection.pfx" -passout env:GANABIVI_RAILWAY_TEST_PFX_PASSWORD

docker network create "$network" >/dev/null
docker volume create "$dbvolume" >/dev/null
docker volume create "$appvolume" >/dev/null
docker run -d --name "$db" --network "$network" --network-alias "$dbhost" \
    -e MYSQL_ROOT_PASSWORD="$root_secret" -v "$dbvolume:/var/lib/mysql" mysql:8.0 \
    --log-bin-trust-function-creators=ON >/dev/null
sql() {
    docker exec -i -e MYSQL_PWD="$root_secret" "$db" mysql --protocol=socket -uroot --batch --skip-column-names "$@"
}
for ((attempt=0; attempt<90; attempt++)); do
    # La primera instancia temporal de MySQL no escucha TCP.
    if docker exec -e MYSQL_PWD="$root_secret" "$db" mysql --protocol=tcp -h127.0.0.1 -uroot -e 'SELECT 1' >/dev/null 2>&1; then break; fi
    sleep 1
done
uuid=$(sql -e 'SELECT @@server_uuid')
echo "Motor del ensayo: $(sql -e 'SELECT VERSION()')"
sql <<SQL
CREATE DATABASE ganabivi_presentacion CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'ganabivi_presentacion_admin'@'%' IDENTIFIED BY '${admin_secret}' REQUIRE SSL;
CREATE USER 'ganabivi_presentacion_api'@'%' IDENTIFIED BY '${runtime_secret}' REQUIRE SSL;
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, REFERENCES, INDEX, ALTER, TRIGGER
  ON \`ganabivi\\_presentacion\`.* TO 'ganabivi_presentacion_admin'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE
  ON \`ganabivi\\_presentacion\`.* TO 'ganabivi_presentacion_api'@'%';
SQL

cat > "$scratch/runtime.env" <<ENV
ASPNETCORE_ENVIRONMENT=Production
RAILWAY_ENVIRONMENT_NAME=ganabivi-presentacion
RAILWAY_VOLUME_MOUNT_PATH=/data
PORT=14897
Railway__Ingress=DedicatedHttpEdge
Railway__PublicHost=$domain
Railway__MySqlServerUuid=$uuid
MYSQLHOST=$dbhost
MYSQLPORT=3306
MYSQLDATABASE=ganabivi_presentacion
MYSQLUSER=ganabivi_presentacion_api
MYSQLPASSWORD=$runtime_secret
Jwt__SigningKey=$(openssl rand -hex 48)
Cors__AllowedOrigins__0=https://$domain
Cors__AllowLocalNetworkOrigins=false
Jwt__RequireSecureCookie=true
Jwt__CookieSameSite=Lax
MediaStorage__PrivateRootPath=/data/media
LocalStorage__KeyRingPath=/data/keys
LocalStorage__KeyEncryptionCertificatePath=/data/provisioning/protection.pfx
LocalStorage__KeyEncryptionCertificatePassword=$pfx_secret
Logging__LogLevel__Default=Warning
ENV
cat > "$scratch/admin.env" <<ENV
GANABIVI_RAILWAY_PROVISION=import-v1
GANABIVI_RAILWAY_ADMIN_PASSWORD=$admin_secret
GANABIVI_RAILWAY_CERTIFICATE_BASE64=$(base64 -w0 "$scratch/protection.pfx")
ENV

launch() {
    local artifact=$1
    shift
    docker run -d --name "$app" --network "$network" -v "$appvolume:/data" \
        -p 127.0.0.1::14897 --env-file "$scratch/runtime.env" "$@" "$artifact" >/dev/null
}
expect_rejection() {
    local expected=$1
    local code
    code=$(timeout 90 docker wait "$app")
    [[ $code != 0 ]]
    docker logs "$app" 2>&1 | grep -F -- "$expected"
    docker rm "$app" >/dev/null
}
wait_for_log() {
    local expected=$1
    for ((attempt=0; attempt<1200; attempt++)); do
        local logs
        logs=$(docker logs "$app" 2>&1)
        if [[ $logs == *"$expected"* ]]; then return; fi
        [[ $(docker inspect -f '{{.State.Running}}' "$app") == true ]] || return 1
        sleep 0.5
    done
    return 1
}
start_edge() {
    upstream=$(docker port "$app" 14897/tcp)
    upstream_port=${upstream##*:}
    for ((attempt=0; attempt<180; attempt++)); do
        if curl -fsS --max-time 3 -H 'Host: healthcheck.railway.app' "http://$upstream/health" > "$scratch/health" 2>/dev/null; then break; fi
        [[ $(docker inspect -f '{{.State.Running}}' "$app") == true ]] || return 1
        sleep 1
    done
    [[ $(cat "$scratch/health") == Healthy ]]
    [[ $(docker exec "$app" awk '/^Uid:/{print $2}' /proc/1/status) == 1654 ]]
    docker exec --user 1654:1654 "$app" bash -ceu 'api_env=$(tr "\000" "\n" </proc/1/environ); [[ $api_env != *GANABIVI_RAILWAY_ADMIN_PASSWORD=* ]]'
    rm -f -- "$scratch/edge.address"
    python3 deploy/railway-edge-fixture.py "$upstream_port" "$domain" \
        "$scratch/tls.crt" "$scratch/tls.key" "$scratch/edge.address" &
    edge_pid=$!
    for ((attempt=0; attempt<20; attempt++)); do
        if [[ -s $scratch/edge.address ]]; then break; fi
        sleep 0.2
    done
    origin=$(cat "$scratch/edge.address")
}
stop_edge() {
    kill "$edge_pid"
    wait "$edge_pid" || true
    edge_pid=
}
probe() {
    GANABIVI_PRESENTATION_QA_DIR="$scratch" \
    GANABIVI_PRESENTATION_QA_IMAGE="$PWD/demo/datasets/v1/ilustracion-demostracion.png" \
        python3 deploy/probe-presentation.py --railway-probe "$origin" "$scratch/tls.crt"
}

docker run -d --name "$app" --env-file "$scratch/runtime.env" "$image" >/dev/null
expect_rejection 'Monta el volumen persistente'
launch "$image"
expect_rejection 'Falta un directorio persistente'
launch "$image" --env-file "$scratch/admin.env" -e Railway__MySqlServerUuid=63971a3b-8379-4f94-914a-00b9de74f53c
expect_rejection 'MySQL privado no coincide'
launch "$image"
expect_rejection 'No hay un manifiesto Railway válido'
launch "$image" -e RAILWAY_TCP_PROXY_DOMAIN=tcp.example
expect_rejection 'Retira el proxy TCP'
sql -e "GRANT SELECT ON mysql.* TO 'ganabivi_presentacion_admin'@'%'"
launch "$image" --env-file "$scratch/admin.env"
expect_rejection 'solo USAGE global'
sql -e "REVOKE SELECT ON mysql.* FROM 'ganabivi_presentacion_admin'@'%'"
sql -e 'CREATE TABLE ganabivi_presentacion.Incompatible (id INT); INSERT INTO ganabivi_presentacion.Incompatible VALUES (1)'
launch "$image" --env-file "$scratch/admin.env"
expect_rejection 'contiene objetos ajenos'
[[ $(sql -e 'SELECT id FROM ganabivi_presentacion.Incompatible') == 1 ]]
sql -e 'DROP TABLE ganabivi_presentacion.Incompatible'

launch "$image" --env-file "$scratch/admin.env"
wait_for_log 'ArchivoMultimedia: 6750 filas preparadas.'
[[ $(docker kill --signal=TERM "$app") == "$app" ]]
[[ $(timeout 90 docker wait "$app") == 143 ]]
[[ $(sql -e 'SELECT COUNT(*) FROM ganabivi_presentacion.Usuario') == 0 ]]
[[ $(sql -e 'SELECT COUNT(*) FROM ganabivi_presentacion.__GanaBiviPresentation') == 0 ]]
docker rm "$app" >/dev/null
echo "Importación interrumpida después de escribir filas. La transacción volvió a cero."

launch "$image" --env-file "$scratch/admin.env"
wait_for_log 'Importación v1 confirmada'
start_edge
docker logs "$app"
sql -e 'SELECT Entidad, COUNT(*) FROM ganabivi_presentacion.CambioServidor GROUP BY Entidad' > "$scratch/pull.tsv"
python3 - "$scratch/pull.tsv" <<'PYTHON'
import json
import sys
from pathlib import Path

entities = json.loads(Path("demo/datasets/v1/manifest.json").read_text())["entities"]
expected = {name: entry["rows"] for name, entry in entities.items()
            if name not in {"Usuario", "UsuarioRancho", "ArchivoMultimedia"}}
rows = (line.split("\t") for line in Path(sys.argv[1]).read_text().splitlines())
actual = {entity: int(count) for entity, count in rows}
assert actual == expected, (expected, actual)
print(f"Pull reconstruido: {sum(actual.values())} cambios en {len(actual)} entidades sincronizables.")
PYTHON
[[ $(docker exec "$app" stat -c '%u:%a' /data/provisioning/credentials.json) == 1654:600 ]]
docker exec "$app" cat /data/provisioning/credentials.json > "$scratch/credentials.json"

curl -fsS --cacert "$scratch/tls.crt" -D "$scratch/headers" -o "$scratch/install" \
    -H 'X-Forwarded-Proto: http' -H 'X-Forwarded-Host: otro.example' "$origin/install"
grep -qi '^Content-Security-Policy: .*frame-ancestors' "$scratch/headers"
grep -qi '^Strict-Transport-Security: max-age=31536000' "$scratch/headers"
grep -qi '^Cache-Control: no-store' "$scratch/headers"
raw="http://$upstream"
[[ $(curl -s -o /dev/null -w '%{http_code}' -H "Host: $domain" "$raw/install") == 400 ]]
[[ $(curl -s -o /dev/null -w '%{http_code}' -H 'Host: healthcheck.railway.app' "$raw/install") == 400 ]]
[[ $(curl -s -o /dev/null -w '%{http_code}' -H "Host: $domain" -H "X-Forwarded-Host: $domain" \
    -H 'X-Forwarded-Proto: https' -H 'X-Forwarded-Proto: http' -H 'X-Real-IP: 127.0.0.1' "$raw/install") == 400 ]]
for route in /api/no-existe /datasets/v1/manifest.json /admin/GanaBivi.Demo.dll /private/credentials.json; do
    [[ $(curl -s --cacert "$scratch/tls.crt" -o /dev/null -w '%{http_code}' "$origin$route") == 404 ]]
done
probe
node FrontEnd/e2e/support/nginx-browser-probe.mjs "$origin" "$scratch/tls.crt" "$scratch"
stop_edge

docker restart "$app" >/dev/null
wait_for_log 'El dataset ya está instalado'
start_edge
probe
stop_edge
docker rm -f "$app" >/dev/null

sql -e "ALTER USER 'ganabivi_presentacion_admin'@'%' ACCOUNT LOCK"
docker build -q -t "$replacement" - <<DOCKER >/dev/null
FROM $image
LABEL org.opencontainers.image.title="GanaBivi Railway QA replacement"
DOCKER
[[ $(docker image inspect -f '{{.Id}}' "$image") != "$(docker image inspect -f '{{.Id}}' "$replacement")" ]]
launch "$replacement"
start_edge
docker exec -e MYSQL_PWD="$runtime_secret" "$db" mysql --protocol=tcp -h127.0.0.1 \
    -uganabivi_presentacion_api ganabivi_presentacion \
    -e "UPDATE Animal SET Arete=Arete WHERE Arete='0000000001'"
probe
[[ $(sql -e 'SELECT COUNT(*) FROM ganabivi_presentacion.Animal') == 6751 ]]
[[ $(sql -e 'SELECT COUNT(*) FROM ganabivi_presentacion.Pesaje') == 30458 ]]
# El ensayo añade una FotoPerfil y una captura BoviScale al conjunto inicial.
[[ $(sql -e 'SELECT COUNT(*) FROM ganabivi_presentacion.ArchivoMultimedia') == 6752 ]]
echo "Ensayo Railway aprobado: rechazo seguro, rollback, reanudación, reinicio y reemplazo conservando los dos volúmenes."
