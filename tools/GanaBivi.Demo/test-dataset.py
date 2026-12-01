#!/usr/bin/env python3
"""Validación del dataset v1 y recuperación del importador en una presentación de QA vacía."""
import argparse
import gzip
import hashlib
import json
import os
import shutil
import signal
import subprocess
import tempfile
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dll', type=Path)
    parser.add_argument('dataset', type=Path)
    parser.add_argument('configuration', type=Path)
    args = parser.parse_args()
    if json.loads(args.configuration.read_text())['database'] != 'ganabivi_presentacion_qa':
        parser.error('La prueba requiere el esquema separado ganabivi_presentacion_qa vacío.')

    cli = ['dotnet', str(args.dll.resolve())]
    environment = dict(os.environ, GANABIVI_PRESENTATION_MODE='import',
                       ASPNETCORE_ENVIRONMENT='Production', DOTNET_ENVIRONMENT='Production')

    def run(command, code=0, expected=None, env=environment):
        result = subprocess.run(cli + command, env=env, text=True, capture_output=True, timeout=600)
        if result.returncode != code or (expected and expected not in result.stdout + result.stderr):
            raise RuntimeError(f'Código inesperado {result.returncode}\n{result.stdout}{result.stderr}')
        return result.stdout

    directory = args.dataset.resolve()
    app = ['import', '--presentation', str(args.configuration.resolve()), '--dataset', str(directory)]
    verify = ['verify-dataset', '--dataset']
    run(verify + [str(directory)], expected='15 entidades')
    run(app, 2, 'GANABIVI_PRESENTATION_MODE', dict(environment, ASPNETCORE_ENVIRONMENT='Testing'))

    with tempfile.TemporaryDirectory() as temporary:
        altered = Path(temporary) / 'altered'
        shutil.copytree(directory, altered)
        media = altered / 'ilustracion-demostracion.png'
        media.write_bytes(media.read_bytes() + b'changed')
        run(verify + [str(altered)], 2, 'recurso autorizado')
        shutil.copyfile(directory / media.name, media)
        section = altered / 'Usuario.jsonl.gz'
        rows = gzip.decompress(section.read_bytes()).decode().splitlines()
        injected = json.loads(rows[0])
        injected['contrasena'] = 'Campo no permitido en el formato público'
        rows[0] = json.dumps(injected, separators=(',', ':'))
        content = ('\n'.join(rows) + '\n').encode()
        section.write_bytes(gzip.compress(content, mtime=0))
        manifest_path = altered / 'manifest.json'
        manifest = json.loads(manifest_path.read_text())
        manifest['entities']['Usuario'].update(
            sha256=hashlib.sha256(section.read_bytes()).hexdigest(),
            dataSha256=hashlib.sha256(content).hexdigest())
        manifest_path.write_text(json.dumps(manifest))
        run(verify + [str(altered)], 1, 'JsonException')

    # El primer proceso alcanza la preparación de los archivos físicos antes de confirmar SQL.
    with tempfile.TemporaryFile(mode='w+', encoding='utf-8') as errors:
        with subprocess.Popen(cli + app, env=environment, text=True,
                              stdout=subprocess.PIPE, stderr=errors) as interrupted:
            try:
                for line in interrupted.stdout:
                    if line.startswith('ArchivoMultimedia: 6750'):
                        interrupted.send_signal(signal.SIGTERM)
                        break
                if interrupted.wait(timeout=90) != 130:
                    errors.seek(0)
                    raise RuntimeError(f'SIGTERM no revirtió el intento. {errors.read()}')
            finally:
                if interrupted.poll() is None:
                    interrupted.kill()

    print(run(app, expected='Importación v1 confirmada'), end='')
    print(run(app, expected='sin escrituras'), end='')
    print('Controles aprobados: entorno, recurso alterado, campo secreto, interrupción, recuperación e idempotencia.')


if __name__ == '__main__':
    main()
