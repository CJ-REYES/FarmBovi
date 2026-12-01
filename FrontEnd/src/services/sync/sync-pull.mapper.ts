import { classifyStoredWeighing } from '../../lib/database/weighing-origin';
import type { Table } from 'dexie';
import { generateUuid } from '../../lib/uuid';
import { db } from '../../lib/database/db';
import { computeStableNegativeId } from '../../lib/database/migrations';
import { normalizeEarTag } from '../../lib/ear-tag';
import type {
  BaseLocalEntity,
  LocalAlert,
  LocalCattle,
  LocalFeedingRecord,
  LocalGenealogy,
  LocalHealthRecord,
  LocalTreatment,
  LocalLot,
  LocalMedia,
  LocalMovement,
  LocalPasture,
  LocalRanch,
  LocalReproductionRecord,
  LocalWeighing,
  SyncEntityName
} from '../../lib/database/schema';
import type { SyncRemoteChangeItemDto } from '../../types/sync-contracts';
import { mergeGenealogyDocumentation } from '../genealogy.validation';

function readString(
  data: Record<string, unknown>,
  keys: readonly string[],
  fallback: string,
  normalize?: (value: string) => string
): string;
function readString(
  data: Record<string, unknown>,
  keys: readonly string[],
  fallback?: string,
  normalize?: (value: string) => string
): string | undefined;
function readString(
  data: Record<string, unknown>,
  keys: readonly string[],
  fallback?: string,
  normalize: (value: string) => string = (value) => value.trim()
): string | undefined {
  for (const key of keys) {
    const val = data[key];
    if (typeof val === 'string') {
      const normalized = normalize(val);
      if (normalized) return normalized;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return fallback;
}

function readNullableString(
  data: Record<string, unknown>,
  keys: readonly string[],
  fallback?: string
): string | undefined {
  let explicitlyProvided = false;
  for (const key of keys) {
    if (!(key in data) || data[key] === undefined) continue;
    explicitlyProvided = true;
    const val = data[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return explicitlyProvided ? undefined : fallback;
}

function readNumber(data: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = data[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function readBoolean(data: Record<string, unknown>, keys: readonly string[], fallback: boolean): boolean {
  for (const key of keys) {
    const val = data[key];
    if (typeof val === 'boolean') return val;
  }
  return fallback;
}

async function resolveLocalForeignUuid(
  parentTable: Table<BaseLocalEntity, string>,
  rawRef: string
): Promise<string> {
  const byUuid = await parentTable.get(rawRef);
  if (byUuid) return byUuid.id;

  const byStringRemote = await parentTable.where('remoteId').equals(rawRef).first();
  if (byStringRemote) return byStringRemote.id;

  const numericRef = Number(rawRef);
  if (!Number.isNaN(numericRef)) {
    const byRemote = await parentTable.where('remoteId').equals(numericRef).first();
    if (byRemote) return byRemote.id;
  }

  return rawRef;
}

export function getSyncEntityTable(
  entidad: SyncEntityName
): Table<BaseLocalEntity, string> | null {
  switch (entidad) {
    case 'ranches':
      return db.ranches as unknown as Table<BaseLocalEntity, string>;
    case 'cattle':
      return db.cattle as unknown as Table<BaseLocalEntity, string>;
    case 'weighings':
      return db.weighings as unknown as Table<BaseLocalEntity, string>;
    case 'healthRecords':
      return db.healthRecords as unknown as Table<BaseLocalEntity, string>;
    case 'treatments':
      return db.treatments as unknown as Table<BaseLocalEntity, string>;
    case 'feedingRecords':
      return db.feedingRecords as unknown as Table<BaseLocalEntity, string>;
    case 'reproductionRecords':
      return db.reproductionRecords as unknown as Table<BaseLocalEntity, string>;
    case 'lots':
      return db.lots as unknown as Table<BaseLocalEntity, string>;
    case 'pastures':
      return db.pastures as unknown as Table<BaseLocalEntity, string>;
    case 'movements':
      return db.movements as unknown as Table<BaseLocalEntity, string>;
    case 'genealogy':
      return db.genealogy as unknown as Table<BaseLocalEntity, string>;
    case 'alerts':
      return db.alerts as unknown as Table<BaseLocalEntity, string>;
    case 'media':
      return db.media as unknown as Table<BaseLocalEntity, string>;
    default:
      return null;
  }
}

export async function mapRemoteChangeToLocalEntity(
  entidad: SyncEntityName,
  change: SyncRemoteChangeItemDto<Record<string, unknown>>,
  existing?: BaseLocalEntity
): Promise<BaseLocalEntity> {
  if (!change.datos || typeof change.datos !== 'object') {
    throw new Error(
      `El cambio UPSERT para ${entidad} (remoteId=${String(change.remoteId)}) carece de datos.`
    );
  }

  const data = change.datos;
  const stableId =
    existing?.id ||
    change.clientUuid ||
    (typeof change.remoteId === 'string' && change.remoteId.trim().length > 0
      ? change.remoteId
      : generateUuid());
  const localNumericId = existing?.localNumericId ?? computeStableNegativeId(stableId);
  const ranchId = readString(data, ['ranchId', 'ranchoId', 'idRancho'], existing?.ranchId);
  const createdAt =
    readString(data, ['createdAt', 'fechaCreacion'], existing?.createdAt) ??
    change.actualizadoEnServidor;

  const baseFields: BaseLocalEntity = {
    id: stableId,
    localNumericId,
    remoteId: change.remoteId,
    ranchId,
    createdAt,
    updatedAt: change.actualizadoEnServidor,
    syncStatus: 'synced',
    serverVersion: change.versionServidor,
    deletedAt: null
  };

  switch (entidad) {
    case 'ranches': {
      const existingRanch = existing as LocalRanch | undefined;
      const nombre = readString(data, ['nombre', 'name'], existingRanch?.nombre);
      if (!nombre) {
        throw new Error(`Registro remoto de rancho inválido (remoteId=${String(change.remoteId)}).`);
      }
      const ubicacionGeneral =
        readNullableString(
          data,
          ['ubicacionGeneral', 'ubicacion'],
          existingRanch?.ubicacionGeneral
        ) ?? '';
      const estado = readString(data, ['estado'], existingRanch?.estado ?? 'Activo') ?? 'Activo';

      const ranchRecord: LocalRanch = {
        ...baseFields,
        ranchId: baseFields.ranchId ?? stableId,
        nombre,
        ubicacionGeneral,
        estado
      };
      return ranchRecord;
    }

    case 'cattle': {
      const existingCattle = existing as LocalCattle | undefined;
      const arete =
        readString(data, ['arete', 'areteSiniiga', 'tagNumber', 'earTag'], existingCattle?.arete ?? '', normalizeEarTag) ??
        '';
      const raza = readString(data, ['raza', 'breed'], existingCattle?.raza ?? 'Cruzado') ?? 'Cruzado';
      const sexo =
        readString(data, ['sexo', 'gender', 'sex'], existingCattle?.sexo ?? 'Hembra') ?? 'Hembra';
      const nombre = readNullableString(data, ['nombre', 'name'], existingCattle?.nombre);
      const fechaNacimiento = readNullableString(
        data,
        ['fechaNacimiento', 'birthDate'],
        existingCattle?.fechaNacimiento
      );
      const fechaIngreso =
        readString(
          data,
          ['fechaIngreso'],
          existingCattle?.fechaIngreso ?? createdAt.slice(0, 10)
        ) ?? createdAt.slice(0, 10);
      const procedencia =
        readString(data, ['procedencia'], existingCattle?.procedencia ?? 'PROPIO') ?? 'PROPIO';
      const procedenciaDetalle =
        'procedenciaDetalle' in data
          ? data.procedenciaDetalle && typeof data.procedenciaDetalle === 'object'
            ? (data.procedenciaDetalle as LocalCattle['procedenciaDetalle'])
            : null
          : (existingCattle?.procedenciaDetalle ?? null);
      const estado =
        readString(data, ['estado'], existingCattle?.estado ?? 'Activo') ?? 'Activo';
      const fechaSalida =
        readNullableString(data, ['fechaSalida'], existingCattle?.fechaSalida ?? undefined) ?? null;
      const observaciones =
        readNullableString(data, ['observaciones'], existingCattle?.observaciones ?? undefined) ??
        null;
      const rawLoteId = readNullableString(
        data,
        ['idLote', 'loteId', 'lotId'],
        existingCattle?.loteId
      );
      const loteId = rawLoteId
        ? await resolveLocalForeignUuid(
            db.lots as unknown as Table<BaseLocalEntity, string>,
            rawLoteId
          )
        : undefined;
      const rawPastureId = readNullableString(
        data, ['idPotrero', 'potreroId', 'pastureId'], existingCattle?.potreroId
      );
      const potreroId = rawPastureId
        ? await resolveLocalForeignUuid(db.pastures as unknown as Table<BaseLocalEntity, string>, rawPastureId)
        : undefined;

      if (!arete && !nombre) {
        throw new Error(
          `Registro remoto de bovino inválido (remoteId=${String(change.remoteId)}): falta arete.`
        );
      }

      const cattleRecord: LocalCattle = {
        ...baseFields,
        arete,
        areteSiniiga: arete,
        nombre,
        raza,
        sexo,
        gender: sexo,
        fechaNacimiento,
        fechaIngreso,
        procedencia,
        procedenciaDetalle,
        estado,
        fechaSalida,
        observaciones,
        loteId,
        potreroId
      };
      return cattleRecord;
    }

    case 'weighings': {
      const existingWeighing = existing as LocalWeighing | undefined;
      const rawCattleId = readString(data, ['idAnimal', 'cattleId', 'animalId', 'bovinoId']);
      const fecha = readString(data, ['fecha', 'date', 'fechaPesaje'], change.actualizadoEnServidor);
      const fuenteBascula = readString(data, ['fuenteBascula'], existingWeighing?.fuenteBascula);
      const observaciones = readNullableString(data, ['observaciones', 'notes'], existingWeighing?.observaciones);
      const scaleWeight = readNumber(data, ['pesoRealKg']);
      const amount = classifyStoredWeighing(
        {
          peso: scaleWeight ?? readNumber(data, ['peso', 'weight', 'weightKg']),
          pesoEstimadoKg: readNumber(data, ['pesoEstimadoKg']),
          pesoOrigenNoConfirmadoKg: readNumber(data, ['pesoOrigenNoConfirmadoKg'])
        },
        readString(data, ['origenPesaje'], scaleWeight !== undefined ? 'manual' : undefined),
        fuenteBascula,
        observaciones
      );
      const weight = amount.peso ?? amount.pesoEstimadoKg ?? amount.pesoOrigenNoConfirmadoKg;

      if (!rawCattleId || weight === undefined || weight <= 0 || !fecha) {
        throw new Error(
          `Registro remoto de pesaje inválido (remoteId=${String(change.remoteId)}).`
        );
      }

      const cattleId = await resolveLocalForeignUuid(
        db.cattle as unknown as Table<BaseLocalEntity, string>,
        rawCattleId
      );

      let resolvedRanchId = baseFields.ranchId;
      if (!resolvedRanchId) {
        const parentAnimal = await db.cattle.get(cattleId);
        resolvedRanchId = parentAnimal?.ranchId;
      }

      const weighingRecord: LocalWeighing = {
        ...baseFields,
        ranchId: resolvedRanchId,
        cattleId,
        ...amount,
        fecha,
        fuenteBascula,
        responsable: readString(data, ['responsable'], existingWeighing?.responsable),
        observaciones,
        sourceAnalysisJobId:
          readNullableString(
            data,
            ['sourceAnalysisJobId', 'idSolicitud'],
            existingWeighing?.sourceAnalysisJobId ?? undefined
          ) ?? null,
        sourceMediaId:
          readNullableString(
            data,
            ['sourceMediaId', 'idArchivoMultimedia'],
            existingWeighing?.sourceMediaId ?? undefined
          ) ?? null
      };
      return weighingRecord;
    }

    case 'healthRecords': {
      const existingHealth = existing as LocalHealthRecord | undefined;
      const rawCattleId = readString(data, ['idAnimal', 'cattleId', 'animalId', 'bovinoId']);
      const tipo = readString(data, ['tipo', 'type'], existingHealth?.tipo);
      const sintomas =
        readNullableString(data, ['sintomas'], existingHealth?.sintomas ?? undefined) ?? null;
      const diagnostico =
        readNullableString(data, ['diagnostico'], existingHealth?.diagnostico ?? undefined) ?? null;
      const observaciones =
        readNullableString(data, ['observaciones'], existingHealth?.observaciones ?? undefined) ??
        null;
      const descripcion =
        readString(
          data,
          ['descripcion', 'description', 'diagnostico', 'sintomas', 'observaciones'],
          existingHealth?.descripcion ?? tipo ?? ''
        ) ?? '';
      const fecha = readString(data, ['fecha', 'date'], change.actualizadoEnServidor);

      if (!rawCattleId || !tipo || !fecha) {
        throw new Error(
          `Registro remoto de salud inválido (remoteId=${String(change.remoteId)}).`
        );
      }

      const cattleId = await resolveLocalForeignUuid(
        db.cattle as unknown as Table<BaseLocalEntity, string>,
        rawCattleId
      );

      let resolvedRanchId = baseFields.ranchId;
      if (!resolvedRanchId) {
        const parentAnimal = await db.cattle.get(cattleId);
        resolvedRanchId = parentAnimal?.ranchId;
      }

      const healthRecord: LocalHealthRecord = {
        ...baseFields,
        ranchId: resolvedRanchId,
        cattleId,
        tipo,
        descripcion: descripcion || tipo,
        fecha,
        proximaAplicacion: readNullableString(
          data,
          ['proximaAplicacion', 'nextApplicationDate'],
          existingHealth?.proximaAplicacion
        ),
        sintomas,
        diagnostico,
        profesionalDiagnostico:
          readNullableString(
            data,
            ['profesionalDiagnostico'],
            existingHealth?.profesionalDiagnostico ?? undefined
          ) ?? null,
        evidenciaDiagnosticoUri:
          readNullableString(
            data,
            ['evidenciaDiagnosticoUri'],
            existingHealth?.evidenciaDiagnosticoUri ?? undefined
          ) ?? null,
        responsable: readString(
          data,
          ['responsable'],
          existingHealth?.responsable ?? 'No especificado'
        ),
        observaciones
      };
      return healthRecord;
    }

    case 'treatments': {
      const existingTreatment = existing as LocalTreatment | undefined;
      const rawEventId = readString(
        data,
        ['idEventoSanitario', 'eventoSanitarioId'],
        existingTreatment?.eventoSanitarioId
      );
      const producto = readString(data, ['producto'], existingTreatment?.producto);
      const dosis = readNumber(data, ['dosis']) ?? existingTreatment?.dosis;
      const unidadDosis = readString(data, ['unidadDosis'], existingTreatment?.unidadDosis ?? 'mL');
      const frecuencia = readString(data, ['frecuencia'], existingTreatment?.frecuencia ?? 'Diaria');
      const fechaInicio = readString(
        data,
        ['fechaInicio'],
        existingTreatment?.fechaInicio ?? change.actualizadoEnServidor
      );
      const responsable = readString(
        data,
        ['responsable'],
        existingTreatment?.responsable ?? 'No especificado'
      );
      const estado = readString(data, ['estado'], existingTreatment?.estado ?? 'Pendiente');

      if (!rawEventId || !producto || dosis === undefined || dosis <= 0 || !fechaInicio) {
        throw new Error(
          `Registro remoto de tratamiento inválido (remoteId=${String(change.remoteId)}).`
        );
      }

      const eventoSanitarioId = await resolveLocalForeignUuid(
        db.healthRecords as unknown as Table<BaseLocalEntity, string>,
        rawEventId
      );
      const parentEvent = await db.healthRecords.get(eventoSanitarioId);
      const rawCattleId = readString(
        data,
        ['idAnimal', 'cattleId'],
        parentEvent?.cattleId ?? existingTreatment?.cattleId ?? ''
      );
      const cattleId = rawCattleId
        ? await resolveLocalForeignUuid(
            db.cattle as unknown as Table<BaseLocalEntity, string>,
            rawCattleId
          )
        : '';

      let resolvedRanchId = baseFields.ranchId ?? parentEvent?.ranchId;
      if (!resolvedRanchId && cattleId) {
        const parentAnimal = await db.cattle.get(cattleId);
        resolvedRanchId = parentAnimal?.ranchId;
      }

      const treatmentRecord: LocalTreatment = {
        ...baseFields,
        ranchId: resolvedRanchId,
        eventoSanitarioId,
        cattleId,
        producto,
        dosis,
        unidadDosis: unidadDosis || 'mL',
        viaAdministracion:
          readNullableString(
            data,
            ['viaAdministracion'],
            existingTreatment?.viaAdministracion ?? undefined
          ) ?? null,
        frecuencia: frecuencia || 'Diaria',
        fechaInicio,
        fechaFin:
          readNullableString(data, ['fechaFin'], existingTreatment?.fechaFin ?? undefined) ?? null,
        responsable: responsable || 'No especificado',
        prescripcionUri:
          readNullableString(
            data,
            ['prescripcionUri'],
            existingTreatment?.prescripcionUri ?? undefined
          ) ?? null,
        estado: estado || 'Pendiente'
      };
      return treatmentRecord;
    }

    case 'feedingRecords': {
      const existingFeeding = existing as LocalFeedingRecord | undefined;
      const tipoAlimento = readString(
        data,
        ['alimento', 'tipoAlimento', 'feedType'],
        existingFeeding?.tipoAlimento
      );
      const cantidadKg =
        readNumber(data, ['cantidad', 'cantidadKg', 'quantityKg']) ?? existingFeeding?.cantidadKg;
      const fecha = readString(
        data,
        ['inicio', 'fecha', 'date'],
        existingFeeding?.fecha ?? change.actualizadoEnServidor
      );
      const rawLotId = readNullableString(data, ['idLote', 'lotId', 'loteId'], existingFeeding?.lotId);
      const rawCattleId = readNullableString(
        data,
        ['idAnimal', 'cattleId', 'animalId'],
        existingFeeding?.cattleId
      );

      if (!tipoAlimento || cantidadKg === undefined || cantidadKg <= 0 || !fecha) {
        throw new Error(
          `Registro remoto de alimentación inválido (remoteId=${String(change.remoteId)}).`
        );
      }

      const lotId = rawLotId
        ? await resolveLocalForeignUuid(
            db.lots as unknown as Table<BaseLocalEntity, string>,
            rawLotId
          )
        : undefined;
      const cattleId = rawCattleId
        ? await resolveLocalForeignUuid(
            db.cattle as unknown as Table<BaseLocalEntity, string>,
            rawCattleId
          )
        : undefined;

      const feedingRecord: LocalFeedingRecord = {
        ...baseFields,
        lotId,
        cattleId,
        tipoAlimento,
        cantidadKg,
        fecha,
        racion: readString(data, ['racion'], existingFeeding?.racion ?? tipoAlimento),
        unidad: readString(data, ['unidad'], existingFeeding?.unidad ?? 'kg'),
        frecuencia: readString(data, ['frecuencia'], existingFeeding?.frecuencia ?? 'Diaria'),
        fin: readNullableString(data, ['fin'], existingFeeding?.fin ?? undefined) ?? null,
        cambioDieta:
          readNullableString(data, ['cambioDieta'], existingFeeding?.cambioDieta ?? undefined) ??
          null
      };
      return feedingRecord;
    }

    case 'reproductionRecords': {
      const rawCattleId = readString(data, ['idAnimal', 'cattleId', 'animalId', 'bovinoId']);
      const rawSementalId = readString(data, ['idSemental', 'sementalId', 'sireId']);
      const evento = readString(data, ['tipo', 'evento', 'event']);
      const fecha = readString(data, ['fecha', 'date'], change.actualizadoEnServidor);

      if (!rawCattleId || !evento || !fecha) {
        throw new Error(
          `Registro remoto de reproducción inválido (remoteId=${String(change.remoteId)}).`
        );
      }

      const cattleTable = db.cattle as unknown as Table<BaseLocalEntity, string>;
      const cattleId = await resolveLocalForeignUuid(cattleTable, rawCattleId);
      const sementalId = rawSementalId
        ? await resolveLocalForeignUuid(cattleTable, rawSementalId)
        : null;

      const reproductionRecord: LocalReproductionRecord = {
        ...baseFields,
        cattleId,
        sementalId,
        evento,
        fecha,
        resultado: readString(data, ['resultado', 'result']) ?? null,
        observaciones: readString(data, ['observaciones', 'notes'])
      };
      return reproductionRecord;
    }

    case 'lots': {
      const existingLot = existing as LocalLot | undefined;
      const nombre = readString(data, ['nombre', 'name']);
      const capacidad = readNumber(data, ['capacidad', 'capacity']) ?? existingLot?.capacidad ?? 0;
      const estado = readString(data, ['estado'], existingLot?.estado ?? 'Activo') ?? 'Activo';

      if (!nombre) {
        throw new Error(`Registro remoto de lote inválido (remoteId=${String(change.remoteId)}).`);
      }

      const lotRecord: LocalLot = {
        ...baseFields,
        nombre,
        capacidad,
        ubicacion: readNullableString(data, ['ubicacion', 'location'], existingLot?.ubicacion),
        estado
      };
      return lotRecord;
    }

    case 'pastures': {
      const nombre = readString(data, ['nombre']);
      if (!nombre || !baseFields.ranchId) {
        throw new Error(`Registro remoto de potrero inválido (remoteId=${String(change.remoteId)}).`);
      }
      const pasture: LocalPasture = {
        ...baseFields,
        nombre,
        ubicacion: readNullableString(data, ['ubicacion']),
        estado: data.estado === 'Inactivo' ? 'Inactivo' : 'Activo'
      };
      return pasture;
    }

    case 'movements': {
      const existingMovement = existing as LocalMovement | undefined;
      const rawCattleId = readString(data, ['idAnimal', 'cattleId', 'animalId', 'bovinoId']);
      const fecha = readString(data, ['fecha', 'date'], change.actualizadoEnServidor);
      const motivo =
        readNullableString(data, ['motivo', 'reason'], existingMovement?.motivo ?? undefined) ?? '';
      const lotEndpoint = (keys: readonly string[], fallback: string | null | undefined) => {
        const key = keys.find((candidate) => Object.hasOwn(data, candidate));
        return key === undefined ? fallback : data[key] === null ? null : readNullableString(data, [key]);
      };
      const rawOrigen = lotEndpoint(
        ['idLoteOrigen', 'origenLotId', 'originLotId'],
        existingMovement?.origenLotId
      );
      const rawDestino = lotEndpoint(
        ['idLoteDestino', 'destinoLotId', 'destinationLotId'],
        existingMovement?.destinoLotId
      );
      const transition = data.esTransicionAplicada;
      const esTransicionAplicada = typeof transition === 'boolean' || transition === null
        ? transition
        : existingMovement?.esTransicionAplicada;
      const origenPotreroId = readNullableString(
        data, ['idPotreroOrigen', 'origenPotreroId'], existingMovement?.origenPotreroId
      );
      const destinoPotreroId = readNullableString(
        data, ['idPotreroDestino', 'destinoPotreroId'], existingMovement?.destinoPotreroId
      );
      const tipo = readString(data, ['tipo'], existingMovement?.tipo ?? 'CambioInterno');
      const origenExterno = readNullableString(
        data,
        ['origenExterno'],
        existingMovement?.origenExterno
      );
      const destinoExterno = readNullableString(
        data,
        ['destinoExterno'],
        existingMovement?.destinoExterno
      );

      if (!rawCattleId || !fecha) {
        throw new Error(
          `Registro remoto de movimiento inválido (remoteId=${String(change.remoteId)}).`
        );
      }

      const lotsTable = db.lots as unknown as Table<BaseLocalEntity, string>;
      const cattleId = await resolveLocalForeignUuid(
        db.cattle as unknown as Table<BaseLocalEntity, string>,
        rawCattleId
      );

      const movementRecord: LocalMovement = {
        ...baseFields,
        cattleId,
        origenLotId: rawOrigen ? await resolveLocalForeignUuid(lotsTable, rawOrigen) : rawOrigen,
        destinoLotId: rawDestino ? await resolveLocalForeignUuid(lotsTable, rawDestino) : rawDestino,
        esTransicionAplicada,
        origenPotreroId,
        destinoPotreroId,
        tipo,
        origenExterno,
        destinoExterno,
        fecha,
        motivo
      };
      return movementRecord;
    }

    case 'genealogy': {
      const existingGenealogy = existing as LocalGenealogy | undefined;
      const rawCattleId = readString(data, ['idAnimal', 'cattleId', 'animalId', 'bovinoId']);
      if (!rawCattleId) {
        throw new Error(
          `Registro remoto de genealogía inválido (remoteId=${String(change.remoteId)}).`
        );
      }

      const cattleTable = db.cattle as unknown as Table<BaseLocalEntity, string>;
      const cattleId = await resolveLocalForeignUuid(cattleTable, rawCattleId);
      const rawPadre = readNullableString(
        data,
        ['idPadre', 'padreId', 'fatherId'],
        existingGenealogy?.padreId
      );
      const rawMadre = readNullableString(
        data,
        ['idMadre', 'madreId', 'motherId'],
        existingGenealogy?.madreId
      );
      const padreId = rawPadre ? await resolveLocalForeignUuid(cattleTable, rawPadre) : undefined;
      const madreId = rawMadre ? await resolveLocalForeignUuid(cattleTable, rawMadre) : undefined;

      if (!padreId && !madreId) {
        throw new Error(
          `Registro remoto de genealogía sin progenitores válidos (remoteId=${String(change.remoteId)}).`
        );
      }
      if (padreId === cattleId || madreId === cattleId || (padreId && padreId === madreId)) {
        throw new Error(
          `Registro remoto de genealogía con parentesco inválido (remoteId=${String(change.remoteId)}).`
        );
      }

      let resolvedRanchId = baseFields.ranchId;
      if (!resolvedRanchId) {
        const parentAnimal = await db.cattle.get(cattleId);
        resolvedRanchId = parentAnimal?.ranchId;
      }

      const observaciones =
        readNullableString(
          data,
          ['observaciones', 'notes'],
          existingGenealogy?.observaciones ?? undefined
        ) ?? null;

      const genealogyRecord: LocalGenealogy = {
        ...baseFields,
        ranchId: resolvedRanchId,
        cattleId,
        padreId,
        madreId,
        observaciones,
        ...mergeGenealogyDocumentation({
          fuentePadre: readNullableString(data, ['fuentePadre']),
          observacionesPadre: readNullableString(data, ['observacionesPadre']),
          fuenteMadre: readNullableString(data, ['fuenteMadre']),
          observacionesMadre: readNullableString(data, ['observacionesMadre'])
        }, existingGenealogy, padreId === existingGenealogy?.padreId, madreId === existingGenealogy?.madreId),
        idAutor: readNullableString(data, ['idAutor'], existingGenealogy?.idAutor ?? undefined)
      };
      return genealogyRecord;
    }

    case 'alerts': {
      const existingAlert = existing as LocalAlert | undefined;
      const tipo = readString(data, ['tipo', 'type'], existingAlert?.tipo ?? 'General') ?? 'General';
      const prioridad =
        readString(data, ['prioridad', 'priority'], existingAlert?.prioridad ?? 'Media') ?? 'Media';
      const mensaje = readString(data, ['descripcion', 'mensaje', 'message']);
      const fecha = readString(
        data,
        ['fechaProgramada', 'fecha', 'date'],
        change.actualizadoEnServidor
      );

      if (!mensaje || !fecha) {
        throw new Error(`Registro remoto de alerta inválido (remoteId=${String(change.remoteId)}).`);
      }

      const rawEstado = readString(data, ['estado']);
      const leidaFromPayload = readBoolean(data, ['leida', 'read'], existingAlert?.leida ?? false);
      const estado =
        rawEstado ?? (leidaFromPayload ? 'Completado' : (existingAlert?.estado ?? 'Pendiente'));
      const isCompleted = estado.toLowerCase() === 'completado';

      const rawCattleId = readNullableString(
        data,
        ['idAnimal', 'cattleId'],
        existingAlert?.cattleId ?? undefined
      );
      const rawLotId = readNullableString(
        data,
        ['idLote', 'lotId'],
        existingAlert?.lotId ?? undefined
      );
      const rawTreatmentId = readNullableString(
        data,
        ['idTratamiento', 'treatmentId'],
        existingAlert?.treatmentId ?? undefined
      );

      const cattleId = rawCattleId
        ? await resolveLocalForeignUuid(
            db.cattle as unknown as Table<BaseLocalEntity, string>,
            rawCattleId
          )
        : null;
      const lotId = rawLotId
        ? await resolveLocalForeignUuid(
            db.lots as unknown as Table<BaseLocalEntity, string>,
            rawLotId
          )
        : null;
      const treatmentId = rawTreatmentId
        ? await resolveLocalForeignUuid(
            db.treatments as unknown as Table<BaseLocalEntity, string>,
            rawTreatmentId
          )
        : null;

      const alertRecord: LocalAlert = {
        ...baseFields,
        tipo,
        prioridad,
        mensaje,
        leida: rawEstado ? isCompleted : leidaFromPayload,
        fecha,
        cattleId,
        lotId,
        treatmentId,
        responsableId:
          readNullableString(
            data,
            ['idResponsable', 'responsableId'],
            existingAlert?.responsableId ?? undefined
          ) ?? null,
        estado,
        fechaCompletado: isCompleted
          ? (readNullableString(
              data,
              ['fechaCompletado'],
              existingAlert?.fechaCompletado ?? undefined
            ) ?? null)
          : null
      };
      return alertRecord;
    }

    case 'media': {
      const nombreArchivo = readString(
        data,
        ['nombreArchivo', 'fileName'],
        `media-${String(change.remoteId)}.jpg`
      )!;
      const mimeType = readString(data, ['mimeType', 'contentType'], 'image/jpeg')!;
      const tamanoBytes = readNumber(data, ['tamanoBytes', 'sizeBytes']) ?? 0;
      const rawCattleId = readString(data, ['cattleId', 'idEntidadRelacionada']);

      const existingMedia = existing as LocalMedia | undefined;
      const mediaRecord: LocalMedia = {
        ...baseFields,
        cattleId: rawCattleId,
        entidadRelacionada: 'cattle',
        idEntidadRelacionada: rawCattleId,
        tipo:
          data.tipo === 'FotoPerfil' || data.tipo === 'BoviScaleVision' || data.tipo === 'Documento'
            ? data.tipo
            : 'Documento',
        nombreArchivo,
        mimeType,
        tamanoBytes,
        checksumSha256: readString(data, ['checksumSha256']) ?? null,
        blobData: existingMedia?.blobData,
        urlRemota: readString(data, ['urlRemota', 'url']) ?? null,
        idOperacionSubida: null,
        estadoArchivo: 'subido',
        intentosSubida: existingMedia?.intentosSubida ?? 0,
        ultimoErrorSubida: null,
        fechaCaptura:
          readString(data, ['fechaCaptura'], existingMedia?.fechaCaptura) ??
          change.actualizadoEnServidor
      };
      return mediaRecord;
    }

    default:
      throw new Error(`Entidad no soportada en descarga incremental: ${entidad}`);
  }
}
