# 05. Base de datos

La persistencia central usa Entity Framework Core 10 y `FarmDbContext` con MySQL o MariaDB. Las migraciones versionadas establecen las relaciones y restricciones. Los campos `VersionRegistro` y `EliminadoEn` permiten comprobar cambios concurrentes y conservar bajas lógicas.

La PWA usa Dexie/IndexedDB para persistencia local y sincroniza con el servidor mediante Push, Pull y Outbox. Consulta el procedimiento de migración en [Integridad de base de datos](16-auditoria-integridad-base-de-datos.md).

## Lotes, potreros e historial de peso

El lote agrupa bovinos y el potrero representa una ubicación del rancho. La migración agrega asignaciones de potrero opcionales y conserva los lotes existentes y sus UUID. Las ubicaciones de los bovinos históricos quedan sin asignar hasta que se confirme un potrero. El historial físico en los movimientos guarda el origen y el destino, incluso si el catálogo se da de baja después. Un traslado entre ranchos puede seleccionar un potrero del destino.

Las lecturas de báscula, las estimaciones de BoviScale y los pesos antiguos cuyo origen no se pudo verificar tienen campos separados. Cada registro conserva un solo valor. Consulta el tratamiento de registros históricos en [BoviScale Vision](09-boviscale.md).
