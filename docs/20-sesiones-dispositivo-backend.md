# Sesiones por Dispositivo, Rotación de Refresh Tokens y Revalidación — Backend .NET 10

Este documento detalla la extensión del sistema de autenticación de GanaBivi para gestionar **dispositivos autenticados**, **sesiones individuales por dispositivo**, **rotación segura de refresh tokens con detección de reutilización**, **revocación inmediata** (incluyendo bloqueo de sincronización Push/Pull) y **revalidación post-offline**.

---

## 1. Modelo Relacional y Migración Reversible EF Core

Se agregaron cuatro entidades en `BackEnd/Models/` y se configuraron en `BackEnd/Data/FarmDbContext.cs` con claves primarias `Guid`, claves foráneas con `DeleteBehavior.Restrict`, índices únicos y control de concurrencia optimista (`VersionRegistro`), generándose la migración reversible [20261127080535_AddDeviceSessionsAndSecurityEvents.cs](file:///home/patroclo/Proyectos/ProyectoGanader/BackEnd/Migrations/20261127080535_AddDeviceSessionsAndSecurityEvents.cs):

| Tabla | Propósito | Restricciones e índices clave |
| :--- | :--- | :--- |
| **`DispositivoUsuario`** | Dispositivos lógicos registrados por cada usuario (`IdentificadorCliente`, `NombreDispositivo`, `Plataforma`, `VersionApp`, `Estado`). Nunca es credencial por sí solo. | `UNIQUE (IdUsuario, IdentificadorCliente)`, `INDEX (IdUsuario, Estado)`, FK `Usuario` (`Restrict`) |
| **`SesionDispositivo`** | Sesión activa o histórica vinculada a `(IdUsuario, IdDispositivoUsuario)` con `FamiliaTokenId`, `RefreshTokenHash` (`char(64)`), `ExpiraEnUtc` y `VersionRegistro` (concurrency token). | `UNIQUE (RefreshTokenHash)`, `INDEX (IdUsuario, Estado)`, `INDEX (IdDispositivoUsuario, Estado)`, `INDEX (FamiliaTokenId)` |
| **`TokenRenovacionHistorial`** | Historial de hashes SHA-256 de refresh tokens previamente rotados o revocados para detectar reutilización. | `UNIQUE (TokenHash)`, `INDEX (FamiliaTokenId)`, `INDEX (IdSesion)` |
| **`EventoSeguridadSesion`** | Bitácora persistente de eventos relevantes de seguridad (`LOGIN_SUCCESS`, `LOGIN_FAILED`, `SESSION_REFRESHED`, `REFRESH_TOKEN_REUSE_DETECTED`, `SESSION_REVOKED`, `ALL_SESSIONS_REVOKED`, `DEVICE_REVOKED`, `PASSWORD_CHANGED_SESSIONS_REVOKED`, `USER_DEACTIVATED_SESSIONS_REVOKED`, `RANCH_PERMISSION_CHANGED`, `RANCH_PERMISSION_REVOKED`, `OFFLINE_REVALIDATION_*`). | `INDEX (IdUsuario, OcurrioEnUtc)`, `INDEX (TipoEvento, OcurrioEnUtc)`, `INDEX (IdSesion)` |

---

## 2. Diseño de Endpoints (Sin Duplicación)

Se extendieron los endpoints existentes de `AuthController` sin romper contratos previos y se agregaron únicamente las operaciones nuevas necesarias bajo `/api/auth`:

| Método y Ruta | Autorización | Operación |
| :--- | :---: | :--- |
| `POST /api/auth/login` *(extendido)* | `[AllowAnonymous]` | Valida credenciales, registra/actualiza `DispositivoUsuario`, crea `SesionDispositivo`, emite JWT con claims `sid` (y `device_id` cuando se declara) + `RefreshToken` opaco (almacenado solo como SHA-256) + `FechaServidorUtc`. |
| `GET /api/auth/session` *(extendido)* | `[Authorize]` | Consulta estado de autenticación, valida sesión/dispositivo/usuario activos, actualiza `UltimaRevalidacionUtc` y devuelve ranchos/permisos vigentes desde BD. |
| `POST /api/auth/logout` *(extendido)* | `[AllowAnonymous]` | Cierra sesión del dispositivo actual revocando la `SesionDispositivo` (por `sid` o `RefreshToken`), limpia cookies y audita `DEVICE_LOGOUT`. |
| `POST /api/auth/devices/register` *(nuevo)* | `[Authorize]` | Registra o actualiza metadatos de un dispositivo autenticado (rechaza dispositivos revocados con `403 AUTH_DEVICE_REVOKED`). |
| `GET /api/auth/sessions` *(nuevo)* | `[Authorize]` | Lista todas las sesiones y dispositivos del usuario autenticado indicando `esSesionActual` (sin exponer hashes). |
| `POST /api/auth/refresh` *(nuevo)* | `[AllowAnonymous]` *(credencial: refresh token)* | Rota el refresh token de forma atómica, archiva el hash anterior en `TokenRenovacionHistorial`, detecta reutilización de tokens revocados/rotados (`401 AUTH_REFRESH_TOKEN_REUSE` revocando toda la familia) y emite nuevo JWT + nuevo refresh token. |
| `POST` / `DELETE /api/auth/sessions/{idSesion}` *(nuevo)* | `[Authorize]` | Revoca una sesión individual propiedad del usuario autenticado (`404` si pertenece a otro usuario). |
| `POST /api/auth/sessions/revoke-all` *(nuevo)* | `[Authorize]` | Revoca todas las sesiones del usuario (`incluirActual: true/false`). |
| `POST /api/auth/devices/{idDispositivoUsuario}/revoke` *(nuevo)* | `[Authorize]` | Revoca un dispositivo y todas sus sesiones activas. |
| `POST /api/auth/revalidate` *(nuevo)* | `[Authorize]` | Revalidación integral post-offline: valida cuenta activa, sesión activa, dispositivo autorizado, recalcula ranchos reales desde BD, identifica `ranchosRevocados` y autoriza explícitamente `permitirSincronizacion`. |
| `GET /api/auth/security-events` *(nuevo)* | `[Authorize]` | Consulta hasta 100 eventos recientes de seguridad del usuario autenticado. |

---

## 3. Reglas de Seguridad y Cumplimiento en Tiempo Real

1. **Almacenamiento seguro de refresh tokens:** se generan con `RandomNumberGenerator.GetBytes(32)` (256 bits CSPRNG) y en base de datos se guarda exclusivamente su **hash SHA-256 hexadecimal** (`char(64)`).
2. **Rotación atómica y concurrencia:** cada llamada a `POST /api/auth/refresh` ejecuta bajo bloqueo por hash + transacción relacional + token de concurrencia optimista (`VersionRegistro`) + índice único en `TokenRenovacionHistorial.TokenHash`. Ante solicitudes concurrentes con el mismo token, únicamente una rota con éxito y el resto es rechazado con `401`, registrando `REFRESH_TOKEN_REUSE_DETECTED`.
3. **Detección de reutilización:** presentar cualquier refresh token previamente rotado o revocado revoca automáticamente todas las sesiones de esa `FamiliaTokenId` (invalidando incluso el último token emitido) y registra `REFRESH_TOKEN_REUSE_DETECTED`.
4. **Bloqueo inmediato de Push/Pull y APIs para sesiones revocadas:** `JwtBearerEvents.OnTokenValidated` en [JwtAuthService.cs](file:///home/patroclo/Proyectos/ProyectoGanader/BackEnd/Services/JwtAuthService.cs) valida en tiempo real el claim `sid` contra `IDeviceSessionService.ValidateActiveSessionAsync(...)`. Si la sesión expiró o fue revocada, o el dispositivo fue revocado, o la cuenta fue desactivada, **todo endpoint protegido —incluyendo `POST /api/sync/operaciones` (Push) y `GET /api/sync/cambios` (Pull)— responde inmediatamente `401 Unauthorized`** con `ProblemDetails` RFC 7807 (`AUTH_SESSION_REVOKED`, `AUTH_SESSION_EXPIRED`, `AUTH_DEVICE_REVOKED`, `AUTH_ACCOUNT_INACTIVE`).
5. **Invalidación automática por eventos críticos:**
   - **Cambio de contraseña del titular.** `PUT /api/usuarios/me/contrasena` y la ruta de compatibilidad `PUT /api/usuarios/{id}` exigen la contraseña actual y una nueva distinta. El cambio y la revocación de las demás sesiones activas del titular se guardan juntos (`PASSWORD_CHANGED_SESSIONS_REVOKED`).
   - **Cambio, reactivación o revocación de membresía.** REST y Sync consultan los permisos vigentes del rancho con cada solicitud. Tras una baja, Push, Pull, la consulta de recibos y los endpoints REST del rancho quedan bloqueados aunque el JWT siga vigente. Las sesiones globales y los permisos de los demás ranchos permanecen disponibles. Un cambio registra `RANCH_PERMISSION_CHANGED` o `RANCH_PERMISSION_REVOKED` cuando corresponde. La bitácora y la mutación se guardan juntas. La PWA obtiene las membresías vigentes en la revalidación de sesión.
6. **Integración post-offline en Frontend ([auth.service.ts](file:///home/patroclo/Proyectos/ProyectoGanader/FrontEnd/src/services/auth.service.ts)):**
   - La PWA nunca almacena el `refreshToken` ni el JWT en `localStorage` ni en `IndexedDB` (usa cookie HttpOnly + memoria/`sessionStorage`).
   - Al recuperar conectividad, revalida/rota contra el Backend antes de disparar `SyncScheduler.triggerSync('online_recovered')`. Si la sesión fue revocada, limpia los tokens locales, exige reautenticación online y **conserva intactas las operaciones pendientes en Outbox sin eliminarlas silenciosamente**.
