#!/usr/bin/env python3
"""Sonda de QA para dos arranques de la presentación con el mismo estado persistente."""
import hashlib
import json
import os
import ssl
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen


def main():
    if len(sys.argv) != 4 or sys.argv[1] not in ('--nginx-probe', '--railway-probe'):
        raise SystemExit('La sonda se ejecuta mediante test-nginx-ganabivi-pwa.sh.')
    origin, ca = sys.argv[2:]
    if not origin.startswith('https://127.0.0.1:'):
        raise SystemExit('La sonda escribe exclusivamente en QA HTTPS de loopback.')
    workspace = Path(os.environ['GANABIVI_PRESENTATION_QA_DIR'])
    railway = sys.argv[1] == '--railway-probe'
    if not railway:
        config = json.loads((workspace / 'secrets.json').read_text())
        assert config['database'] == 'ganabivi_presentacion_qa'
    state_path = workspace / 'probe-state.json'
    tls = ssl.create_default_context(cafile=ca)
    image = Path(os.environ['GANABIVI_PRESENTATION_QA_IMAGE']).read_bytes()

    def request(route, status, data=None, token=None, mime='application/json', extra_headers=None):
        headers = {'Origin': origin}
        headers.update(extra_headers or {})
        if token:
            headers['Authorization'] = f'Bearer {token}'
        if data is not None:
            headers['Content-Type'] = mime
            if not isinstance(data, bytes):
                data = json.dumps(data).encode()
        req = Request(origin + route, data=data, headers=headers)
        try:
            response = urlopen(req, context=tls, timeout=20)
        except HTTPError as error:
            response = error
        with response:
            if response.status != status:
                raise RuntimeError(f'{route.split("?")[0]} devolvió {response.status}, esperaba {status}')
            raw = response.read()
            parsed = json.loads(raw) if 'json' in response.headers.get('Content-Type', '') else raw
            return parsed, response.headers

    def api(route, status=200, data=None, token=None):
        return request(route, status, data, token)[0]

    def key_hash(response):
        return hashlib.sha256(response['dataKey'].encode()).hexdigest()

    if state_path.exists():
        state = json.loads(state_path.read_text())
        token = state['token']
        animal = api(f'/api/animales/{state["animal"]}', token=token)
        assert animal['arete'] == state['tag'] and animal['idLote'] == state['destination']
        assert animal['versionRegistro'] >= 2
        for file_id in (state['file'], state['capture']):
            assert api(f'/api/media/archivos/{file_id}/contenido', token=token) == image
        assert api(f'/api/media/archivos/{state["baselineFile"]}/contenido', token=token) == image
        if railway:
            request('/api/ranchos', 200, extra_headers={'Cookie': state['authCookie']})
        for field, status in (('file', 400), ('capture', 503)):
            api('/api/boviscale/estimaciones', status, dict(idSolicitud=str(uuid.uuid4()), idAnimal=state['animal'],
                idRancho=state['ranch'], idArchivo=state[field]), token)
        response = api('/api/auth/local-storage-key', data={'envelope': state['envelope']}, token=token)
        assert key_hash(response) == state['dataKeySha256']
        for entity, expected in [('weighings', state['weight']), ('movements', state['movement'])]:
            route = f'/api/sync/cambios?entidad={entity}&idRancho={state["ranch"]}&limite=500'
            next_route = route
            seen = 0
            for _ in range(20):
                page = api(next_route, token=token)
                seen += sum(change['remoteId'] == expected for change in page['cambios'])
                if not page['hayMasPaginas']:
                    break
                next_route = f'{route}&cursorOpaco={quote(page["siguienteCursorOpaco"], safe="")}'
            else:
                raise RuntimeError(f'Pull de {entity} excedió el límite de páginas de QA.')
            assert seen == 1, entity
        print('Reinicio y nuevo despliegue: sesión, clave protegida, UUID, pesaje, movimiento y tres imágenes persistieron.')
        print('BoviScale sin proveedor: FotoPerfil rechazada, captura BoviScale devuelve 503 y pesaje manual conservado.')
        return

    credentials = json.loads((workspace / 'credentials.json').read_text())
    first = None
    assert len(credentials) == 15
    for index, credential in enumerate(credentials):
        login, headers = request('/api/auth/login', 200, dict(credential, idDispositivo=f'presentacion-qa-{index:02d}'))
        cookies = headers.get_all('Set-Cookie', [])
        assert any('secure' in cookie.lower() and 'httponly' in cookie.lower() for cookie in cookies)
        if railway and index == 0:
            assert cookies and all('secure' in cookie.lower() and 'httponly' in cookie.lower()
                                   and 'samesite=lax' in cookie.lower() for cookie in cookies)
            auth_cookie = '; '.join(cookie.split(';', 1)[0] for cookie in cookies)
            request('/api/ranchos', 200, extra_headers={'Cookie': auth_cookie})
            request('/api/auth/local-storage-key', 403, {}, extra_headers={
                'Cookie': auth_cookie, 'Origin': 'https://elsewhere.example'})
            request('/api/auth/local-storage-key', 200, {}, extra_headers={'Cookie': auth_cookie})
        ranches = login['ranchos']
        assert len(ranches) == 2 and all(ranch['rol'] == 'Admin' for ranch in ranches)
        inventory = api('/api/animales', token=login['token'])
        for ranch in ranches:
            assert sum(animal['idRancho'] == ranch['idRancho'] for animal in inventory) == 225
        assert len(inventory) == 450
        if index == 0:
            first = login, inventory
        elif index == 1:
            forbidden = first[1][0]['idAnimal']
            api(f'/api/animales/{forbidden}', 404, token=login['token'])

    login, inventory = first
    token = login['token']
    original = inventory[0]
    ranch = original['idRancho']
    photos = api(f'/api/media/archivos?idAnimal={original["idAnimal"]}', token=token)
    assert len(photos) == 1
    baseline_file = photos[0]['idArchivo']
    assert api(f'/api/media/archivos/{baseline_file}/contenido', token=token) == image
    if railway:
        api(f'/api/media/archivos/{baseline_file}/contenido', 401)
        request('/api/media/archivos', 413, b'x' * (12 * 1024 * 1024 + 1), token,
                'multipart/form-data; boundary=qa-size-check')
    lots = api(f'/api/lotes?idRancho={ranch}', token=token)
    before, destination = (lot['idLote'] for lot in lots[:2])

    today = datetime.now(timezone.utc)
    tag = 'QA-PRESENTACION-' + uuid.uuid4().hex[:10]
    animal_id = str(uuid.uuid4())
    animal = api('/api/animales', 201, dict(idAnimal=animal_id, idRancho=ranch, idLote=before,
                 arete=tag, raza='Angus', sexo='Hembra', fechaIngreso=today.date().isoformat(),
                 estado='Activo', procedencia='PROPIO'), token)
    assert animal['idAnimal'] == animal_id
    weight = str(uuid.uuid4())
    operation = dict(idOperacion=str(uuid.uuid4()), idRegistro=weight, idRancho=ranch,
                     idDispositivo=login['idDispositivo'], entidad='Pesaje', operacion='Crear',
                     payload=dict(idAnimal=animal_id, pesoRealKg=366.5, fuenteBascula='Báscula QA',
                                  responsable='Operación de presentación', fecha=today.isoformat()))
    api('/api/sync/operaciones', 201, operation, token)

    def upload_photo(kind):
        boundary = uuid.uuid4().hex
        fields = {'idRancho': ranch, 'idAnimal': animal_id, 'tipo': kind, 'vistaCaptura': 'Ilustración QA'}
        parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
                 for key, value in fields.items()]
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="archivo"; filename="qa.png"\r\nContent-Type: image/png\r\n\r\n'.encode())
        parts.extend([image, f'\r\n--{boundary}--\r\n'.encode()])
        photo, _ = request('/api/media/archivos', 201, b''.join(parts), token, f'multipart/form-data; boundary={boundary}')
        assert photo['tipo'] == kind
        return photo['idArchivo']

    profile_id = upload_photo('FotoPerfil')
    capture_id = upload_photo('BoviScaleVision')
    movement = api('/api/movimientos-animales', 201, dict(idAnimal=animal_id, idLoteOrigen=before,
                   idLoteDestino=destination, tipo='CambioInterno', fecha=datetime.now(timezone.utc).isoformat(),
                   motivo='Movimiento sintético de persistencia'), token)
    protected = api('/api/auth/local-storage-key', data={}, token=token)
    state = dict(token=token, ranch=ranch, animal=animal_id, tag=tag, destination=destination,
                 weight=weight, movement=movement['idMovimiento'], file=profile_id, capture=capture_id,
                 baselineFile=baseline_file, envelope=protected['envelope'], dataKeySha256=key_hash(protected))
    fd = os.open(state_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'w') as file:
        if railway:
            state['authCookie'] = auth_cookie
        json.dump(state, file)
    print('15 cuentas, permisos y conteos aprobados. Alta, pesaje por Push, fotos privadas y movimiento confirmados.')


if __name__ == '__main__':
    main()
