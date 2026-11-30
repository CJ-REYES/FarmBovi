# 12. Seguridad de Autenticación Offline, Aislamiento Multiusuario y Ciclo de Vida JWT

Este documento consolida la auditoría y endurecimiento de la autenticación offline-first en FarmBovi / GanaBivi (`fix/offline-auth-hardening`).

---

## 1. Separación entre Autenticación Offline y Autorización Online

- **Acceso offline local (`authMode: 'offline-local'`)**:
  - Disponible únicamente para cuentas previamente autenticadas online y enroladas en el dispositivo (`OfflineUnlockService` + `GanaBiviSecurityVault`, cifrado con `PBKDF2-HMAC-SHA256` 310,000 iteraciones + `AES-256-GCM` y/o Passkey WebAuthn).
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
  - `farmbovi_session_user` en `sessionStorage` almacena la sesión con `token: ''` (sin duplicar el JWT crudo).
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

El arranque de una cuenta lee `FarmBoviLocalDB` como archivo histórico. Importa las operaciones cuyos identificadores y titular explícito son coherentes en todo el historial de la entidad. Copia la fila pendiente y los conflictos vinculados cuando el mismo historial acredita su titularidad. Conserva UUID, payloads, estados y reintentos. La importación y su marcador se confirman en una misma transacción de la base de destino. Las filas existentes de la cuenta tienen prioridad ante una colisión y la copia original queda disponible para recuperación autorizada.

El archivo compartido conserva los grupos ambiguos, sus fotografías y los cursores anteriores. El cliente comienza Pull con los checkpoints de su base personal y vuelve a consultar el servidor cuando carece de cursor. El archivo y la caché histórica en `localStorage` quedan fuera de las consultas normales de la PWA. Conserva el perfil del navegador durante una recuperación. La separación por cuenta protege los flujos de la aplicación y los cambios de identidad. El acceso a las herramientas del navegador o al perfil del sistema permite inspeccionar el almacenamiento de ese origen. El cifrado de registros ganaderos y fotografías corresponde a la protección de datos locales de la fase B.

### Recuperación transaccional de Outbox

La recuperación tras una interrupción selecciona y actualiza las operaciones en una misma transacción. Los envíos iniciados pasan a `unknown_result` conservando el `idOperacion`, para consultar su recibo antes de reintentar. Una baja solicitada mientras se envía el alta de un registro conserva las dos operaciones. El recibo del alta encadena la versión de la baja y el expediente conserva su UUID. La detección de duplicados usa el tipo de entidad y su UUID, y un alta repetida preserva cualquier baja lógica existente.

### Bloqueo de una cuenta enrolada

El bloqueo cierra el contexto local, descarta las claves en memoria y guarda el estado de bloqueo en la bóveda IndexedDB. La PWA consulta ese estado antes de restaurar una sesión online. El inicio de sesión explícito o un desbloqueo local válido permite abrir de nuevo la cuenta. El temporizador conserva la última interacción de esa cuenta durante recargas de la pestaña y comprueba el plazo al volver al primer plano. Cambiar el foco no cuenta como interacción.

La PWA instalada mantiene el acceso local en memoria mientras la instancia siga abierta. Cerrar o recargar la ventana requiere un nuevo desbloqueo local si la cuenta carece de una sesión online válida. El bloqueo manual, la revocación y el vencimiento de la autorización local se siguen aplicando. El navegador en modo pestaña conserva el bloqueo por inactividad. La aplicación instalada inicia con una pantalla de carga y dirige al usuario al inicio de sesión o al desbloqueo aplicable. Los JWT nuevos tienen cuatro horas de vigencia predeterminada.

Una Passkey desbloquea el perfil cifrado cuando el autenticador entrega PRF y la bóveda puede abrir el sobre de la clave de datos. Si falta esa capacidad, la PWA exige el PIN. Los respaldos históricos en claro quedan conservados para una migración autorizada. Una sesión online sin la clave local conserva el vencimiento anterior del perfil cifrado. Para renovar el acceso en ese caso, el usuario puede actualizar el PIN en Perfil tras iniciar sesión online.

### Inventario previo al cifrado integral

| Almacén | Contenido privado | Metadatos de consulta y exposición |
| --- | --- | --- |
| Dexie de dominio | Ranchos, lotes, aretes, expedientes, movimientos, genealogía, alimentación, sanidad, tratamientos, reproducción, pesajes y alertas | UUID, rancho, fechas y relaciones permiten consultar por ámbito y ordenar. Esas claves revelan volumen y vínculos. Las etiquetas, nombres y campos de búsqueda exigen su propia revisión de índices. |
| Multimedia y análisis | Blob, nombre, checksum, metadatos de captura, rutas, resultados y relación con el expediente | UUID, estado y ámbito permiten programar trabajos. Un checksum visible revela archivos iguales. Las copias por actualizar incluyen fotos pendientes de envío o baja. |
| Outbox, conflictos y checkpoints | Payloads, mensajes del servidor, versiones, resultados y cursores | Tipo de entidad, identificador, estado, intento y fecha de reintento gobiernan la cola. Los índices pueden revelar ritmo de actividad por rancho o entidad. |
| Bóveda y sesión | Perfil cifrado, sobres de PIN y PRF, historial de seguridad y copias históricas. Los metadatos de sesión aún incluyen nombre, correo y ranchos | Los sobres, su versión y los parámetros de derivación permiten desbloquear. Los identificadores de cuenta, dispositivo y la fecha límite se deben minimizar en los almacenes de sesión. |
| Historial y cachés | Base compartida histórica, registros de titularidad ambigua y referencias de caché | El archivo de recuperación queda fuera de las consultas normales. Su titularidad y la disponibilidad de claves determinan qué registros pueden migrarse. |

Antes de cambiar el esquema se deben comprobar el acceso por índices, la recuperación de operaciones y el tamaño de los archivos. La confirmación de una migración debe ocurrir después de verificar que se puede descifrar la copia. El diseño debe proteger cuentas online sin PIN y preservar los cambios offline existentes con un mecanismo de recuperación autorizado.

---

## 4. Pérdida de Permisos / Membresía sobre un Rancho

- Cuando el servidor revoca la membresía sobre un rancho (`ranchosRevocados` en `POST /api/auth/revalidate` o ausencia en `ranchos` del usuario en `PushSyncEngine`):
  1. Se purga únicamente la caché `synced` y el checkpoint de ese rancho.
  2. Las operaciones locales no confirmadas creadas por ese usuario sobre el rancho revocado **nunca se descartan automáticamente ni se envían sin permiso**: se marcan en Outbox como `failed` (`categoriaError: 'FORBIDDEN'`, `ultimoCodigoHttp: 403`, `requiereIntervencion: true`) con explicación clara y se registra el evento `RANCH_MEMBERSHIP_REVOKED`.
