# 12. Seguridad de Autenticación Offline, Aislamiento Multiusuario y Ciclo de Vida JWT

Este documento consolida la auditoría y endurecimiento de la autenticación offline-first en FarmBovi / GanaBivi (`fix/offline-auth-hardening`).

---

## 1. Separación entre Autenticación Offline y Autorización Online

- **Acceso offline local (`authMode: 'offline-local'`)**:
  - Disponible únicamente para cuentas previamente autenticadas online y enroladas en el dispositivo (`OfflineUnlockService` + `GanaBiviSecurityVault`, cifrado con `PBKDF2-HMAC-SHA256` 600 000 iteraciones para sobres nuevos + `AES-256-GCM` y/o Passkey WebAuthn).
  - **Nunca genera ni simula un JWT**: al desbloquear offline, `AuthTokenStore.getAccessToken()` permanece `null`.
  - **Caducidad de credenciales offline**: TTL configurable acotado (`1 h` a `30 días`, `7 días` por defecto), con detección de retroceso de reloj (`CLOCK_ROLLBACK_TOLERANCE_MS = 5 min`) y bloqueo progresivo tras intentos fallidos (`maxFailedAttempts = 10`). Al expirar, exige revalidación online obligatoria.
- **Autorización online**:
  - Ningún acceso offline concede permisos remotos nuevos. Toda sincronización (Push/Pull) requiere JWT vigente o cookie HttpOnly válida verificada por el backend (`JwtAuthService`, `AuthController`, `RanchAccessService`).
  - Al recuperar conectividad desde `offline-local`, `AuthService.revalidateOfflineSessionOnline()` consulta `POST /api/auth/revalidate` (con respaldo `GET /api/auth/session`) para confirmar estado de usuario, dispositivo, sesión y membresías vigentes sobre ranchos.

---

## 2. Ciclo de Vida de JWT, Refresh Tokens y Almacenamiento Seguro

- **Almacenamiento exclusivo en `AuthTokenStore`** (`FrontEnd/src/lib/auth-storage.ts`):
  - El access token JWT y el refresh token residen exclusivamente en memoria + `sessionStorage`.
  - **Jamás** se escriben tokens ni contraseñas en `localStorage` ni en `IndexedDB`.
  - `farmbovi_session_user` y `farmbovi_session_meta` guardan solo el UUID de la cuenta y la expiración. Perfil, configuración y membresías de la sesión activa se mantienen en memoria.
- **Expiración y renovación segura**:
  - `apiRequest` detecta JWT expirado antes de golpear endpoints protegidos e intenta renovación single-flight (`POST /api/auth/refresh` con rotación de refresh token).
  - `AuthService.bootstrapSession()` y `scheduleExpirationTimer` intentan renovación silenciosa si existe `refreshToken` y conectividad antes de cerrar la sesión. Si la renovación falla, cierra la sesión **sin borrar operaciones pendientes en Outbox**.
- **Sanitización de logs** (`FrontEnd/src/lib/security/log-sanitizer.ts`):
  - `redactSensitiveText` / `sanitizeErrorForLog` ocultan JWTs, cabeceras `Bearer`, `refreshToken`, `password`/`contrasena` y `pin` antes de emitir logs.

---

## 3. Aislamiento por Usuario y Rancho (Outbox, Entidades y Checkpoints)

- **Identidad en Outbox y Checkpoints**:
  - `LocalOutboxQueue.idUsuario` y `LocalSyncCheckpoint.idUsuario` se estampan automáticamente con el usuario activo al crearse.
  - `CheckpointRepository.extractCursorForRanch()` nunca reutiliza un cursor perteneciente a otro `idUsuario`.
- **Prohibición de envío bajo identidad ajena (`PushSyncEngine`)**:
  - Antes de reconciliar o enviar cualquier operación, `PushSyncEngine` verifica `op.idUsuario === currentUserId`. Si difiere (incluso si ambos usuarios comparten el mismo rancho), la operación se omite (`FOREIGN_USER_SKIPPED`) sin llamadas HTTP y se conserva intacta para su creador original.
- **Aislamiento de base de datos al iniciar/cerrar sesión**:
  - Cada cuenta utiliza `FarmBoviLocalDB_<idUsuario>` con independencia de su PIN o Passkey. La PWA activa la base antes de montar los módulos privados y de notificar al coordinador de sincronización.
  - Al salir o cambiar de identidad, se cierra el contexto anterior, se cancelan las solicitudes asociadas y se descartan respuestas tardías de Sync y multimedia. La API coteja `X-Expected-User-Id` con la identidad autenticada cuando lo envía la PWA. Ante una discordancia responde `401 AUTH_ACCOUNT_CHANGED` antes de procesar la solicitud.
  - `AuthService.logout()` funciona también **sin conexión**, limpia todos los tokens, bloquea la base aislada activa (`DatabaseManager.lockActiveDatabase()` / `OfflineUnlockService.lockSession`) y **conserva íntegras todas las operaciones no confirmadas en Outbox**.
  - `ProfilePage` informa explícitamente al usuario cuando existen operaciones pendientes antes de cerrar sesión.

### Recuperación de la base compartida

El arranque inspecciona la base compartida `FarmBoviLocalDB`. Importa operaciones con titular explícito y coherente en todo el historial de la entidad, junto con la fila pendiente y los conflictos vinculados. Conserva UUID, `idOperacion`, payloads y estados. La importación y su marcador se confirman en la misma transacción. Ante una colisión, el registro operativo más reciente de la cuenta conserva prioridad.

El historial comprobado se copia al almacén `historicalArchive` de la cuenta con cifrado autenticado. Tras confirmar la copia, la migración compara la huella de los registros y bytes de la fotografía con el original antes de retirarlo. Un conflicto huérfano, una identidad discordante o un vínculo contradictorio con la operación impiden atribuir todo el grupo. Ninguna ruta de la PWA activa la base compartida como base de trabajo.

#### Resguardo y recuperación autorizada

1. Conserva el perfil original y registra el origen HTTPS exacto, navegador, versión y equipo. Con el navegador y la PWA cerrados, guarda una copia del perfil o contenedor de datos del sitio en un volumen cifrado y de acceso restringido. Registra la huella SHA-256 del respaldo y guarda su clave fuera de la cuenta de la PWA.
2. Con autorización específica del propietario, verifica la huella y abre una copia en un perfil de prueba aislado, con el mismo navegador y origen, sin sincronizar con la API. Comprueba el catálogo de almacenes, los conteos, los UUID y las huellas de las fotografías. Guarda en la evidencia únicamente identificadores autorizados, conteos y huellas.
3. Contrasta los datos de dominio disponibles en el servidor antes de considerar una importación. Para Outbox, conflictos y fotografías locales, coteja cada UUID y relación con evidencia de identidad, del rancho y de los recibos. Registra qué titular y qué operación autoriza el propietario antes de hacer cualquier cambio.
4. Conserva los grupos cuya titularidad siga incierta. Incluyen filas de caché sin operaciones, Outbox, conflictos, fotografías con sus bytes y cursores antiguos. La base compartida guarda esos contenidos en texto plano dentro del perfil. El cifrado del respaldo depende del custodio que designe el propietario. Una clave de una cuenta ordinaria vincularía el archivo a esa cuenta.

### Recuperación transaccional de Outbox

La recuperación tras una interrupción selecciona y actualiza las operaciones en una misma transacción. Los envíos iniciados pasan a `unknown_result` conservando el `idOperacion`, para consultar su recibo antes de reintentar. Una baja solicitada mientras se envía el alta de un registro conserva las dos operaciones. El recibo del alta encadena la versión de la baja y el expediente conserva su UUID. La detección de duplicados usa el tipo de entidad y su UUID, y un alta repetida preserva cualquier baja lógica existente.

### Bloqueo de una cuenta enrolada

El bloqueo cierra el contexto local, descarta las claves en memoria y guarda el estado de bloqueo en la bóveda IndexedDB. La PWA consulta ese estado antes de restaurar una sesión online. El inicio de sesión explícito o un desbloqueo local válido permite abrir de nuevo la cuenta. El temporizador conserva la última interacción de esa cuenta durante recargas de la pestaña y comprueba el plazo al volver al primer plano. Cambiar el foco no cuenta como interacción.

La PWA instalada mantiene el acceso local en memoria mientras la instancia siga abierta. Cerrar o recargar la ventana requiere un nuevo desbloqueo local si la cuenta carece de una sesión online válida. El bloqueo manual, la revocación y el vencimiento de la autorización local se siguen aplicando. El navegador en modo pestaña conserva el bloqueo por inactividad. La aplicación instalada inicia con una pantalla de carga y dirige al usuario al inicio de sesión o al desbloqueo aplicable. Los JWT nuevos tienen cuatro horas de vigencia predeterminada.

Una Passkey abre el acceso local cuando su autenticador devuelve PRF. Sin PRF se usa el PIN. Una cuenta enrolada en una versión anterior puede vincular su PIN en Perfil tras iniciar sesión online si el navegador ya protegió el dominio con otra credencial del mismo dispositivo.

### Cifrado de IndexedDB

Las tablas de dominio, Outbox, conflictos, Checkpoints, metadatos de sincronización y archivos usan AES-256-GCM de Web Crypto. Cada escritura genera un nonce; los datos autenticados vinculan cuenta, tabla y columnas de búsqueda. Un blob usa un sobre binario ligado a la versión cifrada de su fila. La migración personal cifra las filas con su UUID y confirma el marcador en la misma transacción. Si la transacción falla por cuota o interrupción, el reintento conserva el estado anterior.

| Datos | Visibilidad residual en el perfil del navegador |
| --- | --- |
| Dominio y multimedia | Claves de registros, relaciones UUID e índices necesarios para las consultas, algunos estados, tipo de multimedia y volumen aproximado. Los aretes, textos, pesos, fotos y sus nombres quedan en los sobres. |
| Outbox y conflictos | UUID técnico de operación/entidad, clase, estado y orden de la cola. Payloads, recibos de conciliación, validaciones y detalles del conflicto quedan cifrados. |
| Bóveda y sesión | Identidad y dispositivo técnicos, alias local, fechas de validez, estado de bloqueo y envolturas. Perfil y fotografía de usuario se cifran. |
| Archivo compartido | Los registros históricos de titularidad ambigua siguen accesibles a través del perfil del navegador. Su asociación requiere evidencia adicional. |

Una sesión online válida abre el sobre de la clave de datos por HTTPS a través de `POST /api/auth/local-storage-key`. Kestrel vincula el sobre a la cuenta y a la sesión autenticada del dispositivo con ASP.NET Core Data Protection. El navegador conserva el sobre y usa la clave únicamente en memoria. El PIN o la Passkey con PRF permiten abrir una segunda envoltura local de la misma clave. Cambiar el PIN vuelve a envolver esa clave y conserva el Outbox. Las cuentas sin PIN pueden retomar sus operaciones al volver a autenticarse online. Un arranque o una recarga sin conexión exige desbloqueo local. HTTP por IP de la LAN no dispone de Web Crypto ni admite el nuevo inicio de sesión. Para una prueba en teléfono, usa HTTPS confiable.

En despliegue configura `LocalStorage__KeyRingPath` como ruta absoluta de un volumen privado y persistente. Indica también `LocalStorage__KeyEncryptionCertificatePath` con la ruta absoluta de un PFX RSA de al menos 2048 bits que incluya su clave privada. Si el PFX tiene contraseña, entrega `LocalStorage__KeyEncryptionCertificatePassword` mediante el mecanismo de secretos del entorno. En Linux el servicio exige un directorio de anillo privado y un certificado sin lectura ni escritura para otros usuarios. Comparte el material autorizado en las réplicas y respáldalo bajo control de acceso junto con base de datos y medios. El cambio de esta configuración debe conservar las claves anteriores del anillo para abrir los sobres históricos.

Si el anillo recuperado no abre un sobre, la API devuelve `LOCAL_STORAGE_ENVELOPE_UNAVAILABLE` con HTTP 400 y `Cache-Control: no-store`. La PWA conserva el sobre anterior y el Outbox cifrado. Si existe una envoltura PIN o WebAuthn PRF vigente, el titular puede desbloquear su clave original y volver a iniciar sesión o revalidar la sesión online. La PWA comprueba que la apertura o el nuevo sobre correspondan a esa misma clave antes de sustituir el sobre local. La ausencia del sobre con una base cifrada existente exige la misma recuperación. Para recuperar sin una vía de desbloqueo vigente, conserva el perfil de navegador y restaura el anillo y el registro de bóveda correspondientes. El ensayo sintético de despliegue verifica el rechazo con un anillo diferente y la restauración del sobre original.

### Custodia del historial compartido

El propietario entrega al equipo de despliegue únicamente la llave pública RSA de 3072 bits o más, codificada como Base64 DER/SPKI, en `VITE_HISTORICAL_CUSTODY_PUBLIC_KEY`. La llave privada permanece fuera de la PWA, bajo la custodia designada. La pantalla `/custodia-historica` requiere una acción explícita en el mismo perfil y origen donde existe el historial. Lee una instantánea de la base compartida, sella los registros y adjuntos con AES-256-GCM y guarda el archivo en un almacén independiente. El manifiesto cifrado vincula el esquema, las claves primarias y los registros. El sellado preserva el origen y funciona fuera de las cuentas y de la sincronización ordinaria.

Durante la entrega, registra el SHA-256 de la descarga en la solicitud de custodia autorizada por el propietario. El custodio verifica o recupera el archivo en un equipo controlado con Node 22.12 o posterior. La llave privada debe tener permisos de archivo `0600`. Cuando se proteja con contraseña, entrega `GANABIVI_CUSTODY_KEY_PASSPHRASE` en el entorno de la sesión del custodio.

```sh
node --experimental-strip-types scripts/recover-historical-custody.mjs \
  --archive /ruta/a/la-copia.gac --private-key /ruta/privada/custodio.pem \
  --sha256 HASH_AUTORIZADO_DE_LA_DESCARGA --authorization REFERENCIA_DE_AUTORIZACION \
  --audit /volumen-privado/custodia.jsonl \
  --output /volumen-privado/historial-recuperado.json
```

Omite `--output` para verificar integridad y recuperabilidad sin crear un archivo en claro. El archivo de revisión recuperado conserva el esquema, valores tipados y bytes de adjuntos en Base64. El comando escribe el resultado y su bitácora con permisos restringidos. La cuenta, los permisos del rancho y los recibos se comprueban por separado si se autoriza posteriormente una importación identificada. El retiro del historial original requiere autorización específica tras verificar el archivo bajo custodia.

---

## 4. Pérdida de Permisos / Membresía sobre un Rancho

- Cuando el servidor revoca la membresía sobre un rancho (`ranchosRevocados` en `POST /api/auth/revalidate` o ausencia en `ranchos` del usuario en `PushSyncEngine`):
  1. Se purga únicamente la caché `synced` y el checkpoint de ese rancho.
  2. Las operaciones locales no confirmadas creadas por ese usuario sobre el rancho revocado **nunca se descartan automáticamente ni se envían sin permiso**: se marcan en Outbox como `failed` (`categoriaError: 'FORBIDDEN'`, `ultimoCodigoHttp: 403`, `requiereIntervencion: true`) con explicación clara y se registra el evento `RANCH_MEMBERSHIP_REVOKED`.
