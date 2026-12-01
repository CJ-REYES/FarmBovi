# Dataset de demostración de GanaBivi

[v1](v1/manifest.json) conserva la instantánea de negocio tomada de `ganabivi_demo`, con semilla `20261201`, fecha de referencia `2026-12-01` y fuente `572a8838bb80e93ec799d33fc6aed2caae05cf6d`. El manifiesto enumera las 19 migraciones, los conteos y dos huellas por entidad. `sha256` verifica el archivo comprimido y `dataSha256` verifica el NDJSON UTF-8 con un salto LF por registro. Se mantienen los UUID, los aretes de texto y las relaciones.

Los 6.750 metadatos multimedia apuntan por hash a una única ilustración original de GanaBivi. El propietario autorizó su redistribución con el dataset. La ilustración es genérica. Cada asociación sigue identificada con su UUID y su documentación de captura.

Las cuentas tienen solo datos de negocio ficticios. El paquete excluye contraseñas, hashes de autenticación, configuración privada de usuarios, sesiones, eventos técnicos y claves. El importador genera credenciales privadas y reconstruye los registros de Pull mediante el contexto de datos oficial.

```bash
dotnet tools/GanaBivi.Demo/bin/Release/net10.0/GanaBivi.Demo.dll verify-dataset --dataset demo/datasets/v1
```

[Exportación, importación administrativa y operación de la presentación](../../docs/29-presentacion-persistente.md)
