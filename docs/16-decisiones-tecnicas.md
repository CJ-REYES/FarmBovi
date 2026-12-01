# 16. Decisiones técnicas

## `injectManifest`
La bitácora describe un Service Worker propio con Workbox para controlar precache, navegación offline, actualización y mensajes. Consecuencia: el SW y su compilación requieren pruebas específicas y debe conservarse el marcador de precache que espera Workbox.

## Dexie e IndexedDB
Se elige persistencia local para permitir operaciones offline. Consecuencia: gestionar versiones de esquema, transacciones, cuota, migraciones locales y recuperación.

## Outbox
Se usa una cola local para desacoplar captura de disponibilidad de API. Cada operación necesita identidad estable, estados claros e idempotencia en servidor.

## Push y Pull
Se separa el envío de operaciones locales de la recepción de cambios remotos. No debe declararse sincronización completa si solo terminó una dirección; el checkpoint se avanza después de aplicar cambios.

## Conflictos explícitos
La bitácora propone conservar conflictos multidispositivo y presentarlos para resolución, en vez de sobrescribir silenciosamente.

## API fuera de caché genérica
La estrategia descrita para `/api/*` es `NetworkOnly`, evitando servir datos dinámicos desde caché estática sin política de frescura y seguridad.

## BoviScale offline
Guardar foto y metadatos, diferir análisis y no inventar peso. Las credenciales del proveedor deben permanecer en backend.

## Identidad bovina y unicidad global del arete

El criterio confirmado por el propietario el 29 de noviembre de 2026 amplía la regla histórica por rancho. El arete vigente de cada expediente es único en todo GanaBivi, incluidas las bajas lógicas. La edición sigue permitida para corregir errores de captura. El índice reserva el valor registrado en el expediente, por lo que un valor sustituido deja de estar reservado. Los traslados cambian la ubicación del animal conservando su expediente y su arete.

La migración `EnforceGlobalAnimalEarTag` agrega una clave única sobre el arete con espacios exteriores recortados y comparación `utf8mb4_unicode_ci`. El cambio de índice ocurre en un solo `ALTER TABLE`. Si hay duplicados históricos, la migración se detiene y conserva los expedientes. Antes de un despliegue, una revisión autorizada sobre una copia de la base puede detectar colisiones con la misma expresión del índice.

```sql
SELECT TRIM(`Arete`) COLLATE utf8mb4_unicode_ci AS `AreteNormalizado`, COUNT(*) AS `Expedientes`
FROM `Animal`
GROUP BY `AreteNormalizado`
HAVING COUNT(*) > 1;
```

La revisión incluye las bajas lógicas. Cada corrección histórica requiere identificar el bovino y confirmar el arete con respaldo de trazabilidad. El resultado de una colisión para el cliente revela solo la indisponibilidad del valor consultado. La PWA bloquea duplicados conocidos en su réplica. Las colisiones con ranchos ajenos o cambios de otros dispositivos se resuelven en el servidor al sincronizar. [Contrato API v1](15-contrato-oficial-api-v1.md)

### Reserva tras una purga autorizada

La migración `ReservePurgedAnimalEarTags` crea `AreteReservado`. La tabla guarda únicamente el valor reservado. El backend consulta esa tabla y las restricciones de inserción y edición impiden reutilizar el valor aun mediante SQL directo. La reserva y la eliminación de los expedientes deben confirmarse en una misma transacción. La reversión de la migración se detiene mientras haya reservas.

La réplica offline recibe marcadores de eliminación con UUID, versión y rancho para retirar los registros purgados al sincronizar. Los marcadores omiten el contenido del expediente.

## Decisiones todavía no formalizadas
La fuente no define por completo la política de conflictos, contrato Push/Pull, autenticación, carga multimedia, proveedor/contrato IA ni retención de datos locales. Deben resolverse antes de declarar el sistema listo para producción.
