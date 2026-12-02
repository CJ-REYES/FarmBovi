import { db } from './db';
import type { BaseLocalEntity, LocalCattleScopeExit } from './schema';

/** Los traslados comparten versión entre el retiro del origen y el alta en destino. */
export function canHydrateCattle(
  exit: LocalCattleScopeExit | undefined, ranchId: string | undefined, version: number | string | null | undefined
): boolean {
  if (!exit) return true;
  return version != null && !!ranchId && (
    Number(version) > exit.serverVersion ||
    (Number(version) === exit.serverVersion && ranchId !== exit.ranchId)
  );
}

export async function recordCattleScopeExit(
  remoteId: string, ranchId: string, version: number | string, local?: BaseLocalEntity
): Promise<boolean> {
  const previous = await db.cattleScopeExits.get(remoteId);
  const serverVersion = Number(version);
  if (!Number.isFinite(serverVersion) || (previous && previous.serverVersion >= serverVersion)) return false;
  await db.cattleScopeExits.put({
    id: remoteId,
    idEntidad: local?.id ?? previous?.idEntidad ?? remoteId,
    localNumericId: local?.localNumericId ?? previous?.localNumericId,
    ranchId,
    serverVersion
  });
  return true;
}

export async function findCattleScopeExit(identifier: string): Promise<LocalCattleScopeExit | undefined> {
  return (await db.cattleScopeExits.get(identifier)) ??
    (await db.cattleScopeExits.where('idEntidad').equals(identifier).first()) ??
    (Number.isFinite(Number(identifier))
      ? await db.cattleScopeExits.where('localNumericId').equals(Number(identifier)).first()
      : undefined);
}
