import type { AnimalProcedenciaDetalle } from '../../types/cattle';
import type { GenealogyDocumentation } from '../../types/genealogy';
import type { PhotoDocumentation } from '../../types/media';

export type SyncStatus = 'synced' | 'pending' | 'conflict' | 'error';

export type SyncEntityName =
  | 'ranches'
  | 'cattle'
  | 'weighings'
  | 'healthRecords'
  | 'treatments'
  | 'feedingRecords'
  | 'reproductionRecords'
  | 'lots'
  | 'pastures'
  | 'movements'
  | 'genealogy'
  | 'alerts'
  | 'media'
  | 'weighingAnalysisJobs';

export type OutboxOperationType = 'CREATE' | 'UPDATE' | 'DELETE';

export type OutboxOperationState =
  | 'pending'
  | 'processing'
  | 'confirmed'
  | 'retryable'
  | 'failed'
  | 'conflict'
  | 'unknown_result';

export type ConflictType =
  | 'VERSION_MISMATCH'
  | 'DELETED_ON_SERVER'
  | 'DUPLICATE_ENTITY'
  | 'VALIDATION_REJECTED';

export type ConflictResolutionState =
  | 'pendiente'
  | 'resuelto_local'
  | 'resuelto_servidor'
  | 'fusionado'
  | 'descartado';

export type MediaSyncState =
  | 'pendiente_subida'
  | 'subiendo'
  | 'subido'
  | 'error_subida';

export type WeighingJobState =
  | 'pendiente_de_analisis'
  | 'enviando_analisis'
  | 'pendiente_de_revision'
  | 'confirmado'
  | 'error_analisis'
  | 'cuota_excedida'
  | 'cancelado';

export interface LocalCattleScopeExit {
  id: string; // UUID del servidor
  idEntidad: string;
  localNumericId?: number;
  ranchId: string;
  serverVersion: number;
}

export interface BaseLocalEntity {
  id: string;
  localNumericId?: number;
  remoteId?: string | number;
  ranchId?: string;
  createdAt: string;
  updatedAt: string;
  syncStatus: SyncStatus;
  serverVersion?: number | string | null;
  deletedAt?: string | null;
  scopeRemoved?: boolean;
}

export interface LocalRanch extends BaseLocalEntity {
  nombre: string;
  ubicacionGeneral: string;
  estado: string;
}

export interface LocalCattle extends BaseLocalEntity {
  /** Identificador oficial / arete del animal (campo `arete` en Backend `Animal`). */
  arete: string;
  /** Alias legado mantenido en sincronía con `arete` por compatibilidad con v1–v3 y Pull. */
  areteSiniiga: string;
  /** Campo legado local (no existe en Backend `Animal`). */
  nombre?: string;
  raza: string;
  /** Sexo del animal (`sexo` en Backend `Animal`: 'Hembra' | 'Macho'). */
  sexo: string;
  /** Alias legado mantenido en sincronía con `sexo` por compatibilidad con v1–v3 y Pull. */
  gender: string;
  fechaNacimiento?: string;
  /** Fecha de ingreso al rancho (`fechaIngreso` en Backend `Animal`). */
  fechaIngreso: string;
  /** Procedencia del animal (`procedencia` en Backend `Animal`). */
  procedencia: string;
  /** Detalle estructurado condicional según el catálogo de procedencia. */
  procedenciaDetalle?: AnimalProcedenciaDetalle | null;
  /** Estado operativo (`estado` en Backend `Animal`: 'Activo' | 'Vendido' | 'Baja'). */
  estado: string;
  /** Fecha de salida cuando estado es Vendido o Baja (`fechaSalida` en Backend `Animal`). */
  fechaSalida?: string | null;
  observaciones?: string | null;
  loteId?: string;
  potreroId?: string;
}

export interface LocalWeighing extends BaseLocalEntity {
  cattleId: string;
  /** Peso real de báscula en kg (`pesoRealKg` en servidor). */
  peso?: number;
  pesoEstimadoKg?: number;
  pesoOrigenNoConfirmadoKg?: number;
  fecha: string;
  /** Fuente o equipo de báscula (`fuenteBascula` en ER `Pesaje`). */
  fuenteBascula?: string;
  /** Persona responsable del pesaje (`responsable` en ER `Pesaje`). */
  responsable?: string;
  observaciones?: string;
  origenPesaje?: import('../../types/weighing').WeighingOrigin;
  sourceAnalysisJobId?: string | null;
  sourceMediaId?: string | null;
}

export interface LocalHealthRecord extends BaseLocalEntity {
  cattleId: string;
  tipo: string;
  /** Resumen legado sincronizado para vistas compactas (diagnóstico / síntomas / observaciones). */
  descripcion: string;
  fecha: string;
  proximaAplicacion?: string;
  sintomas?: string | null;
  diagnostico?: string | null;
  profesionalDiagnostico?: string | null;
  evidenciaDiagnosticoUri?: string | null;
  responsable?: string;
  observaciones?: string | null;
}

export interface LocalTreatment extends BaseLocalEntity {
  eventoSanitarioId: string;
  cattleId: string;
  producto: string;
  dosis: number;
  unidadDosis: string;
  viaAdministracion?: string | null;
  frecuencia: string;
  fechaInicio: string;
  fechaFin?: string | null;
  responsable: string;
  prescripcionUri?: string | null;
  estado: string;
}

export interface LocalFeedingRecord extends BaseLocalEntity {
  lotId?: string;
  /** Animal individual al que aplica la alimentación (mutuamente excluyente con `lotId`). */
  cattleId?: string;
  /** Alias legado sincronizado con `alimento` (Backend: `Alimento`). */
  tipoAlimento: string;
  /** Alias legado sincronizado con `cantidad` (Backend: `Cantidad`). */
  cantidadKg: number;
  /** Alias legado sincronizado con `inicio` (Backend: `Inicio`). */
  fecha: string;
  /** Ración aplicada (Backend: `Racion`). */
  racion?: string;
  /** Unidad de medida (Backend: `Unidad`). */
  unidad?: string;
  /** Frecuencia de suministro (Backend: `Frecuencia`). */
  frecuencia?: string;
  /** Fecha/hora opcional de finalización (Backend: `Fin`). */
  fin?: string | null;
  /** Notas de cambio de dieta / observaciones (Backend: `CambioDieta`). */
  cambioDieta?: string | null;
}

export interface LocalReproductionRecord extends BaseLocalEntity {
  cattleId: string;
  /** Semental opcional asociado al evento (Backend: `IdSemental`). */
  sementalId?: string | null;
  /** Tipo de evento reproductivo (Backend: `Tipo`). */
  evento: string;
  fecha: string;
  /** Resultado del evento reproductivo (Backend: `Resultado`). */
  resultado?: string | null;
  observaciones?: string;
}

export interface LocalLot extends BaseLocalEntity {
  nombre: string;
  capacidad: number;
  ubicacion?: string;
  estado?: string;
}

export interface LocalPasture extends BaseLocalEntity {
  nombre: string;
  ubicacion?: string | null;
  estado: 'Activo' | 'Inactivo';
}

export interface LocalMovement extends BaseLocalEntity {
  cattleId: string;
  origenLotId?: string | null;
  destinoLotId?: string | null;
  esTransicionAplicada?: boolean | null;
  origenPotreroId?: string;
  destinoPotreroId?: string;
  /** Tipo de movimiento real del Backend (`Alta` | `CambioInterno` | `Traslado` | `Venta` | `Baja`). */
  tipo?: string;
  origenExterno?: string;
  destinoExterno?: string;
  fecha: string;
  motivo: string;
}

export interface LocalGenealogy extends BaseLocalEntity, GenealogyDocumentation {
  cattleId: string;
  padreId?: string;
  madreId?: string;
  observaciones?: string | null;
  idAutor?: string | null;
}

export interface LocalAlert extends BaseLocalEntity {
  tipo: string;
  prioridad: string;
  /** Alias sincronizado con `descripcion` en Backend `Recordatorio`. */
  mensaje: string;
  /** Alias sincronizado con `estado === 'Completado'`. */
  leida: boolean;
  /** Alias sincronizado con `fechaProgramada` en Backend `Recordatorio`. */
  fecha: string;
  /** Animal asociado opcional (`idAnimal` en `Recordatorio`, excluyente con `lotId`). */
  cattleId?: string | null;
  /** Lote/potrero asociado opcional (`idLote` en `Recordatorio`, excluyente con `cattleId`). */
  lotId?: string | null;
  /** Tratamiento vinculado opcional (`idTratamiento` en `Recordatorio`). */
  treatmentId?: string | null;
  /** Usuario responsable opcional (`idResponsable` en `Recordatorio`). */
  responsableId?: string | null;
  /** Estado real del recordatorio (`Pendiente` | `En curso` | `Completado` | `Cancelado`). */
  estado?: string;
  /** Fecha/hora de completado (`fechaCompletado` en `Recordatorio`). */
  fechaCompletado?: string | null;
}

export interface LocalMedia extends BaseLocalEntity, PhotoDocumentation {
  cattleId?: string;
  entidadRelacionada: 'cattle' | 'weighings' | 'healthRecords';
  idEntidadRelacionada?: string;
  tipo: 'FotoPerfil' | 'BoviScaleVision' | 'Documento';
  nombreArchivo: string;
  mimeType: string;
  extension?: string | null;
  tamanoBytes: number;
  checksumSha256?: string | null;
  blobData?: Blob;
  fechaSeleccionPerfil?: string | null;
  fechaSeleccionPerfilRemota?: string | null;
  urlRemota?: string | null;
  rutaArchivoRemota?: string | null;
  proveedorAlmacenamiento?: string | null;
  estadoRemoto?: string | null;
  fechaCarga?: string | null;
  idOperacionSubida?: string | null;
  estadoArchivo: MediaSyncState;
  intentosSubida: number;
  ultimoErrorSubida?: string | null;
  proximoIntentoSubida?: string | null;
  errorSubidaPermanente?: boolean;
  fechaCaptura: string;
}

export interface LocalWeighingAnalysisJob {
  idTrabajo: string;
  idMedia: string;
  idMediaAnterior?: string;
  idBovino: string;
  ranchId?: string;
  idOperacion?: string | null;
  estado: WeighingJobState;
  pesoEstimadoKg?: number | null;
  pesoConfirmadoKg?: number | null;
  idPesajeConfirmado?: string | null;
  confianzaModelo?: number | null;
  versionModelo?: string | null;
  observacionesModelo?: string | null;
  observacionesSolicitud?: string;
  metadatosCaptura?: {
    angulo?: string;
    distanciaEstimadaCm?: number;
    resolucion?: string;
    dispositivo?: string;
  };
  intentos: number;
  ultimoError?: string | null;
  codigoErrorHttp?: number | null;
  proximoIntento?: string | null;
  fechaCreacion: string;
  actualizadoEn: string;
  analizadoEn?: string | null;
  completadoEn?: string | null;
}

export type SyncErrorCategory =
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'AUTH_EXPIRED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VALIDATION_ERROR'
  | 'RATE_LIMITED'
  | 'SERVER_ERROR'
  | 'UNKNOWN';

export interface LocalOutboxQueue {
  id: string;
  idOperacion: string;
  entidad: SyncEntityName;
  idEntidad: string;
  tipoOperacion: OutboxOperationType;
  versionBase: number | string | null;
  payload: unknown;
  /** Identificador de dispositivo emisor para auditoría y sincronización Push. */
  idDispositivo?: string | null;
  /** Identificador del usuario que creó la operación local para impedir envíos bajo otra identidad. */
  idUsuario?: string | null;
  /** Identificador del rancho propietario para facilitar sincronización sin depender de lookups posteriores. */
  idRancho?: string | null;
  estado: OutboxOperationState;
  fechaCreacion: string;
  desfaseFechaCreacionMinutos?: number;
  intentos: number;
  ultimoError: string | null;
  proximoIntento: string | null;
  /** Marca temporal ISO del último envío HTTP iniciado (diferencia nunca enviada vs enviada con respuesta perdida). */
  ultimoEnvioEn?: string | null;
  /** Marca temporal ISO de la última consulta de reconciliación `GET /api/sync/operaciones/{idOperacion}`. */
  ultimaReconciliacionEn?: string | null;
  /** Número de consultas de reconciliación realizadas mientras la operación está en `unknown_result`. */
  intentosReconciliacion?: number;
  /** Clasificación tipada del último error ocurrido sobre esta operación. */
  categoriaError?: SyncErrorCategory | null;
  /** Último código HTTP recibido del servidor (0 para error de red/timeout). */
  ultimoCodigoHttp?: number | null;
  /** Detalle de validación por campo conservado en respuestas HTTP 422/400. */
  erroresValidacion?: Record<string, string[]> | null;
  /** Indica si la operación requiere acción explícita del usuario/administrador (403, 404, 409, 422 o reintentos agotados). */
  requiereIntervencion?: boolean;
  /** Cambio conservado tras un retiro de ámbito, sin volver a enviarlo desde otro rancho. */
  retiroDeRancho?: boolean;
  /** La ubicación provisional de una creación de movimiento rechazada ya se contrastó con el servidor. */
  proyeccionAnimalReconciliada?: boolean;
  ultimaConsultaProyeccionAnimal?: string;
  /** Indica si la operación agotó el límite de reintentos automáticos y está lista para reconciliación manual/recuperación. */
  reintentosAgotados?: boolean;
}

export interface LocalSyncConflict {
  idConflicto: string;
  idOperacion: string;
  entidad: SyncEntityName;
  idEntidad: string;
  remoteId?: string | number | null;
  operacionLocal: LocalOutboxQueue;
  datosLocales: Record<string, unknown>;
  versionBase: number | string | null;
  estadoServidor: Record<string, unknown> | null;
  versionServidor?: number | string | null;
  tipoConflicto: ConflictType;
  estadoResolucion: ConflictResolutionState;
  fechaDeteccion: string;
  fechaResolucion?: string | null;
  notasResolucion?: string | null;
  datosResueltos?: Record<string, unknown> | null;
}
export interface RanchCheckpointCursor {
  cursorOpaco: string | null;
  ultimaFechaServidor?: string | null;
  actualizadoEn: string;
}

export interface LocalSyncCheckpoint {
  entidad: SyncEntityName;
  /** Identificador del usuario propietario del checkpoint para evitar reutilización entre cuentas. */
  idUsuario?: string | null;
  ranchId?: string | null;
  cursorOpaco: string | null;
  ultimaFechaServidor?: string | null;
  actualizadoEn: string;
  cursorsByRanch?: Record<string, RanchCheckpointCursor>;
}

export interface LocalSyncMetadata {
  entityName: string;
  lastSyncedAt?: string;
  lastPushAt?: string | null;
  lastPullAt?: string | null;
  lastServerVersion?: number;
  lastRanchId?: string | null;
  lastError?: string | null;
  lastErrorCode?: number | string | null;
  lastErrorCategory?: SyncErrorCategory | null;
  lastOperationId?: string | null;
  lastErrorPhase?: 'push' | 'pull' | 'media' | null;
  lastErrorAt?: string | null;
  consecutiveFailures?: number;
}
