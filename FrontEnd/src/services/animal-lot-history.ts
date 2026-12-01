interface LotMovementEvidence {
  tipo?: string;
  fecha: string;
  createdAt: string;
  idLoteOrigen?: string | null;
  idLoteDestino?: string | null;
}

const lotTransitions = new Set(['alta', 'cambiointerno', 'cambio interno', 'traslado', 'venta', 'baja']);

export function buildAnimalLotHistory(movements: readonly LotMovementEvidence[], admission: string | undefined) {
  const admittedAt = Date.parse(admission ?? '');
  const ordered = movements.flatMap((movement) => {
    const type = movement.tipo?.toLowerCase();
    const time = Date.parse(movement.fecha);
    if (!type || !lotTransitions.has(type) || !Number.isFinite(time)) return [];
    return [{ ...movement, type, time }];
  }).sort((a, b) => a.time - b.time || a.createdAt.localeCompare(b.createdAt));

  const lots = new Set(ordered.flatMap((movement) => [movement.idLoteOrigen, movement.idLoteDestino]
    .filter((lot): lot is string => Boolean(lot))));

  return {
    lots,
    hasEntry: ordered.some((movement) => movement.type === 'alta'),
    at(date: string): string | null | undefined {
      const time = Date.parse(date);
      if (!Number.isFinite(time) || time < admittedAt) return undefined;

      let left = 0;
      let right = ordered.length;
      while (left < right) {
        const middle = Math.floor((left + right) / 2);
        if (ordered[middle].time <= time) left = middle + 1;
        else right = middle;
      }

      const previous = ordered[left - 1];
      const next = ordered[left];
      if (!previous) return undefined;

      const current = previous.idLoteDestino ?? null;
      if (next?.idLoteOrigen && next.idLoteOrigen !== current) return undefined;
      return current;
    }
  };
}
