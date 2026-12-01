#!/usr/bin/env python3
"""Prueba el CLI completo contra un esquema de demostración QA previamente reservado y vacío."""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile


def execute(dll, operation, config, environment):
    return subprocess.run(
        ["dotnet", str(dll), operation, "--local-demo", str(config)],
        env=environment, text=True, capture_output=True, timeout=900, check=False
    )


def must(result, expected_code, message):
    if result.returncode != expected_code or message not in result.stdout + result.stderr:
        raise RuntimeError(f"Resultado inesperado ({result.returncode})\n{result.stdout}{result.stderr}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dll", type=Path)
    parser.add_argument("config", type=Path)
    args = parser.parse_args()
    config = args.config.resolve()
    target = json.loads(config.read_text())
    if target["database"] != "ganabivi_demo_qa":
        parser.error("La prueba de interrupción requiere el esquema dedicado ganabivi_demo_qa.")

    environment = dict(os.environ, GANABIVI_DEMO_MODE="local", ASPNETCORE_ENVIRONMENT="Testing",
                       DOTNET_ENVIRONMENT="Testing")
    must(execute(args.dll, "seed", config, dict(environment, DOTNET_ENVIRONMENT="Production")),
         2, "GANABIVI_DEMO_MODE")
    must(execute(args.dll, "verify", config, environment), 2, "todavía no contiene")
    with tempfile.TemporaryDirectory() as temporary:
        invalid = Path(temporary) / ".ganabivi-demo"
        invalid.mkdir(mode=0o700)
        invalid_config = invalid / "secrets.json"
        invalid_config.touch(mode=0o600)
        invalid_config.write_text(json.dumps(dict(target, hostname="identidad-incorrecta.invalid")))
        must(execute(args.dll, "seed", invalid_config, environment), 2, "identidad del servidor")

    with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as errors:
        with subprocess.Popen(
            ["dotnet", str(args.dll), "seed", "--local-demo", str(config)],
            env=environment, text=True, stdout=subprocess.PIPE, stderr=errors
        ) as interrupted:
            try:
                for line in interrupted.stdout:
                    if line.startswith("Procesado rancho 1/30"):
                        interrupted.send_signal(signal.SIGTERM)
                        break
                if interrupted.wait(timeout=120) != 130:
                    errors.seek(0)
                    raise RuntimeError(f"La interrupción no devolvió 130. {errors.read()}")
            finally:
                if interrupted.poll() is None:
                    interrupted.kill()

    must(execute(args.dll, "verify", config, environment), 2, "todavía no contiene")
    resumed = execute(args.dll, "seed", config, environment)
    must(resumed, 0, "Carga confirmada")
    replay = execute(args.dll, "seed", config, environment)
    must(replay, 0, "Filas y archivos conservados sin escrituras")
    counts_start = "Tabla\tFilas"
    actual = resumed.stdout.split(counts_start)[1].split("Bytes base")[0]
    repeated = replay.stdout.split(counts_start)[1].split("Bytes base")[0]
    if actual != repeated or "Animal\t6750\n" not in actual or "ArchivoMultimedia\t6750\n" not in actual:
        raise RuntimeError("Los conteos de la primera carga y su repetición difieren.")

    photo = next((config.parent / "media").rglob("*.png"))
    original = photo.read_bytes()
    changed = original + b"test"
    try:
        photo.write_bytes(changed)
        must(execute(args.dll, "seed", config, environment), 2, "imagen de demostración fue modificada")
        if photo.read_bytes() != changed:
            raise RuntimeError("La ejecución modificó un archivo en conflicto.")
    finally:
        photo.write_bytes(original)
    must(execute(args.dll, "verify", config, environment), 0, "Demostración íntegra")
    print(resumed.stdout, end="")
    print(f"Repetición: {replay.stdout.split('Segundos: ')[-1].strip()} s")
    print("Aprobado: entorno de producción, identidad incorrecta, SIGTERM, recuperación, idempotencia y multimedia modificada.")


if __name__ == "__main__":
    main()
