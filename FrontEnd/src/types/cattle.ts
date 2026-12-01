import type { SyncStatus } from '../lib/database/schema';

export type CattleSex = 'Hembra' | 'Macho';

export type AnimalEstado = 'Activo' | 'Vendido' | 'Baja';

export const ANIMAL_ESTADOS: readonly AnimalEstado[] = ['Activo', 'Vendido', 'Baja'] as const;

export const ANIMAL_SEXOS: readonly CattleSex[] = ['Hembra', 'Macho'] as const;

export const ANIMAL_RAZAS_PREDEFINIDAS: readonly string[] = [
  'Brahman',
  'Suizo',
  'Angus',
  'Indubrasil',
  'Gyr',
  'Cebú',
  'Simmental',
  'Charolais',
  'Holstein',
  'Cruzado'
] as const;

export type AnimalProcedencia =
  | 'PROPIO'
  | 'COMPRADO'
  | 'NACIDO'
  | 'DONADO'
  | 'TRANSFERIDO'
  | 'INTERCAMBIO'
  | 'HEREDADO'
  | 'OTRO';

export type TipoNacimientoAnimal =
  | 'Natural'
  | 'Asistido'
  | 'Cesarea'
  | 'TransferenciaEmbrion'
  | 'InseminacionArtificial';

export interface AnimalProcedenciaCatalogItem {
  value: AnimalProcedencia;
  label: string;
  description: string;
  isLegacyBaseline?: boolean;
}

export const ANIMAL_PROCEDENCIA_CATALOG: readonly AnimalProcedenciaCatalogItem[] = [
  {
    value: 'NACIDO',
    label: 'Nacido en el rancho',
    description: 'Cría nacida dentro del propio rancho.'
  },
  {
    value: 'COMPRADO',
    label: 'Comprado',
    description: 'Adquirido mediante compra a proveedor o ganadería.'
  },
  {
    value: 'TRANSFERIDO',
    label: 'Transferido',
    description: 'Recibido desde otro rancho o unidad productiva.'
  },
  {
    value: 'DONADO',
    label: 'Donado',
    description: 'Recibido mediante donación de una persona o entidad.'
  },
  {
    value: 'INTERCAMBIO',
    label: 'Intercambio',
    description: 'Recibido mediante permuta de animales o bienes.'
  },
  {
    value: 'HEREDADO',
    label: 'Heredado',
    description: 'Adquirido por herencia o sucesión familiar.'
  },
  {
    value: 'PROPIO',
    label: 'Propio (inventario base)',
    description: 'Inventario histórico inicial sin origen histórico desglosado.',
    isLegacyBaseline: true
  },
  {
    value: 'OTRO',
    label: 'Otro (especificar)',
    description: 'Otra procedencia distinta que requiere descripción obligatoria.'
  }
] as const;

export const TIPO_NACIMIENTO_OPTIONS: ReadonlyArray<{ value: TipoNacimientoAnimal; label: string }> = [
  { value: 'Natural', label: 'Parto natural' },
  { value: 'Asistido', label: 'Parto asistido' },
  { value: 'Cesarea', label: 'Cesárea' },
  { value: 'TransferenciaEmbrion', label: 'Transferencia de embrión' },
  { value: 'InseminacionArtificial', label: 'Inseminación artificial' }
] as const;

export interface AnimalProcedenciaDetalle {
  // COMPRADO
  fechaCompra?: string | null;
  proveedor?: string | null;
  precioCompra?: number | null;
  documentoReferencia?: string | null;
  ranchoOrigen?: string | null;
  // NACIDO
  idMadre?: string | null;
  referenciaMadre?: string | null;
  idPadre?: string | null;
  referenciaPadre?: string | null;
  tipoNacimiento?: TipoNacimientoAnimal | string | null;
  notasGenealogia?: string | null;
  // DONADO
  fechaRecepcion?: string | null;
  donante?: string | null;
  // TRANSFERIDO
  fechaTransferencia?: string | null;
  idMovimientoOrigen?: string | null;
  // INTERCAMBIO
  contraparte?: string | null;
  fechaIntercambio?: string | null;
  descripcionIntercambio?: string | null;
  // HEREDADO
  fechaHerencia?: string | null;
  titularOrigen?: string | null;
  // OTRO
  descripcionOtro?: string | null;
}

const PROCEDENCIA_ALIASES: Record<string, AnimalProcedencia> = {
  propio: 'PROPIO',
  rancho: 'PROPIO',
  'inventario propio': 'PROPIO',
  comprado: 'COMPRADO',
  compra: 'COMPRADO',
  nacido: 'NACIDO',
  nacimiento: 'NACIDO',
  'nacimiento en rancho': 'NACIDO',
  donado: 'DONADO',
  donacion: 'DONADO',
  'donación': 'DONADO',
  transferido: 'TRANSFERIDO',
  traslado: 'TRANSFERIDO',
  transferencia: 'TRANSFERIDO',
  intercambio: 'INTERCAMBIO',
  heredado: 'HEREDADO',
  herencia: 'HEREDADO',
  otro: 'OTRO'
};

export function normalizeProcedenciaCode(raw: string | null | undefined): AnimalProcedencia | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  return PROCEDENCIA_ALIASES[key] ?? null;
}

export function getProcedenciaLabel(raw: string | null | undefined): string {
  const code = normalizeProcedenciaCode(raw);
  if (!code) return raw?.trim() || 'Sin especificar';
  return ANIMAL_PROCEDENCIA_CATALOG.find((item) => item.value === code)?.label ?? code;
}

export const ANIMAL_PROCEDENCIAS_PREDEFINIDAS: readonly AnimalProcedencia[] =
  ANIMAL_PROCEDENCIA_CATALOG.map((item) => item.value);

/**
 * Contrato real devuelto/recibido por `AnimalsController` (`BackEnd/Models/Animal.cs`).
 */
export interface BackendAnimalDto {
  idAnimal: string;
  idRancho: string;
  idLote: string | null;
  idPotrero?: string | null;
  arete: string;
  raza: string;
  sexo: string;
  fechaNacimiento: string | null;
  fechaIngreso: string;
  procedencia: string;
  procedenciaDetalle?: AnimalProcedenciaDetalle | null;
  estado: string;
  fechaSalida: string | null;
  observaciones: string | null;
  idAutor?: string;
  creadoEn?: string;
  versionRegistro: number;
  eliminadoEn: string | null;
}

/**
 * Payload enviado a `POST /api/animales`, `PUT /api/animales/{id}` y `POST /api/sync/operaciones`.
 * Respeta exactamente los campos definidos en `BackEnd/Models/Animal.cs` sin inventar propiedades.
 */
export interface BackendAnimalPayload {
  idAnimal: string;
  idRancho: string;
  idLote: string | null;
  idPotrero?: string | null;
  arete: string;
  raza: string;
  sexo: CattleSex;
  fechaNacimiento: string | null;
  fechaIngreso: string;
  procedencia: AnimalProcedencia | string;
  procedenciaDetalle?: AnimalProcedenciaDetalle | null;
  estado: string;
  fechaSalida: string | null;
  observaciones: string | null;
  eliminadoEn?: string | null;
}

/**
 * Contrato real de `LotesController` (`BackEnd/Models/Lote.cs`).
 */
export interface BackendLoteDto {
  idLote: string;
  idRancho: string;
  nombre: string;
  ubicacion: string | null;
  estado: string;
  idAutor?: string;
  creadoEn?: string;
  versionRegistro: number;
  eliminadoEn: string | null;
}

/**
 * Contrato real de `RanchosController` (`BackEnd/Models/Rancho.cs`).
 */
export interface BackendRanchoDto {
  idRancho: string;
  nombre: string;
  ubicacionGeneral: string;
  estado: string;
  idAutor?: string;
  creadoEn?: string;
  versionRegistro: number;
  eliminadoEn: string | null;
}

/**
 * Modelo de dominio de un animal en Frontend alineado con GUID (`idAnimal`) y estado offline-first.
 */
export interface Cattle {
  id: string;
  idAnimal: string;
  remoteId?: string | number;
  idRancho: string;
  idLote: string | null;
  idPotrero?: string | null;
  arete: string;
  raza: string;
  sexo: CattleSex;
  fechaNacimiento: string | null;
  fechaIngreso: string;
  procedencia: AnimalProcedencia | string;
  procedenciaDetalle?: AnimalProcedenciaDetalle | null;
  estado: string;
  fechaSalida: string | null;
  observaciones: string | null;
  versionRegistro: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  syncStatus: SyncStatus;
}

/**
 * Datos capturados en el formulario de registro y edición de animales.
 */
export interface CattleInput {
  idRancho: string;
  idLote: string | null;
  idPotrero?: string | null;
  arete: string;
  raza: string;
  sexo: CattleSex;
  fechaNacimiento: string | null;
  fechaIngreso: string;
  procedencia: AnimalProcedencia | string;
  procedenciaDetalle?: AnimalProcedenciaDetalle | null;
  estado: AnimalEstado;
  fechaSalida: string | null;
  observaciones: string | null;
}

export interface RanchOption {
  id: string;
  nombre: string;
  ubicacionGeneral: string;
  estado: string;
}

export interface LotOption {
  id: string;
  idRancho: string;
  nombre: string;
  ubicacion: string | null;
  estado: string;
}
