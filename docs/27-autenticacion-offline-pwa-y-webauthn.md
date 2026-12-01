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
| **Caducidad** | Expiración del JWT en servidor | Ventana configurable (24 h – 30 días, por defecto 7 días) + reloj monotónico |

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
6. Se genera una clave **DEK AES-256-GCM** exclusiva para esa cuenta, se cifra el payload privado del perfil/ranchos/configuración y se registra `lastOnlineAuthAtUtc` y `offlineExpiresAtUtc`.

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

### Diferencias reales de WebAuthn offline por plataforma y navegador

| Plataforma / Navegador | Autenticador de plataforma offline | Extensión `prf` | Respaldo obligatorio |
|---|---|---|---|
| **Windows 10/11 (Chrome / Edge)** | Windows Hello (PIN / rostro / huella) funciona offline | Soportada en Chromium moderno con llaves/autenticadores compatibles | PIN local PBKDF2 |
| **Android (Chrome / Edge / Samsung)** | Biometría del dispositivo / gestor de credenciales (las Passkeys locales funcionan offline; Passkeys sincronizadas en nube pueden requerir caché previa) | Parcial según proveedor | PIN local PBKDF2 |
| **macOS / iOS / iPadOS (Safari 16+)** | Touch ID / Face ID funcionan offline para credenciales locales en llavero | Soportada en Safari 18+ en hardware compatible | PIN local PBKDF2 |
| **Linux (Chrome / Firefox)** | Sin autenticador biométrico integrado por defecto; admite llaves FIDO2 USB/NFC o Passkeys del gestor | Parcial | PIN local PBKDF2 |
| **HTTP por IP local (no seguro)** | **Bloqueado por especificación WebAuthn** | No disponible | Acceso por HTTPS + PIN local |

---

## 4. PIN Local y Derivación de Claves (`FrontEnd/src/lib/security/local-crypto.ts`)

### Evaluación Argon2id vs. PBKDF2 (Web Crypto)
- **Argon2id** ofrece superior resistencia a hardware especializado (ASIC/GPU), pero los navegadores aún no exponen Argon2id de forma nativa en Web Crypto API; incorporarlo en una PWA exige empaquetar un binario WASM de terceros y añadir peso al precache.
- **Decisión técnica:** Utilizar **`PBKDF2-HMAC-SHA256` nativo de Web Crypto API con 310,000 iteraciones** (recomendación OWASP vigente para PBKDF2-HMAC-SHA256) y **salt criptográfico único de 128 bits (16 bytes)** por cuenta y por rotación.
- **Jamás** se usa SHA-256 simple ni se guarda el PIN en texto plano.

### Protección contra fuerza bruta persistida en IndexedDB
- Los intentos fallidos (`failedAttempts`), los retrasos progresivos (`15s → 30s → 60s → 300s → 900s`) y el bloqueo definitivo al alcanzar **10 intentos fallidos** (`locked_out`) se persisten en `GanaBiviSecurityVault` (IndexedDB).
- Manipular el estado en memoria de React o borrar `localStorage` **no** restablece los contadores ni permite descifrar la DEK, porque la llave sigue criptográficamente envuelta con AES-256-GCM.
- Adicionalmente, se verifica `lastMonotonicClockMs`: un retroceso de reloj mayor a 5 minutos marca `clock_tampered` y exige revalidación online.

---

## 5. Cifrado de Datos Locales, Rotación y Recuperación

- **Algoritmo:** `AES-256-GCM` con clave **DEK** de 256 bits independiente por cuenta (`userId`), nonce (IV) aleatorio único de 12 bytes por operación y AAD (`ganabivi:v1:<userId>:k<version>:<purpose>`).
- **Sin secretos en `localStorage`:** Ni el PIN, ni la DEK, ni el JWT se guardan jamás en `localStorage`.
- **Rotación de claves:** Disponible desde *Configuración → Acceso Offline* y *Perfil* (`OfflineUnlockService.rotateDataKey`), incrementa `keyVersion`, genera una nueva DEK, re-cifra los datos privados con nuevo nonce y re-envuelve la clave con nuevo salt PBKDF2.
- **Recuperación ante pérdida de PIN o Passkey:** El usuario pulsa *"Iniciar sesión con Internet / Recuperar acceso"*, se autentica contra el backend ASP.NET Core con correo y contraseña, restablece su PIN/Passkey desde *Configuración → Acceso Offline* y resincroniza su padrón vía Pull sin perder los datos maestros del servidor.

### Limitaciones honestas del modelo de amenazas en navegador web
IndexedDB **no** es un almacén seguro aislado por hardware (a diferencia de Secure Enclave / StrongBox):
- **Sí protege contra:** acceso casual al equipo bloqueado, lectura directa en texto plano del perfil/ranchos privados sin el PIN, reutilización de registros entre cuentas distintas y ataques automatizados simples de fuerza bruta en la UI.
- **NO protege contra:** un ataque **XSS activo** ejecutándose mientras la cuenta ya está desbloqueada (cuando la DEK vive en RAM), malware/extensiones maliciosas con acceso total al perfil del navegador, o un atacante con acceso root/físico que capture memoria en tiempo de ejecución o realice fuerza bruta offline ilimitada sobre un PIN corto extraído de IndexedDB (por ello el mínimo es 6 dígitos con 310,000 iteraciones PBKDF2 y se recomienda combinar con Passkey/bloqueo del sistema operativo).
