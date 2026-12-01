import type { AuthSession } from '../types/auth';

let session: AuthSession | null = null;

export function readAuthSessionContext(): AuthSession | null {
  return session;
}

export function setAuthSessionContext(next: AuthSession | null): void {
  session = next;
}
