# 08. Sincronización

## Componentes mencionados
`SyncScheduler`, `PushSyncEngine`, `SyncPullEngine`, `ConflictResolver`, `outbox` y checkpoints/metadatos locales.

```mermaid
flowchart TD
 A[Inicio / reconexión / reanudación / acción manual] --> B[Scheduler]
 B --> C{¿Conectado?}
 C -- No --> D[Conservar pendientes]
 C -- Sí --> E[Push]
 E --> F{¿Sesión y conexión disponibles?}
 F -- No --> X[Conservar pendientes y recuperar sesión o conexión]
 F -- Sí --> G[Pull y sincronización de archivos]
 G --> H{Pull correcto}
 H -- No --> K[Conservar el último cursor válido]
 H -- Sí --> I[Aplicar cambios y checkpoint]
 I --> J[Resolver conflictos]
```

El planificador se activa al iniciar, recuperar conexión, volver al primer plano, guardar cambios y solicitar una sincronización manual. También sondea la conectividad mientras la aplicación está abierta.

Cada operación necesita ID estable e idempotencia. No elimines Outbox al iniciar la petición. El checkpoint Pull solo debe avanzar después de aplicar correctamente los cambios. Si el cursor es opaco, el cliente no debe interpretarlo.

## Conflictos
Una edición basada en una versión antigua puede entrar en conflicto con otra edición remota. El Centro de Sincronización muestra la diferencia y conserva los cambios locales hasta que se resuelva. `SyncConflictsPanel` presenta las acciones y `ConflictResolver` actualiza el expediente y las operaciones relacionadas.

## Dependencias y recuperación

`POST /api/sync/operaciones` recibe las operaciones con su `idOperacion` original. Si se pierde la respuesta, `GET /api/sync/operaciones/{idOperacion}` consulta el recibo antes de reenviar. `GET /api/sync/cambios` descarga cambios por rancho y pagina con un cursor opaco. La API comprueba permisos y relaciones en cada solicitud.

El cliente aplaza las altas y cambios dependientes mientras el alta local del registro relacionado siga sin confirmar. Por ejemplo, ante un arete duplicado, el pesaje, el evento sanitario y la fotografía siguen en cola hasta que el usuario corrija el arete y se confirme el bovino con su UUID original. La espera conserva los identificadores de operación y el presupuesto de reintentos.

Las fotografías se suben por `POST /api/media/archivos`. Un error histórico por falta de asociación se puede corregir si la captura conserva el UUID de su animal en el vínculo original. Si falta ese vínculo, se conservan los datos para revisión. El usuario puede reintentar manualmente operaciones históricas tras corregir una dependencia o recuperar permisos.
