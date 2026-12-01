#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }

[[ ${RAILWAY_VOLUME_MOUNT_PATH:-} == /data && ! -L /data ]] &&
    mountpoint -q -- /data || fail "Monta el volumen persistente de GanaBivi en /data."

uid=1654
if [[ $(id -u) == 0 ]]; then
    for dir in /data/media /data/keys /data/provisioning; do
        [[ ! -L $dir ]] || fail "Los directorios persistentes deben ser físicos."
        if [[ ! -e $dir ]]; then
            [[ ${GANABIVI_RAILWAY_PROVISION:-} == import-v1 && ! -e /data/provisioning/volume-id ]] ||
                fail "Falta un directorio persistente de GanaBivi. Verifica o restaura el volumen."
            install -d -m 0700 -o "$uid" -g "$uid" -- "$dir"
        fi
        [[ -d $dir && $(stat -c '%u:%g:%a' -- "$dir") == "$uid:$uid:700" ]] ||
            fail "El directorio persistente requiere propietario 1654:1654 y modo 0700."
    done
    exec setpriv --reuid="$uid" --regid="$uid" --clear-groups --no-new-privs \
        --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- /opt/ganabivi/railway-start
fi
[[ $(id -u) == "$uid" && $(id -g) == "$uid" ]] || fail "Usa el usuario de servicio 1654."
for dir in /data/media /data/keys /data/provisioning; do
    [[ ! -L $dir && -d $dir && -w $dir && $(stat -c '%u:%g:%a' -- "$dir") == "$uid:$uid:700" ]] ||
        fail "Comprueba el propietario y los permisos del volumen de GanaBivi."
done

# Reenviar SIGTERM al importador y esperar su rollback antes de finalizar el contenedor.
dotnet /opt/ganabivi/admin/GanaBivi.Demo.dll railway-startup --dataset /opt/ganabivi/datasets/v1 &
startup=$!
stop() {
    kill -TERM "$startup" 2>/dev/null || true
    wait "$startup" || true
    exit 143
}
trap stop TERM INT
wait "$startup"
trap - TERM INT

unset GANABIVI_RAILWAY_PROVISION GANABIVI_RAILWAY_ADMIN_PASSWORD GANABIVI_RAILWAY_CERTIFICATE_BASE64
cd /opt/ganabivi/api
exec dotnet FarmBovi.Api.dll
