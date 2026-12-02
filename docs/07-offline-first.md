# 07. Estrategia Offline-First

El objetivo es permitir operaciones locales sin conexión continua. Dexie administra IndexedDB y la bitácora declara catorce repositorios transaccionales y una base `FarmBoviLocalDB`.

## Escritura local
```mermaid
sequenceDiagram
 actor U as Usuario
 participant UI as Interfaz
 participant R as Repositorio
 participant DB as IndexedDB
 participant O as Outbox
 U->>UI: Captura o modifica
 UI->>R: Solicita operación
 R->>DB: Transacción local
 R->>O: Registra pendiente
 DB-->>UI: Confirma persistencia
 UI-->>U: Muestra resultado
```

La operación de dominio y su registro pendiente deben mantenerse coherentes. No indiques éxito si la persistencia falla.

## Almacenamiento
La bitácora menciona `StoragePersistenceService`, `useStorageHealth`, `navigator.storage.estimate()`, `persist()` y manejo de `QuotaExceededError`. La persistencia solicitada no garantiza espacio ilimitado.

## Medios y reglas
Las fotografías se describen como `Blob` en `db.media`, con trabajos diferidos. Conserva archivos hasta confirmar su procesamiento/carga. Usa identificadores estables, reintentos idempotentes, estados visibles y recuperación ante fallos. No borres operaciones pendientes antes de aceptación remota.

## Entradas y contratos por módulo

Los repositorios transaccionales guardan la entidad y la Outbox en la base cifrada de la cuenta. Push usa los permisos vigentes del rancho del registro y Pull aplica cada lote junto con su cursor. Los endpoints REST complementan las lecturas locales según el módulo. El acceso al PIN permite abrir los datos descargados y trabajar con los permisos locales. Los envíos esperan la sesión autorizada en memoria.

| Pantalla | Lectura y escritura local | API y sincronización |
| --- | --- | --- |
| Ranchos | `RanchesPage`, `RanchRepository` | `/api/ranchos`, Push y Pull `ranches`. Personal, roles e invitaciones requieren acceso en línea y administración del rancho. |
| Bovinos y expediente | `CattleListPage`, `CattleForm`, `CattleDetailPage`, `CattleRepository`. Identificación local primero. Historial, pesajes y fotos tienen carga independiente. | `/api/animales`, Push y Pull `cattle`. La hidratación compara el retiro persistente y la versión en la misma transacción. |
| Lotes y potreros | `LotsPage`, `LotRepository`, `PastureRepository` | `/api/lotes`, Push y Pull `lots` y `pastures`. |
| Trazabilidad | `TraceabilityPage`, `MovementRepository` | `/api/movimientos-animales`, Push y Pull `movements`. El traslado entre ranchos requiere administración efectiva en ambos. |
| Alimentación | `FeedingPage`, `FeedingRepository` | `/api/alimentacion`, Push y Pull `feedingRecords`. |
| Pesajes | `WeighingPage`, `WeighingRepository` | Push y Pull `weighings`. El pesaje manual usa `pesoRealKg`. El backend registra la inferencia y Pull actualiza `pesoEstimadoKg`. |
| Sanidad | `HealthPage`, `HealthRepository`, `TreatmentRepository` | `/api/eventos-sanitarios` y `/api/tratamientos`, Push y Pull `healthRecords` y `treatments`. |
| Reproducción | `ReproductionPage`, `ReproductionRepository` | `/api/eventos-reproductivos`, Push y Pull `reproductionRecords`. |
| Genealogía | `GenealogyPage`, `GenealogyRepository` | `/api/genealogia`, Push y Pull `genealogy`. |
| Alertas | `AlertsPage`, `AlertRepository` y el historial local de alertas del sistema | `/api/recordatorios`, Push y Pull `alerts`. Los avisos de conectividad pertenecen al dispositivo. |
| Reportes | `ReportsPage` y `ReportsService` leen los repositorios del rancho y exportan en el cliente | Los datos llegan por la sincronización de los módulos de origen. |
| Perfil | `ProfilePage` usa la sesión y configuración de la cuenta y administra el acceso local | `/api/auth`, `/api/usuarios` y la gestión de dispositivos. Los cambios de identidad y permisos requieren servidor. |
| Foto del bovino y BoviScale | `CattleProfileCapture` y `BoviScalePage` usan `MediaRepository`. La PWA cifra los binarios y las solicitudes pendientes. | `/api/media/archivos` sincroniza medios. `/api/boviscale/estimaciones` procesa el análisis con una sesión de escritura autorizada. |

La foto de perfil activa se obtiene de la selección persistida, con la última fecha de captura como criterio para fotos históricas sin selección. La descarga bajo demanda de una foto privada puede conservar una copia cifrada tras comprobar su tamaño y su ámbito. Si se alcanzan los límites del dispositivo, la app muestra la copia recibida y deja espacio para operaciones pendientes.
