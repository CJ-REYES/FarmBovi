import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DatabaseManager, db } from '../../lib/database/db';
import { AuthService } from '../../services/auth.service';
import { CattleProvider } from '../../context/CattleContext';
import DashboardPage from './DashboardPage';

const RANCH_A = '11111111-1111-4111-8111-111111111111';
const LOT_ENGORDA = '22222222-2222-4222-8222-222222222222';
const LOT_CRIA = '33333333-3333-4333-8333-333333333333';
const COW_1 = '44444444-4444-4444-8444-444444444444';
const COW_2 = '55555555-5555-4555-8555-555555555555';
const SOLD_BULL = '66666666-6666-4666-8666-666666666666';

describe('DashboardPage — KPIs reales (Preñez, Distribución por Lotes, Población Activa)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    AuthService.logout({ skipServerCall: true });
    DatabaseManager.resetToDefaultDatabase();
    await Promise.all([
      db.ranches.clear(),
      db.lots.clear(),
      db.cattle.clear(),
      db.weighings.clear(),
      db.alerts.clear(),
      db.treatments.clear(),
      db.feedingRecords.clear(),
      db.reproductionRecords.clear(),
      db.outbox.clear()
    ]);

    const now = '2026-11-28T10:00:00.000Z';
    await db.ranches.put({
      id: RANCH_A,
      remoteId: RANCH_A,
      ranchId: RANCH_A,
      nombre: 'Rancho La Esperanza',
      ubicacionGeneral: 'Chihuahua',
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: 1,
      deletedAt: null
    });

    await db.lots.bulkPut([
      {
        id: LOT_ENGORDA,
        remoteId: LOT_ENGORDA,
        ranchId: RANCH_A,
        nombre: 'Potrero Engorda Norte',
        ubicacion: 'Norte',
        capacidad: 50,
        estado: 'Activo',
        createdAt: now,
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: 1,
        deletedAt: null
      },
      {
        id: LOT_CRIA,
        remoteId: LOT_CRIA,
        ranchId: RANCH_A,
        nombre: 'Potrero Cría Sur',
        ubicacion: 'Sur',
        capacidad: 40,
        estado: 'Activo',
        createdAt: now,
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: 1,
        deletedAt: null
      }
    ]);

    await db.cattle.bulkPut([
      {
        id: COW_1,
        remoteId: COW_1,
        ranchId: RANCH_A,
        loteId: LOT_ENGORDA,
        arete: 'DASH-001',
        areteSiniiga: 'DASH-001',
        raza: 'Angus',
        sexo: 'Hembra',
        gender: 'Hembra',
        fechaIngreso: '2026-01-10',
        procedencia: 'PROPIO',
        estado: 'Activo',
        createdAt: '2026-01-10T10:00:00.000Z',
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: 1,
        deletedAt: null
      },
      {
        id: COW_2,
        remoteId: COW_2,
        ranchId: RANCH_A,
        loteId: LOT_CRIA,
        arete: 'DASH-002',
        areteSiniiga: 'DASH-002',
        raza: 'Holstein',
        sexo: 'Hembra',
        gender: 'Hembra',
        fechaIngreso: '2026-02-15',
        procedencia: 'PROPIO',
        estado: 'Activo',
        createdAt: '2026-02-15T10:00:00.000Z',
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: 1,
        deletedAt: null
      },
      {
        id: SOLD_BULL,
        remoteId: SOLD_BULL,
        ranchId: RANCH_A,
        arete: 'DASH-SOLD-003',
        areteSiniiga: 'DASH-SOLD-003',
        raza: 'Brahman',
        sexo: 'Macho',
        gender: 'Macho',
        fechaIngreso: '2025-05-01',
        fechaSalida: '2026-10-01',
        procedencia: 'PROPIO',
        estado: 'Vendido',
        createdAt: '2025-05-01T10:00:00.000Z',
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: 1,
        deletedAt: null
      }
    ]);

    // 1 hembra diagnosticada gestante + 1 hembra diagnosticada vacía => 50% Tasa de Preñez
    await db.reproductionRecords.bulkPut([
      {
        id: '77777777-7777-4777-8777-777777777771',
        remoteId: '77777777-7777-4777-8777-777777777771',
        ranchId: RANCH_A,
        cattleId: COW_1,
        evento: 'Diagnóstico de gestación',
        fecha: '2026-11-15T09:00:00.000Z',
        resultado: 'Positivo / Gestante',
        createdAt: now,
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: 1,
        deletedAt: null
      },
      {
        id: '77777777-7777-4777-8777-777777777772',
        remoteId: '77777777-7777-4777-8777-777777777772',
        ranchId: RANCH_A,
        cattleId: COW_2,
        evento: 'Confirmación de gestación',
        fecha: '2026-11-16T09:00:00.000Z',
        resultado: 'Negativo / Vacía',
        createdAt: now,
        updatedAt: now,
        syncStatus: 'synced',
        serverVersion: 1,
        deletedAt: null
      }
    ]);
  });

  it('muestra tasa de preñez real, distribución real por lotes y población únicamente activa sin textos simulados', async () => {
    render(
      <MemoryRouter>
        <CattleProvider>
          <DashboardPage />
        </CattleProvider>
      </MemoryRouter>
    );

    // Población Activa excluye al toro Vendido -> 2 cabezas (2 hembras, 0 machos)
    await waitFor(() => {
      expect(screen.getByText('Hembras: 2 | Machos: 0')).toBeInTheDocument();
    });

    // Tasa de preñez real calculada de db.reproductionRecords (1 de 2 = 50%)
    expect(await screen.findByText('50%')).toBeInTheDocument();
    expect(screen.getByText(/1 de 2 hembra\(s\) diagnosticada\(s\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/Módulo de reproducción pendiente/i)).not.toBeInTheDocument();

    // Distribución por Lotes real con ambos potreros activos
    expect(screen.getByText('Potrero Engorda Norte')).toBeInTheDocument();
    expect(screen.getByText('Potrero Cría Sur')).toBeInTheDocument();
    expect(screen.queryByText(/Sin asignaciones/i)).not.toBeInTheDocument();
  });
});
