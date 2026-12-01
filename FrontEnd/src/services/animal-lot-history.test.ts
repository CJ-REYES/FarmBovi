import { describe, expect, it } from 'vitest';
import { buildAnimalLotHistory } from './animal-lot-history';

type MovementEvidence = Parameters<typeof buildAnimalLotHistory>[0][number];
const animal = { fechaIngreso: '2026-10-01', idLote: 'A', estado: 'Activo' };

function movement(fecha: string, change: Partial<MovementEvidence>): MovementEvidence {
  return { fecha, createdAt: '2026-10-12T18:00:00Z', tipo: 'CambioInterno', ...change };
}

const entry = movement('2026-10-01', { tipo: 'Alta', idLoteDestino: 'A' });

describe('Evidencia de pertenencia histórica al lote', () => {
  it.each([undefined, null])('preserva el tramo anterior al cambio legado sin destino %s', (idLoteDestino) => {
    const history = buildAnimalLotHistory([
      entry, movement('2026-10-06', { idLoteOrigen: 'A', idLoteDestino })
    ], animal);

    expect(history.at('2026-10-05')).toBe('A');
    expect(history.at('2026-10-06')).toBeUndefined();
    expect(history.isUncertainAt('2026-10-06')).toBe(true);
    expect(history.hasGaps).toBe(true);
  });

  it('distingue desvinculación aplicada de historial ausente y omite movimientos documentales', () => {
    const history = buildAnimalLotHistory([
      entry,
      movement('2026-10-03', { idLoteOrigen: 'A', esTransicionAplicada: false }),
      movement('2026-10-04', { tipo: 'CambioPotrero', esTransicionAplicada: true }),
      movement('2026-10-06', { idLoteOrigen: 'A', idLoteDestino: null, esTransicionAplicada: true })
    ], { ...animal, idLote: null });

    expect(history.at('2026-09-30')).toBeUndefined();
    expect(history.isUncertainAt('2026-09-30')).toBe(false);
    expect(history.at('2026-10-04')).toBe('A');
    expect(history.at('2026-10-06')).toBeNull();
    expect(history.isUncertainAt('2026-10-06')).toBe(false);
    expect(history.hasGaps).toBe(false);
  });

  it('usa la fecha efectiva de una baja de movimiento como límite, sin reasignar su destino', () => {
    const current = { ...animal, idLote: 'B' };
    const removed = movement('2026-10-06', {
      idLoteOrigen: 'A', idLoteDestino: 'B', deletedAt: '2026-10-09', versionRegistro: 2
    });
    const history = buildAnimalLotHistory([entry, removed], current);

    expect(history.at('2026-10-05')).toBe('A');
    expect(history.at('2026-10-06')).toBeUndefined();
    expect(history.at('2026-10-12')).toBeUndefined();
    expect(buildAnimalLotHistory([entry], current).at('2026-10-05')).toBeUndefined();
  });

  it('mantiene los intervalos que rodean una discontinuidad entre destino y siguiente origen', () => {
    const history = buildAnimalLotHistory([
      movement('2026-10-08', { idLoteOrigen: 'C', idLoteDestino: 'D' }),
      movement('2026-10-04', { idLoteOrigen: 'A', idLoteDestino: 'B' }),
      entry
    ], { ...animal, idLote: 'D' });

    expect(history.at('2026-10-03')).toBe('A');
    expect(history.at('2026-10-05')).toBeUndefined();
    expect(history.at('2026-10-08')).toBe('D');
    expect(history.lots).toEqual(new Set(['A', 'D']));
  });

  it('evita extender el lote anterior hasta una fecha de movimiento editada sin confirmar', () => {
    const history = buildAnimalLotHistory([
      entry,
      movement('2026-10-08', { idLoteOrigen: 'A', idLoteDestino: 'B', syncStatus: 'conflict' })
    ], { ...animal, idLote: 'B' });

    expect(history.at('2026-10-07')).toBeUndefined();
    expect(history.isUncertainAt('2026-10-09')).toBe(true);
  });

  it('ordena instantes equivalentes según su registro y conserva la ambigüedad si no hay orden', () => {
    const first = movement('2026-10-04T02:00:00', {
      idLoteOrigen: 'A', idLoteDestino: 'B', createdAt: '2026-10-04T02:01:00Z'
    });
    const second = movement('2026-10-03T20:00:00-06:00', {
      idLoteOrigen: 'B', idLoteDestino: 'C', createdAt: '2026-10-03T20:02:00-06:00'
    });
    const current = { ...animal, idLote: 'C' };
    const ordered = buildAnimalLotHistory([second, entry, first], current);

    expect(ordered.at('2026-10-03T19:59:59-06:00')).toBe('A');
    expect(ordered.at('2026-10-04T02:00:00Z')).toBe('C');
    expect(ordered.hasGaps).toBe(false);
    expect(buildAnimalLotHistory([first, { ...second, createdAt: first.createdAt }, entry], current)
      .at('2026-10-04T02:00:00Z')).toBeUndefined();
  });

  it('respeta el instante de salida y limita la atribución aun si falta el movimiento de venta', () => {
    const sold = { ...animal, estado: 'Vendido', idLote: null, fechaSalida: '2026-10-08' };
    const exit = movement('2026-10-08T15:00:00Z', { tipo: 'Venta', idLoteOrigen: 'A' });
    const complete = buildAnimalLotHistory([entry, exit], sold);

    expect(complete.at('2026-10-08T14:00:00Z')).toBe('A');
    expect(complete.at('2026-10-08T15:00:00Z')).toBeNull();
    const incomplete = buildAnimalLotHistory([entry], sold);
    expect(incomplete.at('2026-10-07')).toBe('A');
    expect(incomplete.at('2026-10-08')).toBeUndefined();
  });

  it('mantiene la hora registrada si la fecha local de la salida pertenece al siguiente día UTC', () => {
    const sold = { ...animal, estado: 'Vendido', idLote: null, fechaSalida: '2026-10-08' };
    const exit = movement('2026-10-08T23:30:00-06:00', { tipo: 'Venta', idLoteOrigen: 'A' });
    const history = buildAnimalLotHistory([entry, exit], sold);

    expect(history.at('2026-10-09T02:00:00Z')).toBe('A');
    expect(history.at('2026-10-09T05:30:00Z')).toBeNull();
  });

  it.each(['A', null])('resuelve un alta y salida aplicadas con fechas idénticas y lote %s', (lot) => {
    const date = animal.fechaIngreso;
    const admitted = { ...entry, idLoteDestino: lot, esTransicionAplicada: true };
    const exit = movement(date, { tipo: 'Baja', idLoteOrigen: lot, idLoteDestino: null, esTransicionAplicada: true });
    const closed = { ...animal, idLote: null, estado: 'Baja', fechaSalida: date };
    const history = buildAnimalLotHistory([exit, admitted], closed);

    expect(history.at(date)).toBeNull();
    expect(history.hasGaps).toBe(false);
    expect(buildAnimalLotHistory([{ ...exit, idLoteOrigen: 'otro' }, admitted], closed).at(date)).toBeUndefined();
  });
});
