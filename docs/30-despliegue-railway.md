# GanaBivi en Railway

Usa [CJ-REYES/FarmBovi](https://github.com/CJ-REYES/FarmBovi) desde `main` y publica el SHA aprobado por Pull Request. `main` ya contiene la preparación persistente de Railway del PR #52 (`0359f8f`); el candidato BoviScale parte de esa versión y conserva su despliegue, sus volúmenes y sus controles. Antes de desplegar, confirma los ocho controles generales y el workflow `GanaBivi Railway` en el mismo candidato aprobado.

## 1. Crear el entorno y MySQL

1. Crea un entorno Railway llamado exactamente `ganabivi-presentacion` con dos servicios, `MySQL` y `GanaBivi`, en la misma región. Reserva el entorno para datos de demostración. Restringe quién puede modificar servicios, dominios, variables, imágenes y volúmenes.
2. Crea `MySQL` con la plantilla de Railway y configura la imagen oficial `mysql:8.0`, la serie utilizada por CI. Monta su volumen en `/var/lib/mysql`. Conserva el volumen y la versión de MySQL en las actualizaciones de GanaBivi.
3. Confirma que `MYSQL_ROOT_PASSWORD` contiene un secreto privado. Antes del primer arranque establece `MYSQL_DATABASE=ganabivi_presentacion`, `MYSQLDATABASE=${{MYSQL_DATABASE}}`, `MYSQLHOST=${{RAILWAY_PRIVATE_DOMAIN}}` y `MYSQLPORT=3306` en el servicio MySQL, o verifica los valores equivalentes de la plantilla. El esquema también se puede crear con el SQL del paso siguiente.
4. Configura el comando de arranque del servicio MySQL como `docker-entrypoint.sh mysqld --log-bin-trust-function-creators=ON`. GanaBivi usa migraciones con triggers y la cuenta que los instala carece de privilegios globales. Esta opción permite crearlos con los permisos del esquema y mantiene el registro binario de MySQL. Conserva la escucha privada de MySQL en IPv4 e IPv6 y el TLS que provisiona su imagen oficial.
5. Revisa **Networking** y deja MySQL en la red privada. Elimina cualquier proxy TCP público que la plantilla haya añadido. Inicia solo MySQL para preparar las cuentas.

[MySQL en Railway](https://docs.railway.com/databases/mysql) · [Red privada](https://docs.railway.com/networking/private-networking/how-it-works) · [MySQL y el log binario de programas almacenados](https://dev.mysql.com/doc/refman/8.0/en/stored-programs-logging.html)

### Cuentas SQL

Abre la consola SSH del servicio MySQL con Railway. Desde el propio contenedor inicia `MYSQL_HISTFILE=/dev/null mysql --protocol=socket -uroot -p` y escribe la contraseña root cuando se solicite. Genera dos contraseñas independientes en tu gestor de secretos. El ejemplo usa valores ficticios. Si eliges contraseñas con comillas, aplica el escape SQL apropiado o usa valores aleatorios en hexadecimal de al menos 32 bytes.

```sql
SELECT VERSION(), @@server_uuid, @@port, @@partial_revokes, @@log_bin_trust_function_creators;

CREATE DATABASE IF NOT EXISTS ganabivi_presentacion
    CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE USER 'ganabivi_presentacion_admin'@'%' IDENTIFIED BY '<ADMIN_PRIVADA>' REQUIRE SSL;
CREATE USER 'ganabivi_presentacion_api'@'%' IDENTIFIED BY '<API_PRIVADA>' REQUIRE SSL;

GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, REFERENCES, INDEX, ALTER, TRIGGER
    ON `ganabivi\_presentacion`.* TO 'ganabivi_presentacion_admin'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE
    ON `ganabivi\_presentacion`.* TO 'ganabivi_presentacion_api'@'%';

SHOW GRANTS FOR 'ganabivi_presentacion_admin'@'%';
SHOW GRANTS FOR 'ganabivi_presentacion_api'@'%';
```

El SQL anterior usa `@@partial_revokes=0`, el valor predeterminado. Con `@@partial_revokes=1`, escribe `ganabivi_presentacion` sin barra invertida en ambos `GRANT`. Cada cuenta debe tener `USAGE` global y exactamente su concesión de esquema. Conserva el UUID de MySQL que muestra la primera consulta. El marcador viaja con el volumen de MySQL y se comprueba en cada arranque. El proceso usa TLS de MySQL y fija la identidad del destino mediante el DNS privado del entorno y `@@server_uuid`.

[SSH de Railway](https://docs.railway.com/cli/ssh) · [Alcance de GRANT en MySQL](https://dev.mysql.com/doc/refman/8.0/en/grant.html)

## 2. Crear el servicio GanaBivi

1. Conecta el repositorio GitHub y elige la rama aprobada. Usa la raíz del repositorio y el archivo `/railway.json`. Mantén desactivados los despliegues automáticos mientras preparas el entorno.
2. Adjunta un volumen de GanaBivi en `/data`. El arranque comprueba el montaje real. El proceso inicial crea los directorios privados como UID 1654, baja a ese usuario y descarta las capacidades de root antes de abrir MySQL. Al arrancar normalmente verifica dueño y permisos sin recrear directorios perdidos.
3. Usa una réplica. El archivo de configuración establece `/health`, un plazo de 900 segundos para el primer aprovisionamiento y hasta tres reinicios tras un fallo. Kestrel escucha en `0.0.0.0:$PORT`. Conserva el puerto inyectado por Railway y apunta el dominio a ese puerto si el panel solicita un destino. El volumen está disponible en Start. Deja vacío el comando Pre-deploy.
4. Genera un dominio HTTPS en **GanaBivi → Settings → Networking → Public Networking → Generate Domain**. Usa un único dominio público canónico. Para un dominio propio, usa el nombre exacto tanto en `Railway__PublicHost` como en `Cors__AllowedOrigins__0`. El navegador, la PWA, el Service Worker y la API compartirán origen.

Railway termina TLS y reemplaza las cabeceras `X-Forwarded-Proto`, `X-Forwarded-Host` y `X-Real-IP` del ingreso HTTP público. El perfil `DedicatedHttpEdge` exige el dominio configurado y un único valor válido en cada cabecera. La red privada del entorno sirve de límite de confianza. Conserva en ella solo los dos servicios documentados y evita habilitar un proxy TCP u otra entrada directa a Kestrel. El arranque se detiene si Railway declara un proxy TCP para GanaBivi. Una petición desde otro servicio privado puede fabricar cabeceras si se amplía ese límite. Railway no publica IPs estables ni ofrece una cabecera firmada para identificar el borde. La sonda HTTP de Railway puede usar solo `GET` o `HEAD /health` con `Host: healthcheck.railway.app`. La aplicación conserva HSTS, CSP, las cookies Secure/HttpOnly/SameSite, la protección de origen para CSRF y los límites multipart de la API. El patrón Linux convencional sigue en el [procedimiento de presentación persistente](29-presentacion-persistente.md).

[Dockerfile](https://docs.railway.com/builds/dockerfiles) · [Config as Code](https://docs.railway.com/config-as-code) · [Montaje y permisos](https://docs.railway.com/volumes) · [Healthchecks](https://docs.railway.com/deployments/healthchecks) · [HTTP público](https://docs.railway.com/networking/public-networking/specs-and-limits) · [Contrato de confianza en Railway Central Station](https://station.railway.com/questions/railway-https-ingress-stable-proxy-cidr-a5975383)

## 3. Variables y secretos

Carga la [plantilla de variables](../deploy/ganabivi-railway.env.example) en el servicio GanaBivi. Railway resuelve `${{MySQL.MYSQLHOST}}` y `${{MySQL.MYSQLPORT}}` si el servicio se llama `MySQL`. En el servicio GanaBivi, `${{RAILWAY_PUBLIC_DOMAIN}}` corresponde al dominio generado de ese servicio. La variable `RAILWAY_VOLUME_MOUNT_PATH` la inyecta el montaje. Conserva `ASPNETCORE_ENVIRONMENT=Production` y `RAILWAY_RUN_UID=0` para la inicialización de permisos del volumen.

| Variable | Valor |
| --- | --- |
| `Railway__Ingress` | `DedicatedHttpEdge` en la topología anterior |
| `Railway__PublicHost` | Nombre de dominio exacto, sin protocolo ni puerto |
| `Railway__MySqlServerUuid` | UUID consultado por SSH en el servicio MySQL |
| `MYSQLHOST`, `MYSQLPORT` | Host `.railway.internal` y puerto privado de MySQL |
| `MYSQLDATABASE`, `MYSQLUSER`, `MYSQLPASSWORD` | `ganabivi_presentacion`, `ganabivi_presentacion_api` y su contraseña |
| `ConnectionStrings__GanaBivi` | Alternativa opcional a usuario y contraseña separados. Debe apuntar al mismo host, puerto, esquema y cuenta de API. El programa construye la cadena con `MySqlConnectionStringBuilder` y exige TLS en ambos casos |
| `Jwt__SigningKey`, `Jwt__Issuer`, `Jwt__Audience` | Clave aleatoria persistente de al menos 32 bytes, emisor y audiencia del ejemplo |
| `Jwt__RequireSecureCookie`, `Jwt__CookieSameSite` | `true` y `Lax` |
| `Cors__AllowedOrigins__0`, `Cors__AllowLocalNetworkOrigins` | `https://<dominio-exacto>` y `false` |
| `MediaStorage__PrivateRootPath` | `/data/media` |
| `LocalStorage__KeyRingPath` | `/data/keys` |
| `LocalStorage__KeyEncryptionCertificatePath` | `/data/provisioning/protection.pfx` |
| `LocalStorage__KeyEncryptionCertificatePassword` | Contraseña persistente del PKCS#12 |
| `GANABIVI_RAILWAY_PROVISION` | `import-v1` solo durante la primera carga autorizada |
| `GANABIVI_RAILWAY_ADMIN_PASSWORD` | Contraseña administrativa temporal para la primera carga o una migración autorizada |
| `GANABIVI_RAILWAY_CERTIFICATE_BASE64` | PKCS#12 codificado en una sola línea para su primera instalación |
| `BoviScale__BaseUrl` | `https://boviscale-api-production.up.railway.app` al habilitar el proveedor |
| `BoviScale__AnalyzeEndpoint`, `BoviScale__ApiContract` | `/api/predict` y `boviscale-ia` |
| `BoviScale__ApiKeyHeaderName`, `BoviScale__ApiKeyScheme` | `Authorization` y `Bearer` |
| `BoviScale__ApiKey` | Token aleatorio privado de al menos 32 caracteres, solo como secreto Railway |
| `BoviScale__TimeoutSeconds` | `60` segundos para el servicio de inferencia |
| `BoviScale__MinValidWeightKg`, `BoviScale__MaxValidWeightKg` | Límites plausibles `15` y `2000` kg |
| `BoviScale__AllowedWeightUnit`, `BoviScale__ImageTransportFormat` | `kg` y `base64` |

Guarda los valores sensibles en el gestor del operador y en variables privadas o selladas de Railway. La compilación consume dependencias bloqueadas. Mantén los secretos de la API fuera de variables `VITE_`, del repositorio, de los logs y de la imagen. [Variables y referencias en Railway](https://docs.railway.com/variables)

### Certificado y claves

Genera la clave JWT con un gestor o con `openssl rand -hex 48`. Genera un certificado RSA de Data Protection separado del certificado HTTPS de Railway. Ejecuta estos comandos en una terminal privada desde un directorio que tú controles y elige una contraseña PKCS#12 cuando OpenSSL la solicite.

```bash
umask 077
openssl req -x509 -newkey rsa:3072 -nodes -days 3650 \
  -subj /CN=GanaBivi-DataProtection -keyout protection.key -out protection.crt
openssl pkcs12 -export -inkey protection.key -in protection.crt -out protection.pfx
openssl base64 -A -in protection.pfx -out protection.base64
```

Añade el contenido de `protection.base64` a la variable temporal y la contraseña a la variable persistente. Guarda el PKCS#12 cifrado en tu custodia privada y elimina las copias temporales después. Conserva el certificado, su contraseña, la clave JWT y el anillo del volumen entre publicaciones. El arranque puede comprobar que el anillo abre la identidad protegida del volumen. Cambiar el dominio afecta el almacenamiento local y las credenciales WebAuthn vinculadas al origen.

## 4. Primer arranque y aceptación

1. Confirma que el esquema está vacío y que están adjuntos los dos volúmenes. Carga las tres variables temporales y aplica los cambios pendientes. Despliega manualmente el SHA aprobado para GanaBivi.
2. Espera la validación de destino, las migraciones y la confirmación final. Los logs muestran tablas y conteos, nunca contraseñas. El arranque usa un bloqueo local y otro SQL. El manifiesto y los datos se confirman en la misma transacción. Un intento interrumpido permite repetir la misma carga con los mismos volúmenes y credenciales. Los archivos ya preparados se verifican por su huella y se reutilizan. Si el esquema tiene datos sin manifiesto o si falta un volumen correspondiente, examina los respaldos antes de reintentar.
3. Verifica que el despliegue marca `/health` saludable y que `https://<dominio>/health` devuelve HTTP 200 `Healthy`. Revisa el certificado público, la redirección GET desde HTTP, HSTS, CSP, y que `/manifest.webmanifest` y `/sw.js` se sirvan por HTTPS. Verifica que una foto privada requiera sesión y una mutación autenticada por cookie con un origen ajeno reciba 403.
4. Recupera el archivo de credenciales con el CLI enlazado al proyecto y al entorno correctos.

```bash
umask 077
railway ssh --service GanaBivi --environment ganabivi-presentacion -- \
  cat /data/provisioning/credentials.json > credentials.json
```

5. Verifica por canal privado las cuentas `productor01@example.test` a `productor15@example.test`. Cada cuenta debe iniciar sesión, ver dos ranchos propios de 225 bovinos y acceder a su panel y expedientes. Comprueba el rechazo de un expediente de otro productor. Distribuye cada acceso individualmente. Tras guardar la custodia autorizada, puedes retirar `credentials.json` del volumen con SSH. Las contraseñas después de cualquier cambio de usuario se administran por los flujos de cuenta, ya que el archivo corresponde a las contraseñas iniciales.
6. Retira `GANABIVI_RAILWAY_PROVISION`, `GANABIVI_RAILWAY_ADMIN_PASSWORD` y `GANABIVI_RAILWAY_CERTIFICATE_BASE64`. Por SSH en MySQL, ejecuta `ALTER USER 'ganabivi_presentacion_admin'@'%' ACCOUNT LOCK;` para dejar la cuenta fuera de operación ordinaria. Conserva esa identidad y sus permisos como definidor de los triggers. Aplica las variables y verifica otra vez la salud y el acceso con la cuenta de API.
7. Instala la PWA desde Chrome en Android y desde Safari en iOS con «Añadir a pantalla de inicio». Inicia sesión y habilita el desbloqueo local de prueba. Abre un rancho y un expediente, verifica cámara y selector, registra un pesaje y una foto en modo avión y vuelve a abrir la PWA. Al reconectar, confirma el vaciado de Outbox y comprueba el expediente desde otro dispositivo autorizado.
8. Reinicia GanaBivi y vuelve a publicar el mismo artefacto o un candidato compatible usando ambos volúmenes existentes. Verifica salud, login, los registros anteriores y nuevos y la apertura del almacenamiento protegido. Conserva los UUID de prueba para descartar duplicaciones. [Aceptación física de la PWA](28-pwa-first-instalacion-y-despliegue-https.md)

### Conteos de la carga inicial

Dataset v1 en `demo/datasets/v1`. Semilla `20261201`, fecha `2026-12-01` y SHA-256 del manifiesto `6d2906d9c0d634716cd47ff6081ecedc4ff4f7ee57370e448dbd0ac1454ad2cc`. El importador valida contenido, llaves, relaciones, historial, hashes y medios, y reconstruye los cambios para Pull.

| Entidad | Filas | Entidad | Filas |
| --- | ---: | --- | ---: |
| Usuario | 15 | MovimientoAnimal | 9.810 |
| Rancho | 30 | EventoSanitario | 6.750 |
| UsuarioRancho | 30 | Tratamiento | 563 |
| Lote | 90 | EventoReproductivo | 360 |
| Potrero | 90 | GenealogiaAnimal | 180 |
| Animal activo | 6.750 | Recordatorio | 1.800 |
| Pesaje | 30.457 | ArchivoMultimedia | 6.750 |
| Alimentacion | 945 | **Total de 15 entidades** | **64.620** |

Para cotejar el estado inicial en MySQL, entra por SSH al servicio y usa el cliente SQL con el esquema de presentación. Ejecuta estas consultas antes de las escrituras de aceptación.

```sql
USE ganabivi_presentacion;
SELECT COUNT(*) FROM Usuario WHERE Estado = 'Activo';
SELECT COUNT(*) FROM Rancho WHERE Estado = 'Activo' AND EliminadoEn IS NULL;
SELECT COUNT(*) FROM Animal WHERE Estado = 'Activo' AND EliminadoEn IS NULL;
SELECT IdRancho, COUNT(*) FROM Animal WHERE Estado = 'Activo' AND EliminadoEn IS NULL GROUP BY IdRancho;
SELECT DatasetVersion, SourceSha, Digest FROM __GanaBiviPresentation WHERE Id = 1;
```

## 5. Publicaciones, respaldos y restauración

- Antes de publicar, registra el nuevo SHA y el historial de migraciones. Revisa [GitHub Actions](https://github.com/CJ-REYES/FarmBovi/actions) para ese SHA y conserva los dos volúmenes, el dominio y los secretos persistentes. Puedes activar **Wait for CI** para la rama integrada. El montaje de una sola réplica puede causar una interrupción breve durante la publicación.
- Antes de una migración futura, pausa las escrituras mediante una ventana de mantenimiento. Toma el respaldo coordinado descrito abajo. Desbloquea la cuenta administrativa, configura temporalmente `GANABIVI_RAILWAY_PROVISION=migrate` y `GANABIVI_RAILWAY_ADMIN_PASSWORD`, y usa el artefacto nuevo. El arranque coteja el manifiesto y el volumen antes de migrar. Tras recibir salud, retira las dos variables, vuelve a bloquear la cuenta y verifica el arranque ordinario.
- Para respaldar, usa **Remove** en el menú de la publicación activa de GanaBivi durante una ventana controlada. Conserva el servicio y su volumen. Verifica que ya no recibe escrituras. En **Backups** toma una instantánea de cada volumen y guarda los dos identificadores, la hora, el SHA y el UUID de MySQL como un único punto de recuperación. Custodia de forma separada la configuración y los secretos cifrados necesarios. Para una copia SQL complementaria usa `mysqldump --single-transaction --triggers --no-tablespaces` de MySQL 8 desde el servicio privado. Conserva el historial EF, el manifiesto y los definidores de los triggers.
- Para restaurar, conserva los volúmenes previos y selecciona el par correspondiente a la misma ventana en **Backups**. Aplica primero la restauración de MySQL, confirma el UUID, y luego adjunta el volumen de la aplicación en `/data`. Conserva las variables, la cuenta definidora y la versión compatible del artefacto. Usa el arranque ordinario, con el aprovisionamiento desactivado. Comprueba conteos, sesiones, expedientes, imágenes y desbloqueo protegido. Para revertir solo el código, el SHA anterior debe ser compatible con el historial de migraciones instalado.

[Acciones sobre publicaciones](https://docs.railway.com/deployments/deployment-actions) · [Política y restauración de backups](https://docs.railway.com/volumes/backups) · [Despliegues GitHub y Wait for CI](https://docs.railway.com/deployments/github-autodeploys)

La migración `TrackCattleProfileSelection` añade una columna opcional a `ArchivoMultimedia`. El procedimiento `migrate` conserva el manifiesto y los archivos del volumen actual. Para un entorno nuevo, el importador admite el dataset v1 publicado con su huella original y esta migración aditiva. Las fotos importadas conservan el orden histórico hasta que se seleccione un perfil.

## 6. Diagnóstico y BoviScale Vision

| Síntoma | Comprobación |
| --- | --- |
| No monta `/data` o fallan los permisos | Adjunta el volumen original. Verifica la ruta, el UID/GID 1654 y los modos privados 0700 para directorios y 0600 para el certificado. |
| MySQL no responde | Verifica que esté arrancado en el mismo entorno, el nombre `.railway.internal`, el puerto y el TLS del motor. Comprueba que el esquema y el UUID correspondan al volumen esperado. |
| Concesiones rechazadas | Revisa `SHOW GRANTS`, `@@partial_revokes`, el alcance literal y la cuenta `@'%'`. Verifica que se conservaron las dos identidades documentadas. |
| Falla la creación de triggers | Comprueba `@@log_bin_trust_function_creators=1` y el arranque de MySQL con su entrypoint. Mantén la cuenta definidora para operar con la cuenta de API. |
| Manifiesto o clave no recuperables | Recupera el par de volúmenes correcto y el certificado original, su contraseña y el anillo del mismo punto de restauración. |
| Dominio responde 400 o falla el login | Revisa el dominio canónico, el único origen HTTPS, el puerto dinámico y que el tráfico llegue por el borde HTTP público de Railway. |
| La primera carga no termina | Revisa tiempo, cuotas y logs de MySQL. Si se interrumpió, repite el aprovisionamiento con los mismos volúmenes. Si encuentra datos incompatibles o un historial parcial, mantén el despliegue detenido y revisa el respaldo y la fase de migración. |
| BoviScale devuelve 503 o 502 | Con `BOVISCALE_PROVIDER_NOT_CONFIGURED`, revisa los ajustes del perfil. Con `BOVISCALE_UPSTREAM_AUTH_FAILED`, comprueba que el Bearer coincida con el secreto del proveedor. La cola detiene ambos errores y conserva la sesión del productor. Las caídas temporales del servicio admiten reintento automático. |
| BoviScale devuelve 413 | La API admite JPEG, PNG y WebP de hasta 8 MiB y 50 megapíxeles por fotografía. El backend rechaza archivos más grandes antes de llamar al modelo y no reintenta un HTTP 413. |
| BoviScale excede el tiempo de espera | El backend publica el plazo del navegador en `GET /api/boviscale/capabilities`. En IA, los valores por defecto son 60 s para el proveedor y 75 s para el navegador. En legado son 25 s y 40 s. Si se amplía el plazo del proveedor legado a 120 s, el navegador espera 135 s. [Especificaciones de red pública de Railway](https://docs.railway.com/networking/public-networking/specs-and-limits) |

El workflow `GanaBivi Railway` construye y prueba la imagen en Docker, con un MySQL separado, volúmenes y un borde TLS de ensayo. La aceptación en Railway debe realizarse sobre el entorno y el dominio reales.
