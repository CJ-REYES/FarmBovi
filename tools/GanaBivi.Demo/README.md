# Demostración local de GanaBivi

El comando carga 15 productores, 30 ranchos independientes, 90 lotes y 6.750 bovinos activos. Cada rancho tiene tres potreros y tres lotes con 50, 75 y 100 bovinos. Cada usuario administra 450 bovinos. Los expedientes incorporan movimientos aplicados, pesajes manuales de báscula, raciones por lote e individuales, sanidad, tratamientos ficticios, recordatorios, reproducción, genealogía y una ilustración de perfil. La imagen original incluida en este directorio es un recurso genérico para pruebas. Cada expediente recibe su propio archivo privado.

## Preparar el destino

1. Usa MySQL o MariaDB en una instancia local enlazada a `127.0.0.1`. Reserva un esquema vacío `ganabivi_demo` o `ganabivi_demo_<sufijo>`, con `utf8mb4` y tablas InnoDB. Crea la cuenta del mismo nombre para `127.0.0.1`, con una contraseña exclusiva. Concede `ALL PRIVILEGES` sobre el esquema exacto, sin opción de delegación. Escapa cada guion bajo en el patrón del permiso de base. En una instancia local de pruebas con el tratamiento habitual de comodines SQL, la cláusula correspondiente es `ON \`ganabivi\_demo\`.*`. La cuenta conserva `USAGE` a nivel global.
2. Consulta `SELECT DATABASE(), @@hostname, @@port, VERSION(), CURRENT_USER();` con esa cuenta. Usa el nombre de host devuelto por el servidor y el puerto real de la instancia, junto con el nombre del esquema y la cuenta.
3. En un sistema con permisos POSIX, crea un directorio físico `.ganabivi-demo` con permisos `0700`. Copia [config.example.json](config.example.json) a `secrets.json` en ese directorio, con permisos `0600`. Completa la identidad y contraseña local. La semilla es un entero y la fecha de referencia va en formato ISO `AAAA-MM-DD` hasta el día actual en UTC. Usa un directorio dedicado por esquema.

Ejecuta los siguientes comandos con .NET 10 desde la raíz del repositorio.

```bash
dotnet restore tools/GanaBivi.Demo --locked-mode
dotnet build tools/GanaBivi.Demo -c Release --no-restore -warnaserror
GANABIVI_DEMO_MODE=local dotnet tools/GanaBivi.Demo/bin/Release/net10.0/GanaBivi.Demo.dll \
  seed --local-demo /ruta/privada/.ganabivi-demo/secrets.json
```

`seed` verifica el entorno, la identidad SQL y los permisos, comprueba que el esquema esté vacío y aplica la secuencia de migración oficial. Procesa ranchos y expedientes por lotes dentro de una única transacción de datos. Si la ejecución se detiene, la transacción se revierte. El siguiente intento reutiliza las credenciales y las imágenes ya preparadas con la misma configuración después de verificar su integridad. Conserva la base, las claves, los medios y las credenciales en almacenamiento local privado.

Una ejecución posterior con igual configuración compara la huella de las tablas e imágenes y conserva los datos. `verify --local-demo <ruta>` requiere que la carga ya esté confirmada y comprueba los mismos datos. Una edición o un registro de negocio adicional produce un conflicto conservando el estado existente. Las sesiones ordinarias del navegador pueden crecer entre verificaciones. Las fechas de negocio y los UUID de origen son deterministas. Los hashes de contraseña, las marcas de auditoría y los identificadores técnicos de las envolturas de sincronización se generan mediante los mecanismos normales de la aplicación.

## Abrir la aplicación

Ejecuta la API con `ASPNETCORE_ENVIRONMENT=Testing`, un puerto local y una configuración separada. Usa `ConnectionStrings__GanaBivi` para el esquema reservado, `MediaStorage__PrivateRootPath` para el subdirectorio `media` de ese espacio y `LocalStorage__KeyRingPath` para un anillo local dedicado. Configura una clave local de firma JWT y activa el origen correspondiente si sirves Vite por separado. Mantén vacías las opciones `BoviScale__BaseUrl` y `BoviScale__ApiKey`. La API de demostración puede servir el build de la PWA desde `wwwroot` en el mismo origen.

Consulta el archivo `credentials.json` del directorio privado con un editor local. Contiene las 15 cuentas ficticias `productor01@example.test` a `productor15@example.test`. Mantén los permisos `0600`. Los cambios de contraseña o de datos de negocio de una cuenta de prueba provocan un conflicto al reintentar la carga inicial.

## Prueba de recuperación

Aprovisiona otro esquema vacío y otra cuenta exclusiva `ganabivi_demo_qa` siguiendo el mismo procedimiento. Usa un directorio privado distinto. Ejecuta la prueba desde la raíz del repositorio.

```bash
python3 tools/GanaBivi.Demo/test-demo.py \
  tools/GanaBivi.Demo/bin/Release/net10.0/GanaBivi.Demo.dll \
  /ruta/de/qa/.ganabivi-demo/secrets.json
```

La prueba rechaza un entorno de producción y una identidad incorrecta. Interrumpe un intento mediante SIGTERM, reejecuta la carga, compara resultados y comprueba que una imagen alterada cause un conflicto. Los casos de traslados entre ranchos y de estados terminales se cubren con las suites relacionales existentes, con sus propias bases efímeras.

Para comprobar el recorrido real de la PWA y los permisos con Playwright, sirve el build de frontend y la API bajo un mismo origen local, conectados a `ganabivi_demo_qa`. La prueba escribe en ese esquema y comprueba la sincronización desde un segundo cliente. Parte de una carga de QA íntegra.

```bash
GANABIVI_DEMO_QA_DIR=/ruta/de/qa/.ganabivi-demo GANABIVI_DEMO_QA_PORT=5196 \
  npm --prefix FrontEnd run test:e2e -- --config playwright.demo.config.ts
```

Si ya realizaste escrituras sobre QA, repite el control de los conteos iniciales con `--grep '15 cuentas'`, configurando `GANABIVI_DEMO_READ_DIR` y `GANABIVI_DEMO_QA_PORT` para la instancia intacta. Para repetir solo las escrituras offline sobre otra cuenta intacta de QA, usa `--grep 'la PWA'` y `GANABIVI_DEMO_QA_USER_INDEX` entre 0 y 14.
