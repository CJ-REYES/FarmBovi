import { isRanchWriteRole, type AuthSession } from '../types/auth';

let session: AuthSession | null = null;

export function readAuthSessionContext(): AuthSession | null {
  return session;
}

export function setAuthSessionContext(next: AuthSession | null): void {
  session = next;
}

export function sessionCanWriteRanch(current: AuthSession | null, ranchId: string): boolean {
  return isRanchWriteRole(current?.ranchos.find((ranch) =>
    ranch.idRancho.toLowerCase() === ranchId.toLowerCase()
  )?.rol);
}
