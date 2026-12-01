#!/usr/bin/env bash
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
dist=$(realpath "${1:-$project_dir/FrontEnd/dist}")
nginx_bin=${NGINX_BIN:-nginx}
mime_types=${NGINX_MIME_TYPES:-/etc/nginx/mime.types}
http_port=${GANABIVI_TEST_HTTP_PORT:-18081}
tls_port=${GANABIVI_TEST_TLS_PORT:-18443}
upstream_port=${GANABIVI_TEST_UPSTREAM_PORT:-15080}
work_dir=$(mktemp -d)

cleanup() {
    if [[ -n ${nginx_pid:-} ]]; then kill "$nginx_pid" 2>/dev/null || true; fi
    if [[ -n ${upstream_pid:-} ]]; then kill "$upstream_pid" 2>/dev/null || true; fi
    if [[ -n ${nginx_pid:-} ]]; then wait "$nginx_pid" 2>/dev/null || true; fi
    if [[ -n ${upstream_pid:-} ]]; then wait "$upstream_pid" 2>/dev/null || true; fi
    rm -rf -- "$work_dir"
}
trap cleanup EXIT

for port in "$http_port" "$tls_port" "$upstream_port"; do
    [[ $port =~ ^[1-9][0-9]{3,4}$ && $port -le 65535 ]]
done
test -f "$dist/sw.js"
test -f "$dist/manifest.webmanifest"
test -f "$mime_types"

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
    -addext subjectAltName=IP:127.0.0.1 -out "$work_dir/cert.pem" -keyout "$work_dir/key.pem" \
    >"$work_dir/openssl.log" 2>&1

# Misma configuración que producción, con rutas y puertos desechables en loopback.
quoted_dist=$(printf '%s' "$dist" | sed 's/[&|\\]/\\&/g')
sed -E \
    -e "s|listen 80;|listen 127.0.0.1:$http_port;|" \
    -e "s|listen 443 ssl|listen 127.0.0.1:$tls_port ssl|" \
    -e '/listen \[::\]/d' \
    -e "s|/etc/letsencrypt/live/app.ganabivi.com/fullchain.pem|$work_dir/cert.pem|" \
    -e "s|/etc/letsencrypt/live/app.ganabivi.com/privkey.pem|$work_dir/key.pem|" \
    -e "s|/var/www/ganabivi/dist|\"$quoted_dist\"|" \
    -e "s|/var/www/certbot|$work_dir|" \
    -e "s|127.0.0.1:5080|127.0.0.1:$upstream_port|" \
    "$project_dir/deploy/nginx-ganabivi-pwa.conf" > "$work_dir/site.conf"

cat > "$work_dir/nginx.conf" <<CONFIG
pid "$work_dir/nginx.pid";
error_log stderr;
events {}
http {
    include "$mime_types";
    access_log off;
    client_body_temp_path "$work_dir/client_body";
    proxy_temp_path "$work_dir/proxy";
    fastcgi_temp_path "$work_dir/fastcgi";
    uwsgi_temp_path "$work_dir/uwsgi";
    scgi_temp_path "$work_dir/scgi";
    include "$work_dir/site.conf";
}
CONFIG

"$nginx_bin" -p "$work_dir/" -c "$work_dir/nginx.conf" -t

# Sin API real, un upstream desechable devuelve los encabezados recibidos y el tamaño.
if [[ -z ${GANABIVI_TEST_API_PROBE:-} ]]; then
    node --input-type=module - "$upstream_port" <<'JS' &
import { createServer } from 'node:http';
createServer((request, response) => {
  let size = 0;
  request.on('data', (buffer) => { size += buffer.length; });
  request.on('end', () => {
    response.setHeader('Cache-Control', 'public, max-age=600');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.end(`${request.url} ${request.headers['x-forwarded-for']} ${request.headers['x-forwarded-proto']} ${size}`);
  });
}).listen(Number(process.argv[2]), '127.0.0.1');
JS
    upstream_pid=$!
fi
curl --silent --fail --max-time 5 --retry 5 --retry-connrefused --retry-delay 1 "http://127.0.0.1:$upstream_port/health" >/dev/null
"$nginx_bin" -p "$work_dir/" -c "$work_dir/nginx.conf" -g 'daemon off;' &
nginx_pid=$!

curl_options=(--silent --show-error --max-time 10 --cacert "$work_dir/cert.pem")
base_url="https://127.0.0.1:$tls_port"
curl "${curl_options[@]}" --fail --retry 5 --retry-connrefused --retry-delay 1 "$base_url/health" >/dev/null

assert_header() {
    local name=$1 value=$2
    if ! tr -d '\r' < "$work_dir/headers" | rg -i -F -- "$name: $value" >/dev/null; then
        printf 'Cabecera esperada: %s: %s\n' "$name" "$value" >&2
        cat "$work_dir/headers" >&2
        return 1
    fi
}

request() {
    local expected_status=$1 target=$2 status
    shift 2
    status=$(curl "${curl_options[@]}" --output "$work_dir/body" --dump-header "$work_dir/headers" \
        --write-out '%{http_code}' "$@" "$target")
    if [[ $status != "$expected_status" ]]; then
        printf 'HTTP inesperado en %s. Esperado %s, recibido %s.\n' "$target" "$expected_status" "$status" >&2
        return 1
    fi
}

check_security_headers() {
    assert_header Strict-Transport-Security 'max-age=31536000'
    assert_header Content-Security-Policy "default-src 'self'"
    assert_header X-Content-Type-Options 'nosniff'
    assert_header X-Frame-Options 'DENY'
    assert_header Permissions-Policy 'camera=(self)'
}

request 301 "http://127.0.0.1:$http_port/sanidad"
assert_header Location 'https://app.ganabivi.com/sanidad'
request 200 "$base_url/sanidad"
check_security_headers
assert_header Cache-Control 'no-cache, no-store, must-revalidate'
rg -q 'GanaBivi' "$work_dir/body"
request 200 "$base_url/manifest.webmanifest"
check_security_headers
assert_header Content-Type 'application/manifest+json'
assert_header Cache-Control 'no-cache, must-revalidate'
request 200 "$base_url/sw.js"
check_security_headers
assert_header Content-Type 'application/javascript'
assert_header Service-Worker-Allowed '/'
assert_header Cache-Control 'no-cache, no-store, must-revalidate'
request 200 "$base_url/boot.css"
assert_header Content-Type 'text/css'
assets=("$dist"/assets/*.js)
asset=${assets[0]##*/}
request 200 "$base_url/assets/$asset"
check_security_headers
assert_header Cache-Control 'public, max-age=31536000, immutable'

for route in /assets/no-existe.js /uploads/foto.jpg /private/foto.jpg /App_Data/foto.jpg; do
    request 404 "$base_url$route"
    check_security_headers
    assert_header Cache-Control 'no-store'
done

if [[ -n ${GANABIVI_TEST_API_PROBE:-} ]]; then
    request 200 "$base_url/health"
    check_security_headers
    assert_header Cache-Control 'no-store'
    bash "$GANABIVI_TEST_API_PROBE" --nginx-probe "$base_url" "$work_dir/cert.pem"
    printf 'Verificación HTTPS con la API de GanaBivi aprobada.\n'
    exit 0
fi

request 200 "$base_url/health" -H 'X-Forwarded-For: 198.51.100.12'
check_security_headers
assert_header Cache-Control 'no-store'
[[ $(<"$work_dir/body") == '/health 127.0.0.1 https 0' ]]
[[ $(rg -ci '^cache-control:' "$work_dir/headers") == 1 ]]

truncate -s 2097152 "$work_dir/upload"
request 200 "$base_url/api/media/archivos" -F "foto=@$work_dir/upload"
read -r route client protocol multipart_size <<<"$(<"$work_dir/body")"
[[ $route == '/api/media/archivos' && $client == 127.0.0.1 && $protocol == https && $multipart_size -gt 2097152 ]]
check_security_headers
assert_header Cache-Control 'no-store'
truncate -s 5308416 "$work_dir/upload"
request 413 "$base_url/api/usuarios/me/foto" -F "foto=@$work_dir/upload"
check_security_headers
truncate -s 12582912 "$work_dir/upload"
request 413 "$base_url/api/media/archivos" -F "foto=@$work_dir/upload"
check_security_headers

printf 'Verificación HTTPS de GanaBivi aprobada.\n'
