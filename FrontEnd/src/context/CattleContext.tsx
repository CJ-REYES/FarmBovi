import { useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from 'react';
import type { Cattle, CattleInput, LotOption, RanchOption } from '../types/cattle';
import { hasActiveAuthSession } from '../lib/api';
import { CattleService, type CattleLoadResult, type CattleLookupOptions, type CattleMutationResult } from '../services/cattle.service';
import { AuthService } from '../services/auth.service';
import { DatabaseManager } from '../lib/database/db';
import type { LocalPasture } from '../lib/database/schema';
import { SyncScheduler } from '../services/sync/sync-scheduler';
import { CattleContext } from './cattle-context';

export function CattleProvider({ children }: { children: ReactNode }) {
  const [cattle, setCattle] = useState<Cattle[]>([]);
  const [ranches, setRanches] = useState<RanchOption[]>([]);
  const [lots, setLots] = useState<LotOption[]>([]);
  const [pastures, setPastures] = useState<LocalPasture[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [source, setSource] = useState<'cache' | 'server' | 'unavailable'>('cache');
  const [error, setError] = useState<string | null>(null);
  const [apiWarning, setApiWarning] = useState<string | null>(null);
  const mutationLockRef = useRef<boolean>(false);
  const loadRevisionRef = useRef(0);
  const recentCreatesRef = useRef(new Map<string, { animal: Cattle; loadRevision: number }>());
  const inFlightLoadRef = useRef<Promise<void> | null>(null);
  const inFlightKeyRef = useRef<string | null>(null);
  const lastOptionsRef = useRef<{ ranchId?: string; includeDeleted?: boolean } | undefined>(
    undefined
  );

  const loadCattle = useCallback(
    async (options?: { ranchId?: string; includeDeleted?: boolean }) => {
      if (options !== undefined) {
        lastOptionsRef.current = options;
      }

      const effectiveOptions = lastOptionsRef.current;
      const preferRemote = hasActiveAuthSession() && navigator.onLine && SyncScheduler.getSnapshot().isOnline;
      const requestKey = `${effectiveOptions?.ranchId ?? ''}|${Boolean(effectiveOptions?.includeDeleted)}|${preferRemote}`;

      if (inFlightLoadRef.current && inFlightKeyRef.current === requestKey) {
        return await inFlightLoadRef.current;
      }

      const revision = ++loadRevisionRef.current;
      const sameAccount = DatabaseManager.captureContext();
      const isCurrent = () => revision === loadRevisionRef.current && sameAccount();
      const applyResult = (result: CattleLoadResult) => {
        if (!isCurrent()) return;
        for (const animal of result.data) recentCreatesRef.current.delete(animal.id);
        const missing = [];
        for (const [id, saved] of recentCreatesRef.current) {
          if (saved.loadRevision !== revision) {
            recentCreatesRef.current.delete(id);
          } else if (!effectiveOptions?.ranchId || saved.animal.idRancho === effectiveOptions.ranchId) {
            missing.push(saved.animal);
          }
        }
        setCattle([...missing, ...result.data]);
        setRanches(result.ranches);
        setLots(result.lots);
        setPastures(result.pastures);
        setSource(result.source);
        setApiWarning(result.warning);
        setLoading(false);
      };

      const task = (async () => {
        setError(null);
        try {
          applyResult(await CattleService.getAll({ ...effectiveOptions, preferRemote: false }));
          if (preferRemote && isCurrent()) {
            applyResult(await CattleService.getAll({ ...effectiveOptions, preferRemote: true }));
          }
        } catch (err) {
          if (!isCurrent()) return;
          console.error('Error al consultar datos de animales:', err);
          setError(
            err instanceof Error
              ? err.message
              : 'No se pudo cargar la información ganadera desde el almacenamiento local.'
          );
          setSource('unavailable');
        } finally {
          if (isCurrent()) setLoading(false);
        }
      })();

      inFlightLoadRef.current = task;
      inFlightKeyRef.current = requestKey;
      try {
        await task;
      } finally {
        if (inFlightLoadRef.current === task) {
          inFlightLoadRef.current = null;
          inFlightKeyRef.current = null;
          recentCreatesRef.current.clear();
        }
      }
    },
    []
  );

  useEffect(() => {
    const invalidateLoad = () => {
      loadRevisionRef.current++;
      inFlightKeyRef.current = null;
      recentCreatesRef.current.clear();
    };
    void loadCattle();
    const unsubscribeSync = SyncScheduler.subscribeToDataUpdates(['cattle', 'lots', 'pastures', 'ranches'], () => {
      void loadCattle();
    });

    let lastUserId = AuthService.getSnapshot()?.idUsuario ?? null;
    let lastActiveRanchId = AuthService.getActiveRanchId();
    let lastAuthMode = AuthService.getSnapshot()?.authMode ?? null;
    let lastRanchCount = AuthService.getSnapshot()?.ranchos.length ?? 0;

    const unsubscribeAuth = AuthService.subscribe(() => {
      const nextSession = AuthService.getSnapshot();
      const nextUserId = nextSession?.idUsuario ?? null;
      const nextActiveRanchId = AuthService.getActiveRanchId();
      const nextAuthMode = nextSession?.authMode ?? null;
      const nextRanchCount = nextSession?.ranchos.length ?? 0;

      if (lastUserId !== null && nextUserId === null) {
        // Cierre de sesión: limpiar inmediatamente datos ganaderos en memoria
        lastUserId = null;
        lastActiveRanchId = null;
        lastAuthMode = null;
        lastRanchCount = 0;
        invalidateLoad();
        setCattle([]);
        setRanches([]);
        setLots([]);
        setPastures([]);
        setError(null);
        setApiWarning(null);
        return;
      }

      const authChanged =
        nextUserId !== lastUserId ||
        nextActiveRanchId !== lastActiveRanchId ||
        nextAuthMode !== lastAuthMode ||
        nextRanchCount !== lastRanchCount;

      lastUserId = nextUserId;
      lastActiveRanchId = nextActiveRanchId;
      lastAuthMode = nextAuthMode;
      lastRanchCount = nextRanchCount;

      if (authChanged && nextUserId !== null) {
        void loadCattle();
      }
    });

    return () => {
      invalidateLoad();
      unsubscribeSync();
      unsubscribeAuth();
    };
  }, [loadCattle]);

  const create = useCallback(
    async (data: CattleInput): Promise<CattleMutationResult> => {
      if (mutationLockRef.current) {
        throw new Error('Ya hay un guardado en curso. Espera un momento.');
      }
      mutationLockRef.current = true;
      try {
        const isCurrent = DatabaseManager.captureContext();
        const result = await CattleService.create(data, { deferSync: true });
        if (!isCurrent()) return result;

        const saved = result.animal;
        if (inFlightLoadRef.current) {
          recentCreatesRef.current.set(saved.id, { animal: saved, loadRevision: loadRevisionRef.current });
        }
        const ranchId = lastOptionsRef.current?.ranchId;
        if (!ranchId || saved.idRancho === ranchId) {
          setCattle((current) => [saved, ...current.filter((animal) => animal.id !== saved.id)]);
        }
        return result;
      } finally {
        mutationLockRef.current = false;
      }
    },
    []
  );

  const update = useCallback(
    async (id: string, data: CattleInput): Promise<CattleMutationResult> => {
      if (mutationLockRef.current) {
        throw new Error('Ya hay un guardado en curso. Espera un momento.');
      }
      mutationLockRef.current = true;
      try {
        const result = await CattleService.update(id, data);
        await loadCattle();
        return result;
      } finally {
        mutationLockRef.current = false;
      }
    },
    [loadCattle]
  );

  const registerExit = useCallback(
    async (
      id: string,
      params: { estado: 'Vendido' | 'Baja'; fechaSalida: string; observaciones?: string | null }
    ): Promise<CattleMutationResult> => {
      if (mutationLockRef.current) {
        throw new Error('Ya hay una operación en curso.');
      }
      mutationLockRef.current = true;
      try {
        const result = await CattleService.registerExit(id, params);
        await loadCattle();
        return result;
      } finally {
        mutationLockRef.current = false;
      }
    },
    [loadCattle]
  );

  const deactivate = useCallback(
    async (id: string): Promise<{ synced: boolean; syncMessage?: string }> => {
      if (mutationLockRef.current) {
        throw new Error('Ya hay una operación en curso.');
      }
      mutationLockRef.current = true;
      try {
        const result = await CattleService.deactivate(id);
        await loadCattle();
        return result;
      } finally {
        mutationLockRef.current = false;
      }
    },
    [loadCattle]
  );

  const getById = useCallback(async (
    id: string, options?: CattleLookupOptions
  ): Promise<Cattle | undefined> => {
    return await CattleService.getById(id, options);
  }, []);

  const contextValue = useMemo(
    () => ({
      cattle,
      ranches,
      lots,
      pastures,
      loading,
      source,
      error,
      apiWarning,
      refresh: loadCattle,
      getById,
      create,
      update,
      registerExit,
      deactivate
    }),
    [
      cattle,
      ranches,
      lots,
      pastures,
      loading,
      source,
      error,
      apiWarning,
      loadCattle,
      getById,
      create,
      update,
      registerExit,
      deactivate
    ]
  );

  return (
    <CattleContext.Provider value={contextValue}>
      {children}
    </CattleContext.Provider>
  );
}
