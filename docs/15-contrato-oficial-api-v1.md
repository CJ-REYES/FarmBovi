# Contrato Oficial Unificado de API v1 — FarmBovi

**Versión del contrato:** `1.0` (`X-Api-Contract-Version: 1.0`, OpenAPI `v1` en `/swagger/v1/swagger.json`)  
**Alcance:** Contrato único oficial compartido 1:1 entre Backend ASP.NET Core (.NET 10) y Frontend React/TypeScript PWA.  
**Política de contratos:** Cada funcionalidad expone exactamente una ruta oficial, un esquema DTO canónico y una semántica HTTP estandarizada. No se mantienen rutas duplicadas ni propiedades alias obsoletas sin una política explícita de deprecación.

---

## 1. Convenciones Globales

| Aspecto | Estándar Oficial v1 |
|---|---|
| Formato de serialización | JSON `camelCase` (`PropertyNamingPolicy = JsonNamingPolicy.CamelCase`, `DictionaryKeyPolicy = JsonNamingPolicy.CamelCase`). |
| Identificadores | UUID v4 en formato canónico (`Guid`, RFC 4122). Se rechaza `00000000-0000-0000-0000-000000000000` (`[NotEmptyGuid]`) con HTTP 400. |
| Fechas y horas | ISO 8601 en UTC con sufijo `Z` (`UtcDateTimeJsonConverter` / `NullableUtcDateTimeJsonConverter`). |
| Encabezado de versión | `X-Api-Contract-Version: 1.0` emitido en todas las respuestas y expuesto en CORS (`WithExposedHeaders`). |
| Autenticación | Bearer JWT (`Authorization: Bearer <token>`) o cookie HttpOnly `farmbovi_auth`. Las escrituras autenticadas por cookie requieren un único encabezado `Origin` del mismo origen o de la lista CORS configurada. `GET /api/auth/session` entrega metadatos de sesión sin credenciales. Política global `FallbackPolicy` exige autenticación en todas las rutas salvo excepciones `[AllowAnonymous]` explícitas (`/api/auth/login`, `/api/auth/register`, `/api/auth/refresh`, `/api/auth/logout`, `/health`, avatares públicos en `/api/media/{**ruta}`). |
| Frecuencia | Cada instancia aplica ventanas móviles de un minuto. Login admite 20 solicitudes, registro 12 y refresh 40 por IP. Sync admite 300, multimedia privada 120 y BoviScale 60 por cuenta. El exceso devuelve `429 RATE_LIMIT_EXCEEDED` con `Retry-After` en segundos y `Cache-Control: no-store`. La PWA conserva el token de renovación ante un 429 y espera el intervalo indicado. |

La PWA solo envía credenciales al origen de la API configurada por `VITE_API_BASE_URL` o al mismo origen cuando usa `/api`. Si se configuran `VITE_SYNC_PUSH_URL` y `VITE_SYNC_PULL_URL`, sus rutas deben pertenecer a ese origen. Las solicitudes autenticadas rechazan redirecciones. Las descargas de imágenes públicas de terceros omiten credenciales. Un JWT válido de una cuenta inactiva recibe `401 AUTH_ACCOUNT_INACTIVE` en rutas protegidas, incluidos los JWT emitidos antes de la vinculación por dispositivo.
| Autorización por rancho | Aislamiento estricto multi-rancho verificado en base de datos (`RanchScopeFilter`, `RanchAccessService` y validación de membresía activa en `SincronizacionController`). Nunca se confía en el `idUsuario` enviado en el payload; se extrae exclusivamente del JWT. |
| Respuestas de error | RFC 7807 `ProblemDetails` (`401`, `403`, `404`, `409`, `422`, `500`) y `ValidationProblemDetails` (`400`) con `Content-Type: application/problem+json`. Campo opcional de extensión `errorCode` (ej. `AUTH_INVALID_CREDENTIALS`, `AUTH_SESSION_REVOKED`, `AUTH_DEVICE_REVOKED`). Sin campos ad-hoc `{ mensaje }` en respuestas de error. |

---

### Sobre de la clave del navegador

`POST /api/auth/local-storage-key` depende de una sesión activa vinculada a un dispositivo. `{}` crea una clave aleatoria, `{ "envelope": "…" }` reabre un sobre y `{ "dataKey": "…" }` protege una clave local que el cliente ya posee. El cuerpo exitoso contiene `envelope` y `dataKey` (32 bytes codificados en Base64) bajo `Cache-Control: no-store`. Un sobre que el servicio no puede abrir devuelve `400 LOCAL_STORAGE_ENVELOPE_UNAVAILABLE` tanto si cambió el material del anillo como si el sobre pertenece a otra cuenta o dispositivo. Si falla la protección de un nuevo sobre, devuelve `503 LOCAL_STORAGE_PROTECTION_UNAVAILABLE`. `POST /api/auth/revalidate` incluye `expiraEn` con la expiración del JWT en UTC.

## 2. Semántica de Códigos HTTP

- `200 OK`: Consulta, actualización con payload o operación idempotente ya procesada (`duplicadoIgnorado: true`).
- `201 Created`: Recurso nuevo creado (`Location` hacia el recurso cuando aplica).
- `204 No Content`: Actualización o eliminación exitosa sin cuerpo de retorno.
- `400 Bad Request`: Error de validación de entrada o de dominio (`ValidationProblemDetails` con `errors`, `application/problem+json`).
- `401 Unauthorized`: Token ausente, inválido, expirado, sesión/dispositivo revocado o credenciales incorrectas (`ProblemDetails` + `errorCode`).
- `403 Forbidden`: Usuario autenticado sin membresía o rol suficiente sobre el rancho/recurso objetivo (`ProblemDetails`).
- `404 Not Found`: Recurso no existente (`ProblemDetails`). Excepción estructurada documentada: `GET /api/sync/operaciones/{idOperacion}` devuelve `EstadoOperacionSyncResponse` con `estado: "not_found"` y `aplicada: false` para reconciliación inequívoca del cliente.
- `409 Conflict`: Violación de unicidad (correo, arete, nombre de lote, genealogía duplicada) o conflicto de sincronización (`ConflictoSyncResponse` en `VERSION_MISMATCH` / `DELETED_ON_SERVER`, o `ProblemDetails` con extensión `tipoConflicto` en integridad/idempotencia).
- `422 Unprocessable Entity`: Cambio de Pull corrupto o con referencia rota (`PullErrorResponse` preservando `cursorVigente` sin avanzar el checkpoint).

---

## 3. Catálogo Oficial de Rutas por Módulo

### 3.1 Autenticación, Sesiones y Dispositivos (`/api/auth` — `AuthController`)

| Método | Ruta oficial | Auth | Respuesta exitosa | Notas de contrato |
|---|---|---|---|---|
| `POST` | `/api/auth/login` | Pública | `200 LoginResponse` | Emite JWT + refresh token + cookie HttpOnly. |
| `POST` | `/api/auth/register` | Pública | `201 LoginResponse` | Alta de cuenta y sesión inicial. |
| `GET` | `/api/auth/session` | JWT | `200 SessionInfoResponse` | Valida sesión activa y recalcula ranchos autorizados. |
| `POST` | `/api/auth/refresh` | Pública | `200 LoginResponse` | Rotación segura de refresh token y emisión de nuevo JWT. |
| `POST` | `/api/auth/revalidate` | JWT | `200 RevalidateSessionResponse` | Revalidación post-offline y detección de ranchos revocados. |
| `GET` | `/api/auth/sessions` | JWT | `200 DeviceSessionSummaryResponse[]` | Lista sesiones por dispositivo del usuario autenticado. |
| `POST` | `/api/auth/sessions/{idSesion:guid}/revoke` | JWT | `200 RevokeSessionResponse` | **Ruta única oficial** (se eliminó la duplicada `DELETE /api/auth/sessions/{idSesion}`). |
| `POST` | `/api/auth/sessions/revoke-all` | JWT | `200 RevokeAllSessionsResponse` | Revoca todas las sesiones (o todas menos la actual). |
| `POST` | `/api/auth/devices/register` | JWT | `200 DeviceSummaryResponse` | Registra o actualiza metadatos de dispositivo. |
| `POST` | `/api/auth/devices/{idDispositivoUsuario:guid}/revoke` | JWT | `200 RevokeDeviceResponse` | Revoca dispositivo y todas sus sesiones. |
| `GET` | `/api/auth/security-events` | JWT | `200 SecurityEventResponse[]` | Eventos de seguridad de la cuenta (`limite` 1..100). |
| `POST` | `/api/auth/logout` | Pública | `200 OperationMessageResponse` | Cierra sesión y elimina cookie de autenticación. |

### 3.2 Usuarios (`/api/usuarios` — `UsuarioController`)

- `GET /api/usuarios/me` → `200 UsuarioResponse`
- `PUT /api/usuarios/me` → `200 UsuarioResponse`
- `PUT /api/usuarios/me/contrasena` → `200 OperationMessageResponse` (revoca otras sesiones activas)
- `PUT /api/usuarios/me/configuracion` → `200 UsuarioResponse`
- `POST /api/usuarios/me/foto` → `200 UsuarioResponse` (multipart `archivo`)
- `DELETE /api/usuarios/me/foto` → `200 UsuarioResponse`
- `GET /api/usuarios` y `GET /api/usuarios/{id:guid}` permiten consultar el perfil propio o el de un miembro dentro del alcance administrativo del rancho.
- `PUT /api/usuarios/{id:guid}` admite solo al titular activo y conserva su estado. Ambos endpoints de cambio de contraseña exigen la contraseña vigente y una nueva distinta. Guardan la contraseña junto con la revocación de las demás sesiones del titular. La ruta por ID devuelve `403` para cuentas ajenas.
- Las rutas de compatibilidad `POST /api/usuarios` y `DELETE /api/usuarios/{id:guid}` devuelven `403` con autenticación válida. El titular puede registrar su cuenta con `POST /api/auth/register`.

### 3.3 Gestión Ganadera Multi-Rancho (CRUD REST)

- Un recurso concreto fuera de alcance por UUID y un UUID inexistente comparten `404`. Un rol de lectura conserva acceso mediante GET dentro de su rancho y recibe `403` si intenta modificarlo. Una colisión de alta fuera del alcance devuelve un conflicto genérico sin estado, versión ni metadatos del registro previo.
- El contrato existente conserva UUID global y unicidad global. El conflicto genérico puede indicar que el identificador no está disponible. Eliminar esa señal queda pendiente de un cambio compatible con referencias e identificadores pendientes de la Outbox.
- Las fotos se autorizan por rancho, animal y tipo de vínculo, con `cattle`, `weighings` y `healthRecords` como tipos admitidos. Las referencias de evidencia sanitaria y prescripción aceptan URLs HTTP o HTTPS sin credenciales. El servidor guarda estas URLs como datos y no consulta sus destinos.

- **Ranchos:** `/api/ranchos` (`GET`, `GET /{id:guid}`, `POST`, `PUT /{id:guid}`, `DELETE /{id:guid}`)
- **Membresías Usuario-Rancho.** `/api/usuario-ranchos` admite consulta y, para administradores del rancho, `POST`, `PUT /{id:guid}` y `DELETE /{id:guid}`. El POST de compatibilidad permite crear un par nuevo con una cuenta activa cuyos ranchos activos están dentro del ámbito del administrador. Si el par existe, una solicitud equivalente devuelve `200` con la membresía y cualquier intento de cambiarla devuelve `409`. Una membresía inactiva se restablece mediante una nueva invitación aceptada desde la cuenta del trabajador. La baja es lógica y las mutaciones preservan al último administrador efectivo.

  La consulta devuelve `versionRegistro` y el GET individual publica la misma versión entre comillas en `ETag`. PUT y DELETE requieren una única etiqueta fuerte en `If-Match`. La API devuelve `428` si falta, `400` ante `*`, una etiqueta débil o múltiples etiquetas, y `412` si la versión cambió. La autorización y la versión se comprueban con los bloqueos adquiridos. Ante `412`, la PWA vuelve a consultar el estado vigente y solicita al administrador confirmar nuevamente su intención.

  En Ranchos, **Personal del rancho** permite agregar trabajadores, administrar permisos, retirar acceso y generar una invitación de restablecimiento. El endpoint de compatibilidad `GET /api/personal-rancho/{idRancho}/elegibles` conserva el alcance administrativo del POST de pares nuevos.
- **Invitaciones de personal.** El trabajador comparte el identificador que aparece en **Mi perfil** por un canal confiable. Tras confirmar la identidad, el administrador genera un código con `POST /api/personal-rancho/{idRancho}/invitaciones` y el cuerpo `{ idDestinatario, rol }`. El identificador corresponde a una cuenta activa registrada. La respuesta `201` entrega el código una vez para compartirlo en privado. El servidor conserva su hash, el UUID del destinatario, el emisor, el rancho, el rol y la vigencia de siete días. `GET` en la misma ruta lista las invitaciones pendientes y `DELETE /api/personal-rancho/{idRancho}/invitaciones/{idInvitacion}` las cancela. Las invitaciones históricas sin UUID permanecen disponibles para cancelación y se sustituyen por una nueva emisión. La cuenta vinculada consulta y acepta desde su sesión con `POST /api/personal-rancho/invitaciones/consultar` y `POST /api/personal-rancho/invitaciones/aceptar`, enviando `{ codigo }`. La aceptación verifica la autoridad vigente del emisor y la versión esperada de la membresía. El reenvío de una aceptación confirmada es idempotente y conserva el permiso vigente.
- Tras una baja, las peticiones al rancho rechazadas por ámbito reciben `403` en listados por rancho, Push, Pull y consulta del recibo propio. Las rutas REST que direccionan un recurso concreto por UUID responden `404`. El JWT previo conserva su sesión y el acceso autorizado a otros ranchos. Una degradación a un rol de lectura conserva las lecturas del rancho y retira los permisos de escritura.
- **Último administrador efectivo.** Cuenta un rol administrativo reconocido si la cuenta y la membresía están activas y la membresía carece de fecha de baja. Una mutación que retire al último devuelve `409 LAST_ACTIVE_RANCH_ADMIN`. Para un relevo, confirma la promoción del sustituto antes de retirar al administrador saliente. La API no ofrece una operación autorizada de desactivación global de cuentas.
- Las mutaciones de membresía y el cierre del rancho por REST o Push comparten una transacción `READ COMMITTED` con bloqueos de filas. El orden es cuentas involucradas por UUID y después rancho. Se comprueba la autorización con el bloqueo adquirido. El cierre guarda la baja del rancho y de la membresía del actor en la misma transacción. Ante un deadlock o espera agotada, la transacción se descarta y la API devuelve `503 RANCH_ADMIN_LOCK_CONTENTION` con `Retry-After: 1`. El cliente puede reintentar la solicitud completa.
- **Animales:** `/api/animales` (`GET`, `GET /{id:guid}`, `POST`, `PUT /{id:guid}`, `DELETE /{id:guid}`) — catálogo estricto de `procedencia` + `procedenciaDetalle`.
- El mismo arete solo puede figurar en un expediente en toda la plataforma, incluidas las bajas lógicas. El arete es texto y conserva los ceros iniciales. La comparación ignora espacios exteriores, mayúsculas y acentos según `utf8mb4_unicode_ci`. Un traslado conserva el UUID y el arete originales. Un alta o edición que choque con otro expediente devuelve `409 EAR_TAG_UNAVAILABLE`, sin identificar al expediente, al rancho o al titular que reserva el arete.
- Una purga autorizada puede reservar el arete sin conservar el expediente. REST y Sync devuelven el mismo `409 EAR_TAG_UNAVAILABLE` para esos aretes.
- **Lotes ganaderos:** `/api/lotes` (`GET`, `GET /{id:guid}`, `POST`, `PUT /{id:guid}`, `DELETE /{id:guid}`)
- **Potreros físicos:** Push en `POST /api/sync/operaciones` con entidad `Potrero` y Pull en `GET /api/sync/cambios?entidad=pastures&idRancho={uuid}`. Cada potrero pertenece a un rancho, con nombre, referencia opcional y estado. `Animal.idPotrero` es una asignación independiente de `Animal.idLote`.
- **Movimientos:** `/api/movimientos-animales` (`GET`, `GET /{id:guid}`, `POST`, `PUT /{id:guid}`, `DELETE /{id:guid}`, traslados entre ranchos)
  Un traslado exige administración efectiva en origen y destino. El origen conserva las consultas de sus propios movimientos. El acceso al expediente vigente y a sus referencias privadas se resuelve por el ámbito actual del animal.
- **Alimentación:** `/api/alimentacion` (`GET`, `GET /{id:guid}`, `POST`, `PUT /{id:guid}`, `DELETE /{id:guid}`)
- **Sanidad:** `/api/eventos-sanitarios` (`GET`, `GET /{id:guid}`, `POST`, `PUT /{id:guid}`, `DELETE /{id:guid}`)
- **Tratamientos:** `/api/tratamientos` (`GET`, `GET /{id:guid}`, `POST`, `PUT /{id:guid}`, `DELETE /{id:guid}`)
- **Recordatorios / Alertas:** `/api/recordatorios` (`GET`, `GET /{id:guid}`, `POST`, `PUT /{id:guid}`, `DELETE /{id:guid}`)
  El listado acepta `idAnimal` junto a `idRancho` e incluye asociaciones directas y asociaciones acreditadas por tratamiento. Conserva el estado, la fecha y las comprobaciones de ámbito de la consulta ordinaria.
- **Reproducción:** `/api/eventos-reproductivos` (`GET`, `GET /{id:guid}`, `POST`, `PUT /{id:guid}`, `DELETE /{id:guid}`)
- **Genealogía:** `/api/genealogia` (`GET`, `POST`, `GET /{idGenealogia:guid}`, `PUT /{idGenealogia:guid}`, `DELETE /{idGenealogia:guid}`, consultas de padres/descendientes/árbol)
  Cada vínculo admite `fuentePadre`, `observacionesPadre`, `fuenteMadre` y `observacionesMadre` para su progenitor correspondiente. `observaciones` conserva el texto general del registro, incluidos los valores históricos.
- **Multimedia:** `/api/media/archivos` (subida, listado, metadata, contenido protegido con autorización y borrado) + `/api/media/{**ruta}` (únicamente avatares públicos de perfil).
- **BoviScale:** `POST /api/boviscale/estimaciones` y `GET /api/boviscale/estimaciones/{idSolicitud:guid}`.

La subida y consulta de multimedia conservan `fechaCaptura`, `origenFechaCaptura`, `vistaCaptura` y `condicionesCaptura`. `captura` exige la fecha real de cámara. `registro` identifica la fecha de incorporación del archivo. Los metadatos ausentes quedan sin valor. La asociación con el expediente se valida al subir y al consultar.

La foto activa del bovino usa `fechaSeleccionPerfil`, independiente de `fechaCaptura`. Se admite en la subida inicial de una `FotoPerfil` vinculada al bovino. Para elegir de nuevo un archivo existente se envía `PUT /api/media/archivos/{idArchivo}/seleccion-perfil` con `{ fechaSeleccionPerfil }` en ISO 8601. El servidor exige escritura sobre el rancho vigente del expediente y devuelve los metadatos actualizados. Repetir el mismo instante o uno más antiguo del archivo devuelve la selección vigente sin incrementar la versión. Listado y detalle devuelven el campo. El cliente ordena por selección más reciente, luego por fecha de captura y UUID. Las fotos históricas conservan su fecha de captura y mantienen el criterio anterior mientras no exista selección.

Para confirmar la baja de una subida con resultado incierto, `POST /api/media/archivos` admite el formulario multipart `confirmarBaja=true` con `idArchivo` y las referencias originales de rancho, animal y entidad, sin parte `archivo`. La API exige los mismos permisos de escritura de la subida. Devuelve `200` con el mismo UUID, `estado: Eliminado` y `eliminadoEn`. Si la subida ya se guardó, retira su binario. Si sigue en curso, la baja registrada impide que una subida tardía vuelva a publicar la foto. Repetir el formulario conserva la versión de la baja. Una colisión fuera del ámbito autorizado conserva el error genérico del identificador.

---

## 4. Contrato Oficial Unificado de Sincronización (`/api/sync` — `SincronizacionController`)

Todos los endpoints de sincronización viven en un único controlador unificado (`SincronizacionController` + partial `SincronizacionController.Pull.cs`), compartiendo el mismo codificador de cursor opaco (`SyncCursorCodec`), validación de identidad y aislamiento por rancho.

### 4.1 Push Transaccional Idempotente — `POST /api/sync/operaciones`

El cuerpo está limitado a 128 KiB. Crear y actualizar aceptan las propiedades de negocio de sus listas por entidad. Las relaciones de identidad de los registros sanitarios, movimientos, pesajes, genealogía, tratamientos y reproducción se fijan al crear. Claves, ámbito, autor, versiones, timestamps de auditoría, resultado del modelo y origen del pesaje se controlan en el servidor. Los campos fuera de lista se descartan para conservar la compatibilidad con la Outbox previa. Las claves JSON repetidas o los valores incompatibles reciben `400`. Eliminar no modifica campos del payload. Una colisión global devuelve un conflicto genérico sin datos previos.

En `Pesaje`, Push admite `pesoRealKg` para el flujo manual y permite declarar `origenPesaje: "manual"`. Un origen contradictorio, un valor estimado o ambiguo y el alias indeterminado `peso` devuelven `400` antes de guardar un cambio o recibo. La PWA preserva la operación antigua pendiente para resolución y solo convierte un alias si su declaración manual y su valor son compatibles. Pull distingue el resultado manual, la estimación del proveedor y la procedencia histórica sin acreditar. Los indicadores de báscula usan exclusivamente el dato real manual.

Las ediciones de `Animal` pueden incluir el desfase UTC en `fechaLocal`. Esto permite relacionar la fecha civil de salida con el momento registrado incluso cuando sus días UTC difieren. El recibo, el cambio del animal y sus movimientos se guardan juntos.

#### Movimientos y diagnóstico histórico

`CambioInterno` exige un lote de destino distinto al actual. El origen informado debe coincidir con el expediente. La edición de `Animal` admite la desvinculación mediante `idLote: null` y conserva la asignación cuando el campo está ausente. La ubicación por potrero se gestiona de forma independiente en el expediente. Un traslado externo sin lote registra un hecho documental. El traslado entre ranchos usa el flujo administrativo.

REST y Pull entregan `esTransicionAplicada`. El servidor fija `true` para los hechos que aplicaron una transición, `false` para los registros documentales y conserva `null` cuando los datos históricos carecen de esa clasificación. Solo los registros documentales admiten correcciones de fecha, motivo y detalles externos o una baja ordinaria. Las operaciones restantes se rechazan y la Outbox conserva su intención para revisión. El historial y la asignación vigente se publican juntos con las versiones resultantes.

El script [diagnosticar-trazabilidad.sql](../scripts/diagnosticar-trazabilidad.sql) consulta cambios internos incompletos, bajas, discontinuidades, contradicciones, versiones y recibos relacionados. En una copia autorizada con permisos de solo lectura, define `@ganabivi_rancho` con el UUID del rancho y ejecuta el script en la misma sesión SQL. Cada señal requiere cotejar las instantáneas, referencias y fechas. Los tramos sin evidencia se identifican como desconocidos para alimentación individual.

**Request canónico (`OperacionSyncRequest`):**
```json
{
  "idOperacion": "uuid-v4",
  "idRancho": "uuid-v4",
  "idDispositivo": "string-3-120",
  "entidad": "Animal",
  "idRegistro": "uuid-v4",
  "operacion": "Crear | Actualizar | Eliminar",
  "versionBase": 1,
  "fechaLocal": "2026-11-29T00:00:00Z",
  "payload": { }
}
```
> **Eliminados:** Los alias obsoletos `accion`, `datos` e `idUsuario` fueron retirados del contrato.

**Response canónica (`OperacionSyncResponse` — `201 Created` o `200 OK`):**
```json
{
  "idOperacion": "uuid-v4",
  "entidad": "Animal",
  "idRegistro": "uuid-v4",
  "operacion": "Crear",
  "version": 1,
  "idCambio": "uuid-v4",
  "ocurrioEn": "2026-11-29T00:00:00Z",
  "duplicadoIgnorado": false,
  "datos": { }
}
```
> **Eliminados:** Los alias duplicados `versionResultante`, `aplicadoEn` y `estadoServidor` fueron retirados.

**Conflicto de concurrencia (`ConflictoSyncResponse` — `409 Conflict`):**
Campos canónicos: `tipoConflicto` (`VERSION_MISMATCH` | `DELETED_ON_SERVER`), `mensaje`, `idOperacion`, `entidad`, `idRegistro`, `versionEnviada`, `versionServidor`, `camposModificados`, `estadoServidor`.

**Conflicto de integridad/idempotencia (`409 Conflict` — `ProblemDetails` RFC 7807):**
Incluye extensiones estructuradas `errorCode`, `tipoConflicto` (`IDEMPOTENCY_HASH_MISMATCH` | `DUPLICATE_OR_INVALID_REFERENCE` | `CONSTRAINT_VIOLATION` | `EAR_TAG_UNAVAILABLE`), `idOperacion`, `entidad`, `idRegistro` y opcionalmente `campo`, `idExistente`, `versionServidor`.

`EAR_TAG_UNAVAILABLE` incluye `campo: "arete"` y `errors.arete` para el registro solicitado. La Outbox requiere corrección del usuario. Al corregir el arete, la PWA conserva el UUID del expediente y encola una nueva operación con el valor corregido. Los intentos sin resultado confirmado mantienen su identidad de operación hasta reconciliarse.

### 4.2 Reconciliación Individual — `GET /api/sync/operaciones/{idOperacion:guid}`

El recibo solo se entrega al autor de la operación, en el dispositivo vinculado si el token incluye ese claim, y con membresía vigente en el rancho original. Operaciones ajenas o de otro dispositivo regresan el mismo `404 not_found` que un recibo inexistente. La consulta propia tras revocar la membresía devuelve `403`. Si el registro cambió de rancho, el recibo conserva el resultado de la operación y omite sus datos. La auditoría requiere administración del rancho y omite instantáneas de registros cuyo ámbito actual es distinto.

- `200 OK` (`EstadoOperacionSyncResponse`): `estado: "applied"`, `aplicada: true`, `entidad`, `idRegistro`, `operacion`, `version`, `idCambio`, `idRancho`, `idDispositivo`, `aplicadoEn`, `eliminado`, `datos`, `consultadoEn`.
- `404 Not Found` (`EstadoOperacionSyncResponse`): `estado: "not_found"`, `aplicada: false`, `consultadoEn`.
- `403 Forbidden` (`ProblemDetails`): El usuario autenticado no tiene membresía sobre el rancho de la operación.

### 4.3 Pull Incremental Paginado — `GET /api/sync/cambios`

**Query parameters oficiales únicos:**
- `entidad` (requerido): `cattle`, `lots`, `genealogy`, `weighings`, `healthRecords`, `feedingRecords`, `reproductionRecords`, `movements`, `alerts`.
- `idRancho` (opcional solo si el usuario tiene exactamente un rancho activo; obligatorio cuando pertenece a múltiples ranchos).
- `cursorOpaco` (opcional): cursor Base64URL opaco emitido por `SyncCursorCodec`.
- `limite` (opcional, defecto `100`, rango `1..500`).

> **Eliminados:** Los parámetros alias `ranchId` y `cursor` fueron retirados. El Frontend (`SyncHttpClient.fetchChanges`) envía exclusivamente `entidad`, `idRancho`, `cursorOpaco` y `limite`.

**Response (`200 CambiosPullResponse`):**
```json
{
  "entidad": "cattle",
  "cambios": [
    {
      "remoteId": "uuid-v4",
      "clientUuid": "uuid-v4",
      "operacion": "UPSERT | DELETE",
      "versionServidor": 1,
      "datos": { },
      "eliminado": false,
      "actualizadoEnServidor": "2026-11-29T00:00:00Z",
      "idOperacion": "uuid-v4"
    }
  ],
  "siguienteCursorOpaco": "base64url",
  "hayMasPaginas": false,
  "fechaServidor": "2026-11-29T00:00:00Z"
}
```

### 4.4 Auditoría Paginada — `GET /api/sync/auditoria`

**Query parameters oficiales (misma convención de paginación por cursor opaco que Pull):**
- `idRancho` (obligatorio, UUID válido con membresía activa).
- `entidad` (opcional).
- `cursorOpaco` (opcional, Base64URL `SyncCursorCodec`, orden descendente `OcurrioEn DESC, IdCambio DESC`).
- `limite` (opcional, defecto `100`, rango `1..500`).

**Response (`200 AuditoriaSyncResponse`, nunca expone entidades EF crudas):**
```json
{
  "idRancho": "uuid-v4",
  "entidad": "Animal",
  "cambios": [
    {
      "idCambio": "uuid-v4",
      "idRancho": "uuid-v4",
      "entidad": "Animal",
      "idRegistro": "uuid-v4",
      "operacion": "Crear",
      "version": 1,
      "idOperacion": "uuid-v4",
      "idUsuario": "uuid-v4",
      "origen": "PUSH",
      "ocurrioEn": "2026-11-29T00:00:00Z",
      "datos": { }
    }
  ],
  "siguienteCursorOpaco": "base64url",
  "hayMasPaginas": false,
  "fechaServidor": "2026-11-29T00:00:00Z"
}
```

---

## 5. Verificación Automatizada de Contrato

- **Backend (`BackEnd.Tests/ApiContractUnificationTests.cs`):** Valida el documento OpenAPI `/swagger/v1/swagger.json` (rutas oficiales, ausencia de duplicados y alias obsoletos), encabezado `X-Api-Contract-Version: 1.0`, RFC 7807 `ProblemDetails` en Auth/Usuarios/Media/Sync/BoviScale, aislamiento por rancho y paginación unificada por `cursorOpaco` en Pull y Auditoría.
- **Frontend (`FrontEnd/src/lib/api-contract.test.ts`):** Valida la tabla `BACKEND_ROUTES`, el envío exclusivo de `idRancho` + `cursorOpaco` en `SyncHttpClient.fetchChanges`, el uso exclusivo de `POST /api/auth/sessions/{idSesion}/revoke`, el parseo RFC 7807 en `apiRequest`/`ApiError`, y la validación estricta de campos canónicos en `sync-response.validator.ts`.
