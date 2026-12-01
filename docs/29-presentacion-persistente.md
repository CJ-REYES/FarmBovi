# Presentación persistente de GanaBivi

La instancia de presentación usa un dominio HTTPS y una base MySQL o MariaDB dedicados a datos ficticios. El frontend React y la API ASP.NET Core se sirven bajo el mismo origen. El artefacto contiene el build PWA, la publicación Release y el dataset versionado. Utiliza esta secuencia con un servidor y dominio autorizados.

## Preparar el artefacto

Desde la raíz del repositorio, con .NET 10 y Node compatible con `FrontEnd/package.json`, indica el SHA completo aprobado para la presentación. El comando exporta los archivos de ese commit, verifica los resultados y escribe sus huellas.

```bash
deploy/package-presentation.sh "$SHA_APROBADO" artifacts/ganabivi-presentacion-release
cd artifacts/ganabivi-presentacion-release
sha256sum -c SHA256SUMS
```

`backend/` y `pwa/` forman una sola versión. `admin/` y `datasets/` se reservan para administración. Conserva `SOURCE_SHA` con el registro de instalación.

## Exportar la base local autorizada

El dataset publicado ya contiene los datos de negocio de la base original. Para repetir la exportación oficial, usa un directorio destino nuevo y el SHA documentado en el informe de la base.

```bash
GANABIVI_DEMO_MODE=local dotnet tools/GanaBivi.Demo/bin/Release/net10.0/GanaBivi.Demo.dll \
  export --local-demo /ruta/privada/.ganabivi-demo/secrets.json \
  --dataset /ruta/publicable/v1 --source-sha 572a8838bb80e93ec799d33fc6aed2caae05cf6d
```

La exportación usa una transacción de solo lectura en aislamiento repetible. Requiere la huella de la carga sintética autorizada. Si hay cambios posteriores, deja intacta la base y muestra los conteos. Revisa y autoriza expresamente cualquier conjunto ampliado antes de publicarlo.

## Aprovisionar una instancia nueva

1. En un motor local accesible solo por loopback o red privada, crea un esquema vacío `ganabivi_presentacion` o `ganabivi_presentacion_<sufijo>` con `utf8mb4` e InnoDB. El comando administrativo exige loopback. Crea un usuario administrativo dedicado con el nombre exacto del esquema y host `127.0.0.1`. Concede `USAGE` global y privilegios exclusivamente sobre ese esquema, sin capacidad de delegación. Escapa cada guion bajo en la concesión SQL para que el alcance sea literal, según la configuración del motor. Crea otra cuenta SQL para la API con `SELECT`, `INSERT`, `UPDATE` y `DELETE` en ese esquema.
2. Como operador de aprovisionamiento, crea un directorio físico `.ganabivi-presentacion` con permisos `0700`. Copia el formato de [configuración de ejemplo](../tools/GanaBivi.Demo/config.example.json) a `secrets.json` con permisos `0600`. Completa la identidad del esquema, usuario administrativo, contraseña, host devuelto por `@@hostname` y puerto. Conserva la semilla y la fecha del manifiesto.
3. Ejecuta el importador con la API detenida. El importador valida los hashes, aplica las migraciones, prepara los medios y confirma las filas en una sola transacción. Crea `credentials.json` con permisos `0600` en el directorio privado. Entrega accesos individuales por un canal privado.
4. Antes del primer arranque, transfiere `.ganabivi-presentacion/media` a `/var/lib/ganabivi-presentacion/media` preservando su estructura. Haz la copia en un directorio nuevo, comprueba los conteos y renómbralo atómicamente al destino. La cuenta del servicio solo necesita acceso a los medios operativos y al anillo. Conserva `secrets.json` y `credentials.json` bajo custodia del operador.
5. Instala el SDK o runtime ASP.NET Core .NET 10, un servicio MariaDB o MySQL persistente, Nginx y un certificado público vigente para el dominio autorizado. Gestiona su renovación mediante el proveedor de TLS. Conserva el material de Data Protection en un directorio persistente con permisos privados de la cuenta de servicio. Configura un certificado PKCS#12 separado para cifrar el anillo y mantén acceso al certificado anterior mientras existan datos que lo necesiten.

```bash
GANABIVI_PRESENTATION_MODE=import ASPNETCORE_ENVIRONMENT=Production DOTNET_ENVIRONMENT=Production \
  dotnet admin/GanaBivi.Demo.dll import --presentation /ruta/privada/.ganabivi-presentacion/secrets.json \
  --dataset datasets/v1
```

La instalación registra versión y SHA del dataset junto con la huella del manifiesto. Un intento interrumpido revierte SQL. La repetición recupera los archivos preparados cuando sus huellas coinciden. Una vez instalado, el mismo comando confirma la identidad de la carga y deja intactos el inventario, las fotos y las operaciones incorporadas después. Si el destino contiene filas antes de la primera importación, el comando se detiene.

## Configurar el servicio HTTPS

Instala el archivo `deploy/ganabivi-presentacion.service` en el directorio de unidades de systemd y crea la cuenta de servicio `ganabivi`. Prepara `/etc/ganabivi/presentacion.env` con permisos `0600` a partir del ejemplo. Configura la cadena de runtime, una clave JWT privada aleatoria de al menos 32 bytes, el origen permitido completo y el certificado de cifrado del anillo. La clave de firma, el certificado y el anillo se conservan entre despliegues. La configuración de BoviScale queda vacía hasta contar con contrato y acceso autorizados. El pesaje manual permanece disponible.

Organiza las versiones en `/opt/ganabivi-presentacion/releases/<SHA>` y apunta `/opt/ganabivi-presentacion/current` a la versión activa. Para Nginx, usa [la plantilla existente](../deploy/nginx-ganabivi-pwa.conf), sustituye el dominio y las rutas del certificado por los valores autorizados y enlaza `/var/www/ganabivi/dist` a `/opt/ganabivi-presentacion/current/pwa`. La API escucha en `127.0.0.1:5080`. Los medios, el anillo y la base de datos viven fuera del árbol de versiones.

Valida el proxy con `nginx -t`. Verifica que systemd y Nginx estén habilitados para iniciar tras el reinicio del servidor. Comprueba `/health` por HTTPS, la cadena de confianza, el manifiesto, `/sw.js`, la CSP, la redirección de HTTP y que las imágenes privadas exijan autorización. Conserva logs operativos con acceso restringido y evita el registro de cabeceras de autenticación, cuerpos de login y secretos del proveedor. Registra las operaciones de presentación exclusivamente con información ficticia.

## Actualizar, respaldar y restaurar

Antes de una actualización, detén las escrituras y toma una copia consistente del motor, los medios y la configuración. Usa `mariadb-dump --single-transaction --triggers` con MariaDB y la utilidad de la versión operativa de MySQL para ese motor. Conserva el historial EF y la identidad lógica de las rutas. Incluye de forma protegida el anillo, el PKCS#12 y las claves necesarias para conservar las sesiones y recuperar el cifrado. Cifra cada flujo antes de guardarlo, aplica permisos `0600` y verifica un manifiesto SHA-256. Custodia la clave de recuperación por separado.

Prueba el respaldo en una instancia aislada con el mismo tipo de motor, las cuentas y los permisos necesarios. Coteja historial EF, conteos, identificadores, archivos y la recuperación de un sobre protegido. Mantén un respaldo externo autorizado cuando exista infraestructura de custodia.

Antes de cambiar el enlace `current`, ejecuta `FarmBovi.Api.dll --preflight-ear-tags` y `--migrate-database` con la cuenta administrativa. Valida el nuevo artefacto, conmuta el enlace de forma atómica y reinicia la API. Comprueba salud, login, un expediente, una foto y un movimiento anterior a la actualización. El arranque ordinario en Production usa el esquema ya instalado.

Para rollback, vuelve a la publicación previa cuando su esquema sea compatible con la migración aplicada. Si exige restauración, prepara y coteja el respaldo en otra instancia antes de cambiar destino. Conserva la última base y los medios hasta verificar la recuperación.

## Verificar PWA y preparar la promoción

Sobre el dominio HTTPS final, comprueba registro con datos ficticios, login, selección de rancho y 225 bovinos por rancho, imágenes, reportes e instalación. Instala desde Chrome en Android y desde Safari, opción «Añadir a pantalla de inicio», en iPhone. Comprueba cámara y selector, desbloqueo offline mediante PIN y WebAuthn compatible, alta o pesaje, movimiento, sincronización desde otro dispositivo y actualización del Service Worker con operaciones pendientes. Repite el acceso después de reiniciar y desplegar otra vez. Registra el dispositivo, navegador, operación e identificadores de prueba. [Aceptación PWA y perfiles físicos](28-pwa-first-instalacion-y-despliegue-https.md)

El PR #33 integró el candidato original. Para integrar la carga versionada y el despliegue, verifica los checks del SHA exacto del PR de seguimiento, revisión humana, conversaciones resueltas, protección efectiva y base actualizada. Solicita la autorización final del propietario antes de fusionar hacia `develop`. Una vez integrado y verificado `develop`, abre un PR hacia `main` con el diff de promoción, migraciones, dataset, SHA, artefactos y pruebas. La regla de historial lineal de `main` exige una estrategia de promoción compatible. Crea la referencia de versión y asocia el artefacto del SHA efectivamente liberado tras su aprobación.
