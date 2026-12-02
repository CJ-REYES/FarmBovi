import { createContext } from 'react';
import type { Cattle, CattleInput, LotOption, RanchOption } from '../types/cattle';
import type { CattleLookupOptions, CattleMutationResult } from '../services/cattle.service';
import type { LocalPasture } from '../lib/database/schema';

export interface CattleContextType {
  cattle: Cattle[];
  ranches: RanchOption[];
  lots: LotOption[];
  pastures: LocalPasture[];
  loading: boolean;
  source: 'cache' | 'server' | 'unavailable';
  error: string | null;
  apiWarning: string | null;
  refresh: (options?: { ranchId?: string; includeDeleted?: boolean }) => Promise<void>;
  getById: (id: string, options?: CattleLookupOptions) => Promise<Cattle | undefined>;
  create: (data: CattleInput) => Promise<CattleMutationResult>;
  update: (id: string, data: CattleInput) => Promise<CattleMutationResult>;
  registerExit: (
    id: string,
    params: { estado: 'Vendido' | 'Baja'; fechaSalida: string; observaciones?: string | null }
  ) => Promise<CattleMutationResult>;
  deactivate: (id: string) => Promise<{ synced: boolean; syncMessage?: string }>;
}

export const CattleContext = createContext<CattleContextType | undefined>(undefined);
