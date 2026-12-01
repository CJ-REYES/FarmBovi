import { normalizeEarTag } from '../lib/ear-tag';
import type { LocalPasture } from '../lib/database/schema';
import {
  normalizeProcedenciaCode,
  TIPO_NACIMIENTO_OPTIONS,
  type AnimalEstado,
  type AnimalProcedencia,
  type AnimalProcedenciaDetalle,
  type CattleInput,
  type CattleSex,
  type LotOption,
  type RanchOption
} from '../types/cattle';

export type CattleValidationField =
  | 'idRancho'
  | 'idLote'
  | 'idPotrero'
  | 'arete'
  | 'raza'
  | 'sexo'
  | 'fechaNacimiento'
  | 'fechaIngreso'
  | 'procedencia'
  | 'procedenciaDetalle'
  | 'estado'
  | 'fechaSalida'
  | 'observaciones';

export type CattleValidationErrors = Partial<Record<CattleValidationField, string>>;

export const EAR_TAG_UNAVAILABLE_MESSAGE = 'El arete indicado no está disponible. Revisa la identificación del bovino.';

export class CattleValidationError extends Error {
  constructor(message: string, readonly fieldErrors: CattleValidationErrors) {
    super(message);
    this.name = 'CattleValidationError';
  }
}

const GUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const EXIT_STATES = new Set<string>(['Vendido', 'Venta', 'Baja']);

export const ANIMAL_FIELD_LIMITS = {
  areteMax: 50,
  razaMax: 80,
  sexoMax: 15,
  procedenciaMax: 250,
  estadoMax: 25,
  observacionesMax: 1000
} as const;

export function isValidGuid(value: string | null | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  return (
    GUID_REGEX.test(trimmed) &&
    trimmed !== '00000000-0000-0000-0000-000000000000'
  );
}

export function isExitAnimalState(estado: string): boolean {
  return EXIT_STATES.has(estado.trim());
}

export function toDateInputValue(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (DATE_ONLY_REGEX.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toISOString().slice(0, 10);
}

export function getTodayDateString(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function normalizeAnimalSex(raw: string | null | undefined): CattleSex {
  if (raw && raw.trim().toLowerCase() === 'macho') {
    return 'Macho';
  }
  return 'Hembra';
}

export function normalizeAnimalEstado(raw: string | null | undefined): AnimalEstado {
  const value = (raw || '').trim().toLowerCase();
  if (value === 'vendido' || value === 'venta') return 'Vendido';
  if (value === 'baja') return 'Baja';
  return 'Activo';
}

const VALID_BIRTH_TYPES = new Set<string>(TIPO_NACIMIENTO_OPTIONS.map((o) => o.value));

function trimOrNull(val: string | null | undefined): string | null {
  if (!val) return null;
  const t = val.trim();
  return t.length > 0 ? t : null;
}

export function normalizeProcedenciaDetalle(
  procedencia: AnimalProcedencia | null,
  raw: AnimalProcedenciaDetalle | null | undefined
): AnimalProcedenciaDetalle | null {
  if (!procedencia || procedencia === 'PROPIO' || !raw) return null;

  const clean: AnimalProcedenciaDetalle = {};
  switch (procedencia) {
    case 'COMPRADO': {
      const fechaCompra = toDateInputValue(raw.fechaCompra) || null;
      const proveedor = trimOrNull(raw.proveedor);
      const precioCompra =
        typeof raw.precioCompra === 'number' && !Number.isNaN(raw.precioCompra)
          ? Math.round(raw.precioCompra * 100) / 100
          : null;
      const documentoReferencia = trimOrNull(raw.documentoReferencia);
      const ranchoOrigen = trimOrNull(raw.ranchoOrigen);
      if (fechaCompra) clean.fechaCompra = fechaCompra;
      if (proveedor) clean.proveedor = proveedor;
      if (precioCompra !== null) clean.precioCompra = precioCompra;
      if (documentoReferencia) clean.documentoReferencia = documentoReferencia;
      if (ranchoOrigen) clean.ranchoOrigen = ranchoOrigen;
      break;
    }
    case 'NACIDO': {
      const idMadre = trimOrNull(raw.idMadre);
      const referenciaMadre = trimOrNull(raw.referenciaMadre);
      const idPadre = trimOrNull(raw.idPadre);
      const referenciaPadre = trimOrNull(raw.referenciaPadre);
      const tipoNacimiento = trimOrNull(raw.tipoNacimiento);
      const notasGenealogia = trimOrNull(raw.notasGenealogia);
      if (idMadre) clean.idMadre = idMadre;
      if (referenciaMadre) clean.referenciaMadre = referenciaMadre;
      if (idPadre) clean.idPadre = idPadre;
      if (referenciaPadre) clean.referenciaPadre = referenciaPadre;
      if (tipoNacimiento) clean.tipoNacimiento = tipoNacimiento;
      if (notasGenealogia) clean.notasGenealogia = notasGenealogia;
      break;
    }
    case 'DONADO': {
      const fechaRecepcion = toDateInputValue(raw.fechaRecepcion) || null;
      const donante = trimOrNull(raw.donante);
      const documentoReferencia = trimOrNull(raw.documentoReferencia);
      if (fechaRecepcion) clean.fechaRecepcion = fechaRecepcion;
      if (donante) clean.donante = donante;
      if (documentoReferencia) clean.documentoReferencia = documentoReferencia;
      break;
    }
    case 'TRANSFERIDO': {
      const ranchoOrigen = trimOrNull(raw.ranchoOrigen);
      const fechaTransferencia = toDateInputValue(raw.fechaTransferencia) || null;
      const idMovimientoOrigen = trimOrNull(raw.idMovimientoOrigen);
      if (ranchoOrigen) clean.ranchoOrigen = ranchoOrigen;
      if (fechaTransferencia) clean.fechaTransferencia = fechaTransferencia;
      if (idMovimientoOrigen) clean.idMovimientoOrigen = idMovimientoOrigen;
      break;
    }
    case 'INTERCAMBIO': {
      const contraparte = trimOrNull(raw.contraparte);
      const fechaIntercambio = toDateInputValue(raw.fechaIntercambio) || null;
      const descripcionIntercambio = trimOrNull(raw.descripcionIntercambio);
      if (contraparte) clean.contraparte = contraparte;
      if (fechaIntercambio) clean.fechaIntercambio = fechaIntercambio;
      if (descripcionIntercambio) clean.descripcionIntercambio = descripcionIntercambio;
      break;
    }
    case 'HEREDADO': {
      const fechaHerencia = toDateInputValue(raw.fechaHerencia) || null;
      const titularOrigen = trimOrNull(raw.titularOrigen);
      const documentoReferencia = trimOrNull(raw.documentoReferencia);
      if (fechaHerencia) clean.fechaHerencia = fechaHerencia;
      if (titularOrigen) clean.titularOrigen = titularOrigen;
      if (documentoReferencia) clean.documentoReferencia = documentoReferencia;
      break;
    }
    case 'OTRO': {
      const descripcionOtro = trimOrNull(raw.descripcionOtro);
      if (descripcionOtro) clean.descripcionOtro = descripcionOtro;
      break;
    }
  }

  return Object.keys(clean).length > 0 ? clean : null;
}

export function normalizeCattleInput(input: CattleInput): CattleInput {
  const estado = normalizeAnimalEstado(input.estado);
  const fechaNacimiento = toDateInputValue(input.fechaNacimiento) || null;
  const fechaIngreso = toDateInputValue(input.fechaIngreso) || getTodayDateString();
  const rawFechaSalida = toDateInputValue(input.fechaSalida) || null;
  const fechaSalida = isExitAnimalState(estado)
    ? (rawFechaSalida ?? getTodayDateString())
    : null;
  const observaciones = input.observaciones?.trim() || null;
  const canonicalProcedencia = normalizeProcedenciaCode(input.procedencia);
  const procedencia = canonicalProcedencia ?? input.procedencia.trim();
  const procedenciaDetalle = normalizeProcedenciaDetalle(
    canonicalProcedencia,
    input.procedenciaDetalle
  );

  return {
    idRancho: input.idRancho.trim(),
    idLote: input.idLote && input.idLote.trim().length > 0 ? input.idLote.trim() : null,
    idPotrero: isExitAnimalState(estado)
      ? null
      : input.idPotrero === undefined ? undefined : input.idPotrero?.trim() || null,
    arete: normalizeEarTag(input.arete),
    raza: input.raza.trim(),
    sexo: normalizeAnimalSex(input.sexo),
    fechaNacimiento,
    fechaIngreso,
    procedencia,
    procedenciaDetalle,
    estado,
    fechaSalida,
    observaciones
  };
}

export interface ValidateCattleContext {
  ranches?: RanchOption[];
  lots?: LotOption[];
  pastures?: LocalPasture[];
  today?: string;
}

export function validateCattleInput(
  input: CattleInput,
  context: ValidateCattleContext = {}
): CattleValidationErrors {
  const errors: CattleValidationErrors = {};
  const today = context.today ?? getTodayDateString();

  const idRancho = input.idRancho.trim();
  const idLote = input.idLote?.trim() || null;
  const arete = normalizeEarTag(input.arete);
  const raza = input.raza.trim();
  const procedencia = input.procedencia.trim();
  const estado = input.estado.trim();
  const fechaNacimiento = toDateInputValue(input.fechaNacimiento);
  const fechaIngreso = toDateInputValue(input.fechaIngreso);
  const fechaSalida = toDateInputValue(input.fechaSalida);
  const observaciones = input.observaciones?.trim() || '';

  if (!idRancho) {
    errors.idRancho = 'Debes seleccionar o indicar el rancho al que pertenece el animal.';
  } else if (!isValidGuid(idRancho)) {
    errors.idRancho = 'El identificador del rancho debe ser un UUID válido.';
  } else if (context.ranches && context.ranches.length > 0) {
    const ranchExists = context.ranches.some((r) => r.id === idRancho);
    if (!ranchExists) {
      errors.idRancho = 'El rancho seleccionado no se encuentra disponible.';
    }
  }

  if (idLote) {
    if (!isValidGuid(idLote)) {
      errors.idLote = 'El identificador del lote no es un UUID válido.';
    } else if (context.lots && context.lots.length > 0) {
      const lot = context.lots.find((l) => l.id === idLote);
      if (!lot) {
        errors.idLote = 'El lote seleccionado no existe o fue desactivado.';
      } else if (idRancho && lot.idRancho !== idRancho) {
        errors.idLote = 'El lote debe pertenecer al mismo rancho del animal.';
      }
    }
  }

  const idPotrero = input.idPotrero?.trim();
  if (idPotrero && (!isValidGuid(idPotrero) || context.pastures &&
      !context.pastures.some((pasture) => pasture.id === idPotrero &&
        pasture.ranchId === idRancho && pasture.estado === 'Activo' && !pasture.deletedAt))) {
    errors.idPotrero = 'Selecciona un potrero activo del mismo rancho.';
  }

  if (!arete || /^\p{White_Space}+$/u.test(arete)) {
    errors.arete = 'El arete / identificación del animal es obligatorio.';
  } else if ([...arete].length > ANIMAL_FIELD_LIMITS.areteMax) {
    errors.arete = `El arete no puede exceder ${ANIMAL_FIELD_LIMITS.areteMax} caracteres.`;
  }

  if (!raza) {
    errors.raza = 'La raza del animal es obligatoria.';
  } else if (raza.length > ANIMAL_FIELD_LIMITS.razaMax) {
    errors.raza = `La raza no puede exceder ${ANIMAL_FIELD_LIMITS.razaMax} caracteres.`;
  }

  if (input.sexo !== 'Hembra' && input.sexo !== 'Macho') {
    errors.sexo = 'Selecciona un sexo válido (Hembra o Macho).';
  }

  if (input.fechaNacimiento && input.fechaNacimiento.trim().length > 0) {
    if (!fechaNacimiento) {
      errors.fechaNacimiento = 'La fecha de nacimiento no tiene un formato válido (AAAA-MM-DD).';
    } else if (fechaNacimiento > today) {
      errors.fechaNacimiento = 'La fecha de nacimiento no puede ser futura.';
    }
  }

  if (!input.fechaIngreso || !fechaIngreso) {
    errors.fechaIngreso = 'La fecha de ingreso es obligatoria.';
  } else if (fechaIngreso > today) {
    errors.fechaIngreso = 'La fecha de ingreso no puede ser futura.';
  } else if (fechaNacimiento && fechaIngreso < fechaNacimiento) {
    errors.fechaIngreso = 'La fecha de ingreso no puede ser anterior a la fecha de nacimiento.';
  }

  const canonicalProcedencia = normalizeProcedenciaCode(procedencia);
  const detalle = input.procedenciaDetalle ?? null;
  if (!procedencia) {
    errors.procedencia = 'La procedencia del animal es obligatoria.';
  } else if (!canonicalProcedencia) {
    errors.procedencia =
      'Selecciona una procedencia válida del catálogo (PROPIO, COMPRADO, NACIDO, DONADO, TRANSFERIDO, INTERCAMBIO, HEREDADO u OTRO).';
  } else {
    switch (canonicalProcedencia) {
      case 'COMPRADO': {
        const fc = toDateInputValue(detalle?.fechaCompra);
        if (detalle?.fechaCompra && !fc) {
          errors.procedenciaDetalle = 'La fecha de compra no tiene un formato válido.';
        } else if (fc && fechaIngreso && fc > fechaIngreso) {
          errors.procedenciaDetalle = 'La fecha de compra no puede ser posterior a la fecha de ingreso.';
        } else if (
          detalle?.precioCompra !== null &&
          detalle?.precioCompra !== undefined &&
          (Number.isNaN(detalle.precioCompra) || detalle.precioCompra < 0)
        ) {
          errors.procedenciaDetalle = 'El precio de compra debe ser mayor o igual a cero.';
        }
        break;
      }
      case 'NACIDO': {
        if (detalle?.idMadre && !isValidGuid(detalle.idMadre)) {
          errors.procedenciaDetalle = 'El identificador de la madre debe ser un UUID válido.';
        } else if (detalle?.idPadre && !isValidGuid(detalle.idPadre)) {
          errors.procedenciaDetalle = 'El identificador del padre debe ser un UUID válido.';
        } else if (detalle?.idMadre && detalle?.idPadre && detalle.idMadre === detalle.idPadre) {
          errors.procedenciaDetalle = 'La madre y el padre no pueden ser el mismo animal.';
        } else if (detalle?.tipoNacimiento && !VALID_BIRTH_TYPES.has(detalle.tipoNacimiento)) {
          errors.procedenciaDetalle = 'Selecciona un tipo de nacimiento válido del catálogo.';
        }
        break;
      }
      case 'DONADO': {
        const fr = toDateInputValue(detalle?.fechaRecepcion);
        if (!fr) {
          errors.procedenciaDetalle = 'La fecha de recepción es obligatoria para animales donados.';
        } else if (fechaIngreso && fr > fechaIngreso) {
          errors.procedenciaDetalle =
            'La fecha de recepción no puede ser posterior a la fecha de ingreso.';
        } else if (!trimOrNull(detalle?.donante)) {
          errors.procedenciaDetalle =
            'La persona o entidad donante es obligatoria para animales donados.';
        }
        break;
      }
      case 'TRANSFERIDO': {
        const ft = toDateInputValue(detalle?.fechaTransferencia);
        if (!trimOrNull(detalle?.ranchoOrigen)) {
          errors.procedenciaDetalle =
            'El rancho de origen es obligatorio para animales transferidos.';
        } else if (!ft) {
          errors.procedenciaDetalle =
            'La fecha de transferencia es obligatoria para animales transferidos.';
        } else if (fechaIngreso && ft > fechaIngreso) {
          errors.procedenciaDetalle =
            'La fecha de transferencia no puede ser posterior a la fecha de ingreso.';
        }
        break;
      }
      case 'INTERCAMBIO': {
        const fi = toDateInputValue(detalle?.fechaIntercambio);
        if (!trimOrNull(detalle?.contraparte)) {
          errors.procedenciaDetalle = 'La contraparte es obligatoria para procedencia INTERCAMBIO.';
        } else if (!fi) {
          errors.procedenciaDetalle = 'La fecha del intercambio es obligatoria.';
        } else if (fechaIngreso && fi > fechaIngreso) {
          errors.procedenciaDetalle =
            'La fecha del intercambio no puede ser posterior a la fecha de ingreso.';
        } else if (!trimOrNull(detalle?.descripcionIntercambio)) {
          errors.procedenciaDetalle = 'La descripción del intercambio es obligatoria.';
        }
        break;
      }
      case 'HEREDADO': {
        const fh = toDateInputValue(detalle?.fechaHerencia);
        if (!fh) {
          errors.procedenciaDetalle = 'La fecha de herencia es obligatoria.';
        } else if (fechaIngreso && fh > fechaIngreso) {
          errors.procedenciaDetalle =
            'La fecha de herencia no puede ser posterior a la fecha de ingreso.';
        } else if (!trimOrNull(detalle?.titularOrigen)) {
          errors.procedenciaDetalle =
            'La persona o titular de origen es obligatoria para animales heredados.';
        }
        break;
      }
      case 'OTRO': {
        if (!trimOrNull(detalle?.descripcionOtro)) {
          errors.procedenciaDetalle =
            'Para procedencia OTRO es obligatorio especificar una descripción.';
        }
        break;
      }
      case 'PROPIO':
        break;
    }
  }

  if (!estado) {
    errors.estado = 'El estado del animal es obligatorio.';
  } else if (estado.length > ANIMAL_FIELD_LIMITS.estadoMax) {
    errors.estado = `El estado no puede exceder ${ANIMAL_FIELD_LIMITS.estadoMax} caracteres.`;
  }

  if (isExitAnimalState(estado)) {
    if (!input.fechaSalida || !fechaSalida) {
      errors.fechaSalida = 'Indica la fecha de salida para animales vendidos o dados de baja.';
    } else if (fechaSalida > today) {
      errors.fechaSalida = 'La fecha de salida no puede ser futura.';
    } else if (fechaIngreso && fechaSalida < fechaIngreso) {
      errors.fechaSalida = 'La fecha de salida no puede ser anterior a la fecha de ingreso.';
    }
  } else if (input.fechaSalida && input.fechaSalida.trim().length > 0 && !fechaSalida) {
    errors.fechaSalida = 'La fecha de salida no tiene un formato válido.';
  }

  if (observaciones.length > ANIMAL_FIELD_LIMITS.observacionesMax) {
    errors.observaciones = `Las observaciones no pueden exceder ${ANIMAL_FIELD_LIMITS.observacionesMax} caracteres.`;
  }

  return errors;
}

export function calculateAnimalAge(
  fechaNacimiento: string | null | undefined,
  referenceDate: Date = new Date()
): string {
  const normalized = toDateInputValue(fechaNacimiento);
  if (!normalized) return 'Sin fecha';

  const [yearStr, monthStr, dayStr] = normalized.split('-');
  const birthYear = Number(yearStr);
  const birthMonth = Number(monthStr);
  const birthDay = Number(dayStr);

  let years = referenceDate.getFullYear() - birthYear;
  let months = referenceDate.getMonth() + 1 - birthMonth;
  if (referenceDate.getDate() < birthDay) {
    months -= 1;
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }

  if (years < 0) return 'Sin fecha';
  if (years === 0) {
    return months === 1 ? '1 mes' : `${months} meses`;
  }
  const yearLabel = years === 1 ? '1 año' : `${years} años`;
  if (months === 0) return yearLabel;
  const monthLabel = months === 1 ? '1 mes' : `${months} meses`;
  return `${yearLabel}, ${monthLabel}`;
}
