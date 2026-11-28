import { beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager, db } from '../lib/database/db';
import { OutboxRepository } from '../lib/database/repositories/outbox.repository';
import { getProcedenciaLabel, normalizeProcedenciaCode, type CattleInput } from '../types/cattle';
import { CattleService, CattleValidationError } from './cattle.service';
import { validateCattleInput } from './cattle.validation';

const RANCH_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const LOT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

function baseInput(overrides: Partial<CattleInput> = {}): CattleInput {
  return {
    idRancho: RANCH_ID,
    idLote: LOT_ID,
    arete: 'PROC-001',
    raza: 'Brahman',
    sexo: 'Hembra',
    fechaNacimiento: '2026-01-10',
    fechaIngreso: '2026-11-20',
    procedencia: 'PROPIO',
    procedenciaDetalle: null,
    estado: 'Activo',
    fechaSalida: null,
    observaciones: null,
    ...overrides
  };
}

describe('Catálogo ampliado de procedencia de animales (Prompt 10)', () => {
  beforeEach(async () => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    DatabaseManager.resetToDefaultDatabase();
    await db.open();
    await Promise.all(db.tables.map((t) => t.clear()));
    const now = new Date().toISOString();
    await db.ranches.put({
      id: RANCH_ID,
      remoteId: RANCH_ID,
      ranchId: RANCH_ID,
      nombre: 'Rancho Central',
      ubicacionGeneral: 'Norte',
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: 1,
      deletedAt: null
    });
    await db.lots.put({
      id: LOT_ID,
      remoteId: LOT_ID,
      ranchId: RANCH_ID,
      nombre: 'Potrero 1',
      capacidad: 100,
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: 1,
      deletedAt: null
    });
  });

  it('1. Permite alta offline y encolado en Outbox para las 8 procedencias del catálogo', async () => {
    const casos: Array<{ arete: string; procedencia: CattleInput['procedencia']; detalle: CattleInput['procedenciaDetalle'] }> = [
      { arete: 'P-1', procedencia: 'PROPIO', detalle: null },
      {
        arete: 'P-2',
        procedencia: 'COMPRADO',
        detalle: {
          fechaCompra: '2026-11-18',
          proveedor: 'Ganadería Norte',
          precioCompra: 24000,
          documentoReferencia: 'FAC-102',
          ranchoOrigen: 'Rancho El Roble'
        }
      },
      {
        arete: 'P-3',
        procedencia: 'NACIDO',
        detalle: { tipoNacimiento: 'Natural', notasGenealogia: 'Parto en corral' }
      },
      {
        arete: 'P-4',
        procedencia: 'DONADO',
        detalle: { fechaRecepcion: '2026-11-15', donante: 'Cooperativa Rural', documentoReferencia: 'ACTA-2' }
      },
      {
        arete: 'P-5',
        procedencia: 'TRANSFERIDO',
        detalle: { ranchoOrigen: 'Rancho Sur', fechaTransferencia: '2026-11-16', idMovimientoOrigen: 'MOV-88' }
      },
      {
        arete: 'P-6',
        procedencia: 'INTERCAMBIO',
        detalle: {
          contraparte: 'Rancho San Miguel',
          fechaIntercambio: '2026-11-17',
          descripcionIntercambio: 'Intercambio de 1 becerro por 1 novilla'
        }
      },
      {
        arete: 'P-7',
        procedencia: 'HEREDADO',
        detalle: { fechaHerencia: '2026-11-12', titularOrigen: 'Sucesión Gómez', documentoReferencia: 'ESC-99' }
      },
      {
        arete: 'P-8',
        procedencia: 'OTRO',
        detalle: { descripcionOtro: 'Asignación por programa estatal de repoblación' }
      }
    ];

    for (const c of casos) {
      const created = await CattleService.create(
        baseInput({
          arete: c.arete,
          procedencia: c.procedencia,
          procedenciaDetalle: c.detalle
        })
      );
      expect(created.animal.procedencia).toBe(c.procedencia);
      const saved = await CattleService.getById(created.animal.id);
      expect(saved?.procedencia).toBe(c.procedencia);
      if (c.detalle) {
        expect(saved?.procedenciaDetalle).toMatchObject(c.detalle);
      }
    }

    const outboxOps = await OutboxRepository.getAll();
    expect(outboxOps).toHaveLength(8);
  });

  it('2. Rechaza procedencias arbitrarias y campos condicionales obligatorios faltantes', async () => {
    expect(validateCattleInput(baseInput({ procedencia: 'Inventada99' })).procedencia).toBeDefined();
    expect(validateCattleInput(baseInput({ procedencia: 'OTRO', procedenciaDetalle: null })).procedenciaDetalle).toBeDefined();
    expect(validateCattleInput(baseInput({ procedencia: 'DONADO', procedenciaDetalle: {} })).procedenciaDetalle).toBeDefined();
    expect(validateCattleInput(baseInput({ procedencia: 'TRANSFERIDO', procedenciaDetalle: {} })).procedenciaDetalle).toBeDefined();
    expect(validateCattleInput(baseInput({ procedencia: 'INTERCAMBIO', procedenciaDetalle: { contraparte: 'X' } })).procedenciaDetalle).toBeDefined();
    expect(validateCattleInput(baseInput({ procedencia: 'HEREDADO', procedenciaDetalle: {} })).procedenciaDetalle).toBeDefined();
    expect(
      validateCattleInput(baseInput({ procedencia: 'COMPRADO', procedenciaDetalle: { precioCompra: -50 } })).procedenciaDetalle
    ).toBeDefined();

    await expect(
      CattleService.create(baseInput({ arete: 'BAD-1', procedencia: 'CualquierCosa' }))
    ).rejects.toThrow(CattleValidationError);
  });

  it('3. Normaliza registros legados y soporta edición preservando trazabilidad', async () => {
    expect(normalizeProcedenciaCode('Nacimiento en rancho')).toBe('NACIDO');
    expect(normalizeProcedenciaCode('Compra')).toBe('COMPRADO');
    expect(normalizeProcedenciaCode('Traslado')).toBe('TRANSFERIDO');
    expect(normalizeProcedenciaCode('Propio')).toBe('PROPIO');
    expect(getProcedenciaLabel('HEREDADO')).toMatch(/Heredado/i);

    const created = await CattleService.create(baseInput({ arete: 'LEG-1', procedencia: 'Propio' }));
    expect(created.animal.procedencia).toBe('PROPIO');

    const edited = await CattleService.update(
      created.animal.id,
      baseInput({
        arete: 'LEG-1',
        procedencia: 'OTRO',
        procedenciaDetalle: { descripcionOtro: 'Regularización de inventario histórico' }
      })
    );
    expect(edited.animal.procedencia).toBe('OTRO');
    expect(edited.animal.procedenciaDetalle?.descripcionOtro).toBe(
      'Regularización de inventario histórico'
    );
  });
});
