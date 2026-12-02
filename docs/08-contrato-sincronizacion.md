# Contrato de sincronización

La rama conserva el Login y el endpoint Pull de `inicio-sesion`, e integra Push y auditoría con la implementación de `develop`. Los dos flujos comparten el historial `CambioServidor`.

## Autenticación y autorización

Toda la API exige autenticación JWT mediante una política global (`FallbackPolicy`), con dos únicas excepciones públicas marcadas con `[AllowAnonymous]`:

- `POST /api/auth/login`
- `GET /health` (sonda de estado, sin datos de negocio)

`POST /api/auth/login` recibe:

```json
{ "correo": "angel@example.com", "contrasena": "..." }
```

Respuesta exitosa (`200 OK`):

```json
{
  "token": "eyJhbGciOiJIUzI1NiIs...",
  "expiraEn": "2026-11-18T04:00:00Z",
  "idUsuario": "11111111-1111-4111-8111-111111111111",
  "nombre": "Angel",
  "ranchos": [
    {
      "idRancho": "22222222-2222-4222-8222-222222222222",
      "nombre": "Rancho El Roble",
      "rol": "Admin"
    }
  ]
}
```

Las credenciales incorrectas o usuarios con estado distinto de `Activo` devuelven `401 Unauthorized`.

Todas las rutas protegidas requieren `Authorization: Bearer {token}`. Los tokens ausentes, malformados, con firma inválida, emisor/audiencia distintos o vencidos son rechazados con `401 Unauthorized`. El acceso a recursos de un rancho sin membresía activa devuelve `403 Forbidden`.

## CambioServidor

| Campo | Regla |
| --- | --- |
| `IdCambio` | UUID generado por el servidor. |
| `IdRancho` | Rancho propietario del dato. |
| `Entidad` | Entidad del modelo servidor. |
| `IdRegistro` | UUID del registro afectado. |
| `Operacion` | `Crear`, `Actualizar` o `Eliminar`. |
| `Version` | Versión resultante del registro; inicia en 1 y aumenta por actualización o baja. |
| `OcurrioEn` | Fecha/hora UTC asignada por el servidor. |
| `IdUsuario` | Usuario asociado al cambio, cuando está disponible. |
| `IdOperacion` / `Origen` | Identifican la operación de Push y su origen cuando aplica (`PUSH` o `API`). |
| `Antes` / `Despues` / `Datos` | Instantáneas usadas para auditoría y Pull; `Datos` es `null` en eliminaciones. |

Los cambios de una entidad y su fila `CambioServidor` se guardan en el mismo `SaveChanges`/transacción. La versión es token de concurrencia. El índice único por rancho, entidad, registro y versión evita registrar dos veces la misma versión.

## Alcance real de Pull

No todas las tablas locales de IndexedDB tienen representación en el servidor. El endpoint Pull cubre únicamente las entidades con modelo remoto existente:

| Entidad cliente (IndexedDB) | Entidad(es) Backend | Estado en Pull | Notas de mapeo |
| --- | --- | --- | --- |
| `cattle` | `Animal` | Habilitada | Campos de identificación, raza, sexo, nacimiento, lote y rancho. |
| `lots` | `Lote` | Habilitada | Nombre, capacidad y ubicación del lote. |
| `healthRecords` | `EventoSanitario` y `Tratamiento` | Habilitada | Los tratamientos se proyectan como registro sanitario usando el `IdAnimal` del evento sanitario asociado en el mismo rancho. |
| `feedingRecords` | `Alimentacion` | Habilitada | Tipo de alimento, cantidad, fecha y referencia a lote o animal. |
| `movements` | `MovimientoAnimal` | Habilitada | Animal, fecha, motivo y lotes origen/destino. |
| `alerts` | `Recordatorio` | Habilitada | Tipo, mensaje, fecha programada, prioridad y estado de lectura. |
| `weighings` | `Pesaje` | Habilitada | Proyecta `ranchId`, `idAnimal`/`cattleId`, `pesoRealKg`/`peso`, `fecha`, `fuenteBascula`, `responsable`, `observaciones`, `origenPesaje` y `createdAt`; valida que el animal pertenezca al rancho autorizado y que `pesoRealKg > 0`. |
| `genealogy` | `GenealogiaAnimal` | Habilitada | Proyecta `ranchId`, `idAnimal`/`cattleId`, `idPadre`/`padreId`, `idMadre`/`madreId`, `observaciones` y `createdAt`; valida pertenencia al rancho de animal y progenitores, impide duplicados por animal, sexo/fechas inválidas y ciclos genealógicos en Push (`POST /api/sync/operaciones`) y Pull (`GET /api/sync/cambios`). |
| `reproductionRecords` | `EventoReproductivo` | Habilitada | Proyecta `ranchId`, `idAnimal`/`cattleId`, `idSemental`, `tipo`/`evento`, `fecha`, `resultado`, `observaciones` y `createdAt`; valida pertenencia al rancho de animal y semental, compatibilidad biológica de sexo y coherencia de fechas. |
| `media` | `ArchivoMultimedia` (API `/api/media/archivos`) | No habilitada en Pull | Los archivos binarios se sincronizan mediante `MediaSyncEngine` contra `/api/media/archivos`. |

Solicitar cualquiera de las entidades no habilitadas en Pull (`media`) devuelve `400 Bad Request`.

> **Nota de alcance (`genealogy` / `GenealogiaAnimal`):** La sincronización offline-first completa de `genealogy` (Push vía `POST /api/sync/operaciones` con idempotencia por `idOperacion`, detección de duplicados por `idAnimal`, prevención de ciclos y control de concurrencia optimista + Pull incremental paginado vía `GET /api/sync/cambios?entidad=genealogy`) está habilitada y alineada con el módulo REST `/api/genealogia`.

## Pull

```http
GET /api/sync/cambios?entidad={cattle|lots|genealogy|weighings|healthRecords|feedingRecords|movements|alerts}&ranchId={uuid}&cursorOpaco={cursor-opaco}&limite={1..500}
Authorization: Bearer {token}
```

El servidor comprueba la membresía activa del usuario en el rancho. Sin token responde `401`; sin membresía activa, `403`. También acepta `idRancho` y `cursor` como alias. Si no se indica rancho, lo infiere solo cuando el usuario tiene exactamente una membresía activa (de lo contrario responde `400`). El límite predeterminado es 100 (acotado al rango 1–500). Los resultados de la entidad solicitada se ordenan de forma determinista por `(OcurrioEn, IdCambio)` para que fechas iguales no causen saltos ni duplicados entre páginas.

### Ejemplo de respuesta exitosa (`200 OK`)

```json
{
  "entidad": "cattle",
  "cambios": [
    {
      "remoteId": "33333333-3333-4333-8333-333333333333",
      "clientUuid": null,
      "operacion": "UPSERT",
      "versionServidor": 1,
      "datos": {
        "ranchId": "22222222-2222-4222-8222-222222222222",
        "areteSiniiga": "A-1",
        "gender": "Hembra"
      },
      "eliminado": false,
      "actualizadoEnServidor": "2026-11-17T10:00:00Z",
      "idOperacion": "88888888-8888-4888-8888-888888888888"
    },
    {
      "remoteId": "44444444-4444-4444-8444-444444444444",
      "clientUuid": null,
      "operacion": "DELETE",
      "versionServidor": 2,
      "datos": null,
      "eliminado": true,
      "actualizadoEnServidor": "2026-11-17T10:05:00Z",
      "idOperacion": "99999999-9999-4999-8999-999999999999"
    }
  ],
  "siguienteCursorOpaco": "MjAyNi0xMS0xN1QxMDowNTowMC4wMDAwMDAwWnw0NDQ0NDQ0NC00NDQ0LTQ0NDQtODQ0NC00NDQ0NDQ0NDQ0NDQ",
  "hayMasPaginas": false,
  "fechaServidor": "2026-11-17T10:05:01Z"
}
```

El cliente debe guardar y reenviar `siguienteCursorOpaco` sin modificarlo. Las bajas se entregan con `operacion: "DELETE"` y `eliminado: true`. Por lo general, `datos` es `null`. Una baja de movimiento puede incluir la fecha efectiva, el animal, el tipo, los lotes y la marca de transición cuando la API conserva la fila de esa versión en el rancho consultado. IndexedDB puede así conservar el límite histórico en un dispositivo que nunca descargó el alta del movimiento. El retiro de ámbito por traslado lleva `retiradoDelRancho: true` y `datos: null`.

El campo opcional `idOperacion` identifica el cambio originado por `POST /api/sync/operaciones`. La coincidencia con una operación local pendiente o en `unknown_result` permite confirmarla en la misma transacción IndexedDB y conservar las modificaciones locales posteriores. Una edición pendiente que diverge de una baja remota se conserva como conflicto para revisión.

El expediente y los reportes atribuyen raciones por lote en periodos respaldados por los movimientos y su continuidad. Una baja histórica puede cerrar un periodo acreditado. Si falta evidencia del destino, el periodo siguiente queda incierto hasta encontrar un nuevo movimiento que lo acredite. La asignación actual sirve para verificar la continuidad del último periodo. Los reportes conservan los totales registrados por lote y señalan las raciones que un filtro de animales excluyó por falta de evidencia.

### Manejo de errores y referencias inexistentes (no avanzar cursor)

- En `Tratamiento`, antes de construir un registro `healthRecords`, el servidor verifica que exista `IdEventoSanitario` en `EventosSanitarios` asociado a un animal del mismo rancho y que `FechaInicio` esté presente. Nunca se entrega un `UPSERT` con `datos: null`.
- Si ocurre un error de procesamiento en un cambio (por ejemplo `REFERENCIA_INEXISTENTE`, `DATOS_INCOMPLETOS`, `DATOS_INVALIDOS` u `OPERACION_DESCONOCIDA`):
  - Si ya se procesaron cambios válidos previos en la misma página, el servidor **corta la página justo antes del cambio fallido**, devuelve `200 OK` con esos cambios válidos, `hayMasPaginas: true` y `siguienteCursorOpaco` apuntando al último cambio válido entregado.
  - Si el cambio fallido es el primero de la página, el servidor responde `422 Unprocessable Entity` con `cursorVigente` igual al cursor recibido:

```json
{
  "codigo": "REFERENCIA_INEXISTENTE",
  "mensaje": "El evento sanitario 55555555-5555-4555-8555-555555555555 del tratamiento no existe en el rancho solicitado.",
  "entidad": "healthRecords",
  "idCambio": "66666666-6666-4666-8666-666666666666",
  "entidadServidor": "Tratamiento",
  "remoteId": "77777777-7777-4777-8777-777777777777",
  "cursorVigente": "MjAyNi0xMS0xN1QxMDowMDowMC4wMDAwMDAwWnwzMzMzMzMzMy0zMzMzLTQzMzMtODMzMy0zMzMzMzMzMzMzMzM"
}
```

El cliente no debe avanzar su cursor local ante una respuesta `422`. Una vez corregida la referencia en el servidor, el siguiente Pull desde `cursorVigente` entregará el cambio pendiente sin saltos.

## Push, reconciliación y auditoría

Push se implementa en `POST /api/sync/operaciones`; el estado idempotente de una operación individual se consulta en `GET /api/sync/operaciones/{idOperacion}` y el historial en `GET /api/sync/auditoria`. Consulta [la documentación de Push y auditoría](sync-push-auditoria.md) para el contrato detallado de validación, idempotencia y concurrencia.

### Reconciliación individual: `GET /api/sync/operaciones/{idOperacion}`

Permite al cliente verificar de forma determinista si una operación cuyo resultado HTTP quedó incierto (pérdida de respuesta, timeout, cierre abrupto de app, `5xx` o fallo al confirmar localmente) fue efectivamente aplicada por el servidor.

- **`200 OK` (`estado: "applied"`, `aplicada: true`)** — La operación existe en `RegistroSyncServidor` y pertenece a un rancho con membresía activa del usuario autenticado:
  ```json
  {
    "idOperacion": "88888888-8888-4888-8888-888888888888",
    "estado": "applied",
    "aplicada": true,
    "entidad": "Lote",
    "idRegistro": "33333333-3333-4333-8333-333333333333",
    "operacion": "Crear",
    "version": 1,
    "idCambio": "77777777-7777-4777-8777-777777777777",
    "idRancho": "22222222-2222-4222-8222-222222222222",
    "idDispositivo": "mobile-dev-01",
    "aplicadoEn": "2026-11-28T10:00:00Z",
    "eliminado": false,
    "datos": { "...": "..." },
    "consultadoEn": "2026-11-28T10:05:00Z"
  }
  ```
- **`404 Not Found` estructurado (`estado: "not_found"`, `aplicada: false`)** — El servidor confirmó autoritativamente que la operación **no** fue persistida:
  ```json
  {
    "idOperacion": "88888888-8888-4888-8888-888888888888",
    "estado": "not_found",
    "aplicada": false,
    "consultadoEn": "2026-11-28T10:05:00Z"
  }
  ```
  > **Regla de seguridad del cliente:** Solo un `404` con JSON válido que contenga `idOperacion` coincidente, `estado === "not_found"` y `aplicada === false` habilita reenvío seguro (`retryable`). Un `404` HTML/genérico de proxy, `5xx`, timeout o corte de red se clasifica como resultado indeterminado (`UNKNOWN`) y conserva la operación en `unknown_result` para consultarla nuevamente.
- **`401 Unauthorized` / `403 Forbidden`**: Sin JWT válido o sin membresía activa en el rancho de la operación.

### Ciclo de vida canónico de operaciones en Outbox (Frontend Dexie v7)

Toda operación local conserva su UUID `idOperacion` inmutable desde la creación hasta la confirmación definitiva y transita exclusivamente por estos **7 estados canónicos**:

| Estado | Significado | Transiciones permitidas |
| --- | --- | --- |
| `pending` | Encolada localmente, aún no enviada a la red. | `→ processing` (al iniciar Push), `→ confirmed` (por correlación `idOperacion` en Pull). |
| `processing` | En curso de despacho (`ultimoEnvioEn` sellado antes de la llamada HTTP). | `→ confirmed` (200/201/ALREADY_PROCESSED), `→ retryable` (429 / fallo pre-envío transitorio), `→ failed` (400/422/validación), `→ conflict` (409 versión/eliminación), `→ unknown_result` (respuesta perdida/timeout/5xx/cierre tras envío/fallo en confirmación local), `→ pending` (401 o cierre previo al envío). |
| `unknown_result` | Enviada al servidor, pero el cliente no tiene confirmación definitiva. | Reconciliación vía `GET /api/sync/operaciones/{idOperacion}` o correlación en Pull: `→ confirmed` (`applied`), `→ retryable` (`not_found` estructurado), permanece `unknown_result` si `UNKNOWN`. |
| `retryable` | Fallo transitorio o confirmada como `not_found`; lista para reenvío seguro conservando `idOperacion` y respetando backoff (`proximoIntento`). | `→ processing` (siguiente intento), `→ failed` (al agotar reintentos máximos por fallo determinista). |
| `conflict` | Conflicto de concurrencia optimista (`409 VERSION_MISMATCH` / `DELETED_ON_SERVER`) o divergencia en Pull con `idOperacion` distinto. | Permanece en `conflict` sin sobrescribir cambios locales hasta resolución explícita del usuario en `ConflictResolver`. |
| `failed` | Rechazo definitivo de negocio/validación (`400`/`422`/permisos). **Nunca se elimina automáticamente** ni se confirma falsamente. | Solo sale mediante acción explícita del usuario (reintento manual con reconciliación previa o descarte explícito). |
| `confirmed` | Confirmada atómicamente (entidad local + Outbox + encadenamiento de `versionBase` para operaciones posteriores de la misma entidad). | Estado terminal (idempotente ante confirmaciones duplicadas). |

Un CREATE conservado para intervención tras un traslado lleva `retiroDeRancho`. Con el bovino confirmado en el destino, un pesaje o una foto de ese destino pueden enviarse. El CREATE del origen mantiene `idOperacion`, ámbito y contenido. Si el bovino aún depende de un CREATE vigente, los registros y medios asociados siguen esperando su confirmación.

Multimedia envía el UUID remoto del bovino en las consultas y en el vínculo de la subida. IndexedDB usa el UUID local en la ficha y el inventario. Si una foto histórica quedó indexada por el UUID remoto, la lectura offline lo resuelve con el bovino del mismo rancho y conserva el archivo y el registro original. Si Pull confirma el retiro, las operaciones de fotos del rancho anterior quedan en revisión con `retiroDeRancho`. El archivo cifrado, el UUID de la operación y su contenido siguen disponibles en el dispositivo.

Al guardar una foto de perfil, se buscan duplicados por ambos UUID dentro de la misma transacción que aplica la selección y escribe en Outbox. Reactivar la misma foto conserva su ID, archivo y fecha de captura. Se encola únicamente la actualización de la selección y se reutiliza cualquier subida pendiente. Confirmar otra vez la foto activa conserva la selección y las operaciones existentes.

### Garantías transaccionales y migraciones

- **Backend (.NET 10 / EF Core):** No requiere nueva migración SQL: `RegistroSyncServidor` ya tiene clave primaria `IdOperacion` y `CambioServidor` ya cuenta con columna indexada `IdOperacion` y FK a `RegistroSyncServidor`.
- **Frontend (IndexedDB / Dexie v7):** La migración automática `db.version(7)` en [migrations.ts](../FrontEnd/src/lib/database/migrations.ts) normaliza de forma segura los estados heredados en español (`pendiente → pending`, `en_proceso → unknown_result`, `confirmado → confirmed`, `conflicto → conflict`, `fallido → failed | retryable | unknown_result` según tipo de error) e inicializa `ultimoEnvioEn`, `ultimaReconciliacionEn` e `intentosReconciliacion` sin perder operaciones locales.
- **Atomicidad local:** Tanto `OutboxRepository.markConfirmed` como `SyncPullEngine.applyBatch` ejecutan actualizaciones de entidad, Outbox, conflictos y checkpoints dentro de transacciones `'rw'` de Dexie; si una transacción Pull falla a la mitad, hace rollback completo sin avanzar el cursor.

## Base de datos y migraciones

La migración integrada del backend es `20261116232038_AddSincronizacionYAuditoriaModels`; crea el registro de idempotencia y el historial de auditoría, y convierte el esquema existente a claves GUID. La conversión puede afectar datos existentes: respalda la base y revisa [la estrategia de migración](sync-push-auditoria.md#estrategia-de-migración-y-reversión-down) antes de aplicarla.
