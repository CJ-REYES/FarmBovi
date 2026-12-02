export type WeightUnitPref = 'kg' | 'lb';
export type DateFormatPref = 'dd/MM/yyyy' | 'yyyy-MM-dd';

export interface UserConfig {
  unidadPeso: WeightUnitPref;
  diasAvisoAlertas: number;
  sincronizacionAutomatica: boolean;
  formatoFecha: DateFormatPref;
  ranchoPredeterminadoId: string | null;
}

export const DEFAULT_USER_CONFIG: UserConfig = {
  unidadPeso: 'kg',
  diasAvisoAlertas: 7,
  sincronizacionAutomatica: true,
  formatoFecha: 'dd/MM/yyyy',
  ranchoPredeterminadoId: null
};

export interface LoginRequestDto {
  correo: string;
  contrasena: string;
  idDispositivo?: string;
  nombreDispositivo?: string;
  plataforma?: string;
  versionApp?: string;
}

export interface RegisterRequestDto {
  nombre: string;
  correo: string;
  contrasena: string;
}

export interface UpdateProfileRequestDto {
  nombre: string;
  correo: string;
}

export interface ChangePasswordRequestDto {
  contrasenaActual: string;
  nuevaContrasena: string;
}

export interface LoginRanchoDto {
  idRancho: string;
  nombre: string;
  rol: string;
}

export interface LoginResponseDto {
  token: string;
  expiraEn: string;
  idUsuario: string;
  nombre: string;
  ranchos: LoginRanchoDto[];
  correo?: string | null;
  fotoPerfilUrl?: string | null;
  configuracion?: UserConfig | null;
  fechaServidorUtc?: string | null;
  refreshToken?: string | null;
  refreshExpiraEn?: string | null;
  idSesion?: string | null;
  idDispositivoUsuario?: string | null;
  idDispositivo?: string | null;
}

export interface SessionInfoResponseDto {
  expiraEn: string;
  idUsuario: string;
  nombre: string;
  ranchos: LoginRanchoDto[];
  correo?: string | null;
  fotoPerfilUrl?: string | null;
  configuracion?: UserConfig | null;
  fechaServidorUtc?: string | null;
  idSesion?: string | null;
  idDispositivoUsuario?: string | null;
  idDispositivo?: string | null;
  estadoSesion?: string | null;
  estadoDispositivo?: string | null;
}

export interface DeviceSessionSummaryDto {
  idSesion: string;
  idDispositivoUsuario: string;
  idDispositivo: string;
  nombreDispositivo: string;
  plataforma: string;
  versionApp: string | null;
  estadoSesion: string;
  estadoDispositivo: string;
  esSesionActual: boolean;
  creadaEnUtc: string;
  ultimaRevalidacionUtc: string;
  expiraEnUtc: string;
  revocadaEnUtc: string | null;
  motivoRevocacion: string | null;
}

export interface RevalidateSessionResponseDto {
  autorizado: boolean;
  permitirSincronizacion: boolean;
  idUsuario: string;
  nombre: string;
  correo: string;
  idSesion: string | null;
  idDispositivoUsuario: string | null;
  idDispositivo: string | null;
  estadoSesion: string;
  estadoDispositivo: string;
  ranchos: LoginRanchoDto[];
  ranchosRevocados: string[];
  fechaServidorUtc: string;
  expiraEn?: string;
}

export interface UsuarioResponseDto {
  idUsuario: string;
  nombre: string;
  correo: string;
  estado: string;
  creadoEn: string;
  fotoPerfilUrl?: string | null;
  configuracion?: UserConfig | null;
}

export interface BackendRanchoPayload {
  idRancho?: string;
  nombre: string;
  ubicacionGeneral: string;
  estado: string;
}

export interface CreateUsuarioRanchoPayload {
  idUsuarioRancho?: string;
  idUsuario: string;
  idRancho: string;
  rol: string;
  estado: string;
}

export interface UsuarioRanchoDto {
  idUsuarioRancho: string;
  idUsuario: string;
  idRancho: string;
  rol: string;
  estado: string;
  fechaAlta: string;
  fechaBaja: string | null;
  versionRegistro: number;
}

const RANCH_ADMIN_ROLES = ['Admin', 'Administrador', 'Propietario'];

const RANCH_OPERATIONAL_WRITE_ROLES = ['Operador', 'Veterinario', 'Vaquero', 'Encargado'];

export const RANCH_ROLES = [
  ...RANCH_ADMIN_ROLES, ...RANCH_OPERATIONAL_WRITE_ROLES,
  'Consulta', 'Lectura', 'Visualizador', 'Auditor'
];

export function isRanchAdminRole(role?: string): boolean {
  return RANCH_ADMIN_ROLES.some((admin) => admin.toLowerCase() === role?.trim().toLowerCase());
}

export function isRanchWriteRole(role?: string): boolean {
  const normalized = role?.trim().toLowerCase();
  return isRanchAdminRole(role) ||
    RANCH_OPERATIONAL_WRITE_ROLES.some((operational) => operational.toLowerCase() === normalized);
}

export type SessionAuthMode = 'bearer' | 'cookie' | 'offline-local';

export interface AuthSession {
  token: string;
  authMode?: SessionAuthMode;
  expiraEn: string;
  idUsuario: string;
  nombre: string;
  correo: string;
  ranchos: LoginRanchoDto[];
  fotoPerfilUrl?: string | null;
  configuracion?: UserConfig;
  offlinePolicy?: {
    deviceId: string;
    lastOnlineAuthAtUtc: string;
    offlineExpiresAtUtc: string;
    offlineTtlHours: number;
    dataSchemaVersion: number;
    unlockMethod: 'pin' | 'biometric_and_pin' | 'passkey_and_pin';
  };
}

export interface RegisterUserInput {
  nombre: string;
  correo: string;
  contrasena: string;
  estado?: string;
}

export interface RanchInput {
  nombre: string;
  ubicacionGeneral: string;
  estado: string;
}
