# API y base de datos

La API ASP.NET Core .NET 10 usa Entity Framework Core 10 con el proveedor oficial `MySql.EntityFrameworkCore` 10.0.12. La cadena de conexión se lee de `ConnectionStrings:GanaBivi` y puede sobrescribirse mediante `ConnectionStrings__GanaBivi`.

## Preparar MySQL

Crea la base antes de iniciar la API (la cuenta de conexión necesita permisos para crear y modificar tablas):

```sql
CREATE DATABASE farmbovi CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

Configura la conexión con variable de entorno para no guardar credenciales reales en Git:

```powershell
$env:ConnectionStrings__GanaBivi = 'Server=localhost;Port=3306;Database=farmbovi;User ID=farmbovi;Password=CAMBIA_ESTA_CLAVE;'
dotnet run --project BackEnd
```

En desarrollo local la API aplica las migraciones al arrancar. Para instalaciones y actualizaciones usa el [procedimiento oficial de despliegue](#migraciones-de-despliegue).

## Migraciones de despliegue

El ejecutable publicado de GanaBivi aplica las migraciones con EF Core. Ejecuta el mismo artefacto que se va a desplegar, con el runtime .NET 10 y `ConnectionStrings__GanaBivi` inyectada desde el entorno autorizado. La base debe existir, aunque esté vacía. La cuenta de migración necesita acceso al catálogo, lectura de bovinos y reservas, escritura en el historial EF y permisos DDL, incluida la creación de triggers. Ensaya con la política de binlog y el usuario que quedará como definidor de los triggers.

1. Activa el modo de mantenimiento. Detén la API y los procesos que escriban en la base. El bloqueo de EF coordina migradores y los procesos de negocio requieren su propia suspensión. Toma un respaldo completo, incluidos triggers e historial de EF, y comprueba que se pueda restaurar.
2. Ejecuta el preflight con una cuenta de solo lectura que pueda consultar `Animal` y `AreteReservado`. Para cubrir bases nuevas y versiones en las que alguna tabla aún no existe, usa `SELECT` sobre el esquema de destino. El código `0` indica que se completó la comprobación, `2` indica colisiones y `1` indica un fallo, incluidos los casos de permisos insuficientes o configuración ausente. Las bajas lógicas se incluyen. Para una revisión autorizada, añade `--details` y guarda el resultado en un lugar restringido. Solo se añaden grupos e identificadores técnicos `IdAnimal`.
3. Con la cuenta de migración, aplica el comando oficial. Repite el comando para confirmar que el esquema y el historial convergieron. Mantén el estado de mantenimiento si un comando falla.
4. Después de la verificación, inicia la API nueva y confirma `/health`. El comando ya valida el índice único global, la tabla de reservas, los triggers de alta y edición y su correspondencia con el historial.

```sh
dotnet artifacts/publish/FarmBovi.Api.dll --preflight-ear-tags
dotnet artifacts/publish/FarmBovi.Api.dll --migrate-database
dotnet artifacts/publish/FarmBovi.Api.dll --migrate-database
```

El preflight compara los aretes con `TRIM` y `utf8mb4_unicode_ci`, tal como hace el índice global. El arete sigue siendo texto, conserva sus ceros iniciales y admite hasta 50 caracteres Unicode. Solo se recortan espacios U+0020 en los extremos. IndexedDB reconoce coincidencias locales exactas o con diferencia de mayúsculas ASCII. El servidor decide las equivalencias de colación y devuelve `409 EAR_TAG_UNAVAILABLE` sin identificar registros ajenos. Si se detectan colisiones entre bovinos o con reservas, detén la actualización hasta que el propietario resuelva y verifique los datos. El comando repite el preflight antes de aplicar cambios.

Si una ejecución se interrumpe y deja el índice global o una tabla `AreteReservado` sin su registro de migración, vuelve a ejecutar el mismo migrador durante el mantenimiento. Comprueba las definiciones reales y crea únicamente los triggers faltantes. Solo actualiza el historial después de verificar el resultado. Las reservas existentes se conservan. Un objeto incompatible o un historial registrado con objetos faltantes detiene el comando. En ese caso, conserva el respaldo y el esquema para diagnóstico y ensaya la recuperación en una copia antes de reintentar. MySQL y MariaDB pueden confirmar DDL de manera implícita. El respaldo es el punto de recuperación para volver a la versión previa.

La verificación operativa usa registros sintéticos en una transacción InnoDB que se revierte tanto en caso de éxito como de error. La cuenta de migración necesita ejecutar esa prueba sobre `Usuario`, `Rancho`, `Animal` y `AreteReservado`. Conserva los permisos de lectura y de bloqueo que necesitan los definidores de ambos triggers. Ante un fallo de la prueba, mantén la aplicación en mantenimiento hasta corregir los permisos y verificar de nuevo.

CI aplica este procedimiento en MySQL 8.0 y MariaDB 11 y ejercita la recuperación en bases desechables. El paquete 12.1 se validó localmente con MySQL 8.0.46 y MariaDB 11.8.10. El antiguo SQL idempotente envolvía `CREATE TRIGGER` en un bloque condicional que MariaDB rechazaba. Los datos reales requieren un preflight autorizado del entorno antes de aplicar la migración.

## Controladores CRUD y autorización

La API aplica una política global JWT (`FallbackPolicy`). El contrato enumera las excepciones públicas de autenticación, la sonda de estado y los avatares públicos. [Contrato oficial v1](15-contrato-oficial-api-v1.md)

Además del token JWT válido, los controladores de dominio aplican aislamiento por rancho mediante `RanchAccessService` y `[RanchScope]`. Los permisos se evalúan sobre la membresía activa (`UsuarioRancho` activo y sin `FechaBaja`) y el rol del usuario. Administrar un rancho (`PUT`/`DELETE` de `/api/ranchos`) o sus membresías requiere rol `Admin`, `Administrador` o `Propietario` en ese rancho. El alcance administrativo permite consultar miembros y gestionar sus membresías. Los cambios de perfil y contraseña y la revocación de sesiones globales corresponden a los flujos de autoservicio del titular.

| Modelo | Ruta | Clave |
| --- | --- | --- |
| Animal | `/api/animales` | `IdAnimal` |
| Lote | `/api/lotes` | `IdLote` |
| Potrero | `/api/sync/operaciones` y `/api/sync/cambios` con entidad `pastures` | `IdPotrero` |
| Rancho | `/api/ranchos` | `IdRancho` |
| Usuario | `/api/usuarios` | `IdUsuario` |
| UsuarioRancho | `/api/usuario-ranchos` | `IdUsuarioRancho` |
| Alimentación | `/api/alimentacion` | `IdAlimentacion` |
| Evento sanitario | `/api/eventos-sanitarios` | `IdEventoSanitario` |
| Evento reproductivo | `/api/eventos-reproductivos` | `IdEventoReproductivo` |
| Tratamiento | `/api/tratamientos` | `IdTratamiento` |
| Movimiento animal | `/api/movimientos-animales` | `IdMovimiento` |
| Recordatorio | `/api/recordatorios` | `IdRecordatorio` |

Las respuestas habituales son `200` para consultas, `201` al crear, `204` al actualizar o eliminar, `401` sin JWT o con token inválido/vencido, `403` si el usuario no tiene permisos sobre el rancho o recurso, `404` si la clave no existe y `400` si la validación del request falla. Las contraseñas se reciben como `Contrasena`, se guardan con hash y nunca se devuelven en las respuestas. Para cambiar la propia contraseña en `PUT /api/usuarios/{id}` se requiere `ContrasenaActual`.

## Inicio de sesión y sincronización Pull

Configura `Jwt__SigningKey` con una clave aleatoria de al menos 32 bytes, además de `Jwt__Issuer` y `Jwt__Audience`. En despliegue, usa variables de entorno o el almacén de secretos. La API rechaza la clave pública de `appsettings.Development.json` y emite la cookie de sesión con `Secure` y `HttpOnly`. Cuando la PWA y la API servidas por HTTPS tengan orígenes distintos, enumera los orígenes de la PWA en `Cors__AllowedOrigins__0` y las entradas siguientes. La admisión automática de orígenes LAN pertenece al entorno Development.

Kestrel acepta `X-Forwarded-For` y `X-Forwarded-Proto` de un salto desde Nginx local en `127.0.0.1` o `::1`. Si el proxy vive en otro host, configura su IP con `ForwardedHeaders__KnownProxies__0` y agrega entradas numeradas cuando corresponda. El proxy debe fijar los encabezados de IP y esquema a partir de la conexión entrante. Verifica que el tráfico directo hacia Kestrel quede restringido. Los límites HTTP se aplican por instancia. Un despliegue con varias réplicas necesita controles coordinados en el proxy para aplicar un cupo común.

`POST /api/auth/login` recibe `{ "correo": "...", "contrasena": "..." }` y devuelve un JWT y los ranchos activos asignados al usuario. `GET /api/sync/cambios` acepta el JWT mediante `Authorization: Bearer {token}` o la cookie de sesión. Usa `entidad`, `idRancho`, `cursorOpaco` y `limite` para consultar los cambios del rancho autorizado. La respuesta incluye `cambios`, `siguienteCursorOpaco` y `hayMasPaginas`. Reenvía el cursor opaco tal como se recibió. El límite predeterminado es 100.

`POST /api/sync/operaciones` recibe altas, actualizaciones y eliminaciones idempotentes. Actualizar o eliminar requiere `versionBase`; un conflicto de versión devuelve `409`. Los endpoints de `api/usuarios` también requieren JWT. Consulta [el contrato completo de sincronización](08-contrato-sincronizacion.md) para las estructuras de Push/Pull y las reglas de migración.

El arranque de la API exige `Jwt:SigningKey`. Los valores predeterminados de `Jwt:Issuer` y `Jwt:Audience` son `FarmBovi.Api` y `FarmBovi.Clients`. `CambioServidor` mantiene el historial compartido entre Pull, Push y auditoría. Configura también `LocalStorage__KeyRingPath` con el directorio privado y persistente para las claves de protección de sobres. [Ciclo de vida de claves IndexedDB](12-seguridad-autenticacion-offline.md#cifrado-de-indexeddb)

Las relaciones entre animal, lote y rancho, y entre usuario y rancho, tienen claves foráneas. El arete es único en toda la plataforma y sigue reservado tras una baja lógica. El nombre del lote es único dentro del rancho. El correo y la asignación usuario-rancho también son únicos.

La migración de potreros agrega ubicaciones físicas independientes de los grupos existentes. Las referencias `IdPotrero` empiezan vacías en los expedientes históricos y conservan el lote original. Los traslados registran sus ubicaciones de origen y destino cuando se conocen. El peso real y la estimación usan columnas separadas y una restricción que valida el origen. [BoviScale Vision y pesajes](09-boviscale.md)

## Esquema y cambio desde SQLite

La migración `InitialMySqlModels` crea las cinco tablas para MySQL. La migración previa creaba una tabla SQLite `Cattle` y no es compatible con este esquema. Cambiar el proveedor no copia los datos existentes: exporta y transforma los registros de SQLite por separado antes de usar información que necesites conservar.

Para crear una migración después de modificar los modelos:

```powershell
dotnet ef migrations add NombreDelCambio --project BackEnd --startup-project BackEnd
```

Revisa la migración y pruébala con el [procedimiento oficial de despliegue](#migraciones-de-despliegue).

## Pruebas

Ejecuta las pruebas automatizadas con:

```powershell
dotnet test FarmBovi.sln
```

El verificador usa EF Core InMemory y comprueba las acciones CRUD; no sustituye una prueba de integración contra una instancia MySQL.
