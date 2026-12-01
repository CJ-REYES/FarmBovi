# 27. Autenticación Local Offline en GanaBivi PWA (WebAuthn Passkeys, PIN PBKDF2 y Cifrado AES-256-GCM)

> **Arquitectura 100% PWA:** GanaBivi opera exclusivamente como Progressive Web App sin Tauri 2, Capacitor ni contenedores nativos.

---

## 1. Separación estricta: Autenticación Online vs. Desbloqueo Local Offline

| Dimensión | A. Autenticación Online (Servidor) | B. Desbloqueo Local Offline (PWA) |
|---|---|---|
| **Validador** | Backend ASP.NET Core (`.NET 10`) | Bóveda criptográfica local (`Web Crypto API` + `WebAuthn` + `IndexedDB`) |
| **Credencial** | Correo + contraseña (`POST /api/auth/login`) | Passkey/WebAuthn registrada o PIN local (6–12 dígitos) |
| **Token resultante** | JWT real (Bearer / Cookie HttpOnly) | **Ningún JWT** (`authMode: 'offline-local'`, `token: ''`) |
| **Alcance** | Solicitudes protegidas a `/api/*`, sincronización Push/Pull | Lectura/escritura local en `FarmBoviLocalDB_<userId>` y encolado en Outbox |
| **Caducidad** | Expiración del JWT en servidor | Ventana configurable de 1 hora a 30 días, con 7 días por defecto y detección de retrocesos del reloj |

**Invariante de seguridad:** El desbloqueo local **jamás** genera, firma ni simula un JWT, ni sustituye la verificación del backend. Al recuperar conectividad, la sincronización exige una sesión online válida contra el servidor.

---

## 2. Flujo de Primer Inicio de Sesión y Enrolamiento Local

1. El usuario inicia sesión con conexión a Internet mediante correo y contraseña.
2. El backend valida credenciales y devuelve perfil, permisos y ranchos autorizados.
3. GanaBivi inicializa el espacio local de esa cuenta (`FarmBoviLocalDB_<userId>`).
4. **Solo tras una sesión online exitosa** (nunca en modo `offline-local`), se ofrece configurar:
   - **PIN local** (6–12 dígitos, rechazando secuencias triviales como `123456` o dígitos repetidos).
   - **Passkey / WebAuthn** cuando el navegador y el contexto seguro (`HTTPS` o `localhost`) lo soportan.
5. Se genera un identificador estable de dispositivo (`pwa_device_id`, UUIDv4) en `GanaBiviSecurityVault` — usado solo como identificador de trazabilidad, **nunca** como credencial.
6. Se genera una clave **DEK AES-256-GCM** para la bóveda de esa cuenta y se cifra el perfil privado. La clave del dominio offline se conserva en un sobre separado. Se registra `lastOnlineAuthAtUtc` y `offlineExpiresAtUtc`.

---

## 3. Passkeys y WebAuthn (`FrontEnd/src/lib/security/webauthn-local.ts`)

### Registro
- Genera desafío aleatorio criptográfico de 32 bytes (`crypto.getRandomValues`).
- Configura `rp.id = window.location.hostname`, `pubKeyCredParams` con `ES256 (-7)` y `RS256 (-257)` y `userVerification: 'preferred'`.
- Valida `clientDataJSON` (`type === 'webauthn.create'`, coincidencia exacta de `challenge` y `origin`) y `authenticatorData` (`rpIdHash === SHA-256(rpId)` y flag `UP`).
- Extrae **únicamente la clave pública SPKI** (`getPublicKey()`) y verifica que `crypto.subtle.importKey` la importa correctamente. Jamás extrae ni almacena claves privadas.
- Si el autenticador soporta la extensión WebAuthn `prf`, envuelve una copia secundaria de la DEK con `HKDF-SHA256 + AES-256-GCM`.

### Verificación offline
1. Comprueba que exista credencial registrada y que la autorización offline no haya caducado ni sido bloqueada.
2. Genera un nuevo desafío aleatorio de 32 bytes.
3. Solicita assertion mediante `navigator.credentials.get()`.
4. Valida `clientDataJSON` (`type === 'webauthn.get'`, `challenge`, `origin`), `authenticatorData` (`rpIdHash`, `UP`, `UV` cuando aplica y progresión monotónica de `signCount`).
5. Verifica criptográficamente la firma sobre `authenticatorData || SHA-256(clientDataJSON)` mediante `crypto.subtle.verify` (convirtiendo firmas ECDSA ASN.1 DER a IEEE P1363 para P-256).

### Requisitos de compatibilidad WebAuthn

- En Windows, Linux, macOS, Android, iPhone y iPad, verifica la combinación específica de navegador, versión y autenticador. El desbloqueo con Passkey necesita una credencial disponible sin conexión y la salida `prf`. El PIN ofrece el acceso local cuando el autenticador carece de PRF.
- En una IP de la LAN con HTTP, abre la PWA mediante un origen HTTPS con certificado confiable para acceder al cifrado local y a WebAuthn. `localhost` sirve para desarrollo en el mismo equipo.
- Las pruebas automatizadas ejercitan autenticadores virtuales con PRF y sin PRF. La validación de hardware sigue pendiente. Registra el dispositivo, navegador, versión, SHA y modo de instalación. Configura el PIN y la Passkey online, cierra la aplicación y reábrela sin conexión. Verifica el desbloqueo con PRF o la alternativa por PIN, además del bloqueo y la caducidad.

---

## 4. PIN Local y Derivación de Claves (`FrontEnd/src/lib/security/local-crypto.ts`)

### Evaluación Argon2id vs. PBKDF2 (Web Crypto)
- **Argon2id** ofrece superior resistencia a hardware especializado (ASIC/GPU), pero los navegadores aún no exponen Argon2id de forma nativa en Web Crypto API; incorporarlo en una PWA exige empaquetar un binario WASM de terceros y añadir peso al precache.
- Las envolturas nuevas usan **`PBKDF2-HMAC-SHA256` con 600 000 iteraciones** mediante Web Crypto API y un **salt aleatorio de 128 bits (16 bytes)** por envoltura. Al abrir un sobre anterior, el código utiliza las iteraciones registradas en ese sobre. Al cambiar el PIN se crea un nuevo sobre con la configuración vigente.
- **Jamás** se usa SHA-256 simple ni se guarda el PIN en texto plano.

### Protección contra fuerza bruta persistida en IndexedDB
- Los intentos fallidos (`failedAttempts`), los retrasos progresivos (`15s → 30s → 60s → 300s → 900s`) y el bloqueo definitivo al alcanzar **10 intentos fallidos** (`locked_out`) se persisten en `GanaBiviSecurityVault` (IndexedDB).
- Manipular el estado en memoria de React o borrar `localStorage` **no** restablece los contadores ni permite descifrar la DEK, porque la llave sigue criptográficamente envuelta con AES-256-GCM.
- Adicionalmente, se verifica `lastMonotonicClockMs`: un retroceso de reloj mayor a 5 minutos marca `clock_tampered` y exige revalidación online.

---

## 5. Cifrado de Datos Locales, Rotación y Recuperación

- **Algoritmo:** `AES-256-GCM` con clave **DEK** de 256 bits independiente por cuenta (`userId`), nonce (IV) aleatorio único de 12 bytes por operación y AAD (`ganabivi:v1:<userId>:k<version>:<purpose>`).
- **Sin secretos en `localStorage`:** Ni el PIN, ni la DEK, ni el JWT se guardan jamás en `localStorage`.
- **Rotación de la bóveda.** `OfflineUnlockService.rotateDataKey` incrementa `keyVersion`, genera una nueva DEK y vuelve a cifrar el perfil privado. Vuelve a envolver la misma clave de los datos de dominio si existe un sobre local, de modo que se conserva el acceso a la base y al Outbox. La operación retira la envoltura PRF de la versión anterior.
- **Recuperación ante pérdida de PIN o Passkey.** Inicia sesión por HTTPS en el mismo perfil y origen de la PWA. La API puede abrir el sobre de datos online cuando conserva el anillo de ASP.NET Core Data Protection y la cuenta y el dispositivo coinciden. Configura de nuevo el PIN desde Perfil. El acceso por Pull repone el padrón del servidor y los cambios pendientes permanecen en la base del navegador mientras se conserve ese perfil y su clave. [Recuperación y resguardo de las claves](12-seguridad-autenticacion-offline.md#cifrado-de-indexeddb).

### Limitaciones honestas del modelo de amenazas en navegador web
IndexedDB **no** es un almacén seguro aislado por hardware (a diferencia de Secure Enclave / StrongBox):
- **Sí protege contra:** acceso casual al equipo bloqueado, lectura directa en texto plano del perfil/ranchos privados sin el PIN, reutilización de registros entre cuentas distintas y ataques automatizados simples de fuerza bruta en la UI.
- Un XSS activo mientras la clave está en memoria, el malware con acceso al perfil y un atacante que captura la memoria del dispositivo pueden acceder a los datos. Quien copia una envoltura puede probar un PIN corto fuera de la aplicación y eludir el contador de intentos de la PWA. El PIN tiene un mínimo de seis dígitos. Usa el bloqueo del sistema operativo y una Passkey compatible para complementar el PIN.
