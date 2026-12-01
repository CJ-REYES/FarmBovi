interface LotMovementEvidence {
  tipo?: string;
  fecha: string;
  createdAt: string;
  idLoteOrigen?: string | null;
  idLoteDestino?: string | null;
  esTransicionAplicada?: boolean | null;
  versionRegistro?: number;
  deletedAt?: string | null;
  syncStatus?: string;
}

interface AnimalPosition {
  fechaIngreso: string;
  idLote: string | null;
  estado: string;
  fechaSalida?: string | null;
  deletedAt?: string | null;
}

type Lot = string | null | undefined;
type Phase = 'active' | 'exited';

interface Position {
  lot: Lot;
  phase: Phase;
}

interface Boundary {
  time: number;
  recordedAt?: number;
  before?: Position;
  after?: Position;
  appliedEntry?: boolean;
  appliedExit?: boolean;
  uncertainBefore?: boolean;
}

const isoDate = /^(\d{4}-\d{2}-\d{2})(T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)?(Z|[+-]\d{2}:\d{2})?$/;
const transitions = new Set(['alta', 'cambiointerno', 'traslado', 'venta', 'baja']);
const hourInMs = 3_600_000;

function parseEffectiveTime(date: string | null | undefined): number | undefined {
  const match = isoDate.exec(date?.trim() ?? '');
  if (!match) return undefined;
  const [, day, clock, zone] = match;
  const parsedDay = new Date(day);
  if (!Number.isFinite(parsedDay.getTime()) || parsedDay.toISOString().slice(0, 10) !== day) return undefined;
  // REST and Pull can omit the zone on DATETIME values. The server stores them as UTC.
  const time = clock ? Date.parse(`${day}${clock}${zone ?? 'Z'}`) : parsedDay.getTime();
  return Number.isFinite(time) ? time : undefined;
}

function contradicts(left: Position | undefined, right: Position | undefined): boolean {
  return !!left && !!right && (left.phase !== right.phase ||
    (left.lot !== undefined && right.lot !== undefined && left.lot !== right.lot));
}

function interpret(movement: LotMovementEvidence, type: string, time: number): Boundary {
  const recordedAt = parseEffectiveTime(movement.createdAt);
  const applied = movement.esTransicionAplicada === true;
  const isExit = type === 'venta' || type === 'baja';
  const origin = applied ? movement.idLoteOrigen : movement.idLoteOrigen ?? undefined;
  const before: Position | undefined = type === 'alta' ? undefined : { lot: origin, phase: 'active' };

  if (movement.syncStatus === 'error' || movement.syncStatus === 'conflict') {
    return { time, recordedAt, uncertainBefore: true };
  }
  const originalVersion = movement.deletedAt ? 2 : 1;
  if (!applied && (movement.versionRegistro ?? 1) > originalVersion) {
    // A revised legacy row may have changed its effective date or location.
    return { time, recordedAt, uncertainBefore: true };
  }
  if (movement.deletedAt) return { time, recordedAt, before };

  const destination = movement.idLoteDestino;
  if (isExit) {
    return {
      time, recordedAt, before, after: destination ? undefined : { lot: null, phase: 'exited' },
      appliedExit: applied && !destination
    };
  }

  // A legacy empty destination can mean that no transition was applied.
  const lot = destination || (applied && destination === null ? null : undefined);
  return { time, recordedAt, before, after: { lot, phase: 'active' }, appliedEntry: applied && type === 'alta' };
}

function singlePosition(positions: readonly (Position | undefined)[]): Position | undefined {
  const first = positions[0];
  return first && positions.every((position) => position?.phase === first.phase && position.lot === first.lot)
    ? first
    : undefined;
}

function orderSameTimeEntryAndExit(points: readonly Boundary[]): [Boundary, Boundary] | undefined {
  if (points.length !== 2) return undefined;
  const entry = points.find((point) => point.appliedEntry);
  const exit = points.find((point) => point.appliedExit);
  const entryLot = entry?.after?.lot;
  // An entry and exit generated together share both timestamps. Their lot connects the two facts.
  return entry && exit && entryLot !== undefined && entryLot === exit.before?.lot
    ? [entry, exit]
    : undefined;
}

export function buildAnimalLotHistory(movements: readonly LotMovementEvidence[], animal: AnimalPosition) {
  const admittedAt = parseEffectiveTime(animal.fechaIngreso);
  const leftAt = parseEffectiveTime(animal.fechaSalida || animal.deletedAt);
  const exited = ['vendido', 'venta', 'baja'].includes(animal.estado.trim().toLowerCase()) || !!animal.deletedAt;
  const current: Position = { lot: exited ? null : animal.idLote, phase: exited ? 'exited' : 'active' };
  const boundaries: Boundary[] = [];
  let hasUndatedChange = false;

  for (const movement of movements) {
    const type = movement.tipo?.trim().toLowerCase().replace(/\s+/g, '');
    if (!type || !transitions.has(type) || movement.esTransicionAplicada === false) continue;
    const time = parseEffectiveTime(movement.fecha);
    if (time === undefined) {
      hasUndatedChange = true;
    } else if (admittedAt === undefined || time >= admittedAt) {
      boundaries.push(interpret(movement, type, time));
    }
  }

  boundaries.sort((a, b) => a.time - b.time || (a.recordedAt ?? 0) - (b.recordedAt ?? 0));
  const ordered: Boundary[] = [];
  for (let start = 0; start < boundaries.length;) {
    let end = start + 1;
    while (end < boundaries.length && boundaries[end].time === boundaries[start].time) end++;
    const sameTime = boundaries.slice(start, end);
    if (sameTime.length === 1) {
      ordered.push(sameTime[0]);
    } else if (sameTime.every((point, i) => point.recordedAt !== undefined &&
      (i === 0 || point.recordedAt !== sameTime[i - 1].recordedAt))) {
      ordered.push(...sameTime);
    } else {
      const entryThenExit = orderSameTimeEntryAndExit(sameTime);
      if (entryThenExit) {
        ordered.push(...entryThenExit);
      } else {
        ordered.push({
          time: sameTime[0].time,
          before: singlePosition(sameTime.map((point) => point.before)),
          after: singlePosition(sameTime.map((point) => point.after)),
          uncertainBefore: sameTime.some((point) => point.uncertainBefore)
        });
      }
    }
    start = end;
  }

  const last = ordered.at(-1);
  // The recorded business day may use a local offset between UTC−12 and UTC+14.
  const matchesDepartureDay = leftAt !== undefined && last?.after?.phase === 'exited' &&
    last.time >= leftAt - 14 * hourInMs && last.time < leftAt + 36 * hourInMs;
  if (exited && leftAt !== undefined && !matchesDepartureDay) {
    const index = ordered.findIndex(({ time }) => time >= leftAt);
    if (index >= 0) ordered.length = index;
    ordered.push({ time: leftAt });
  }

  const intervals = ordered.map((point, i) => {
    const next = ordered[i + 1];
    const conflicting = contradicts(point.after, next ? next.before : current);
    const bounded = next?.before?.lot !== undefined;
    const lot = conflicting || next?.uncertainBefore || (hasUndatedChange && !bounded)
      ? undefined
      : point.after?.lot;
    return { start: point.time, lot };
  });
  const lots = new Set(intervals.flatMap(({ lot }) => typeof lot === 'string' ? [lot] : []));
  const hasGaps = admittedAt === undefined || intervals[0]?.start !== admittedAt ||
    intervals.some((interval, i) => interval.lot === undefined && interval.start !== intervals[i + 1]?.start);

  const findLot = (time: number): Lot => {
    let left = 0;
    let right = intervals.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (intervals[middle].start <= time) left = middle + 1;
      else right = middle;
    }
    return intervals[left - 1]?.lot;
  };

  return {
    lots,
    hasGaps,
    at(date: string): Lot {
      const time = parseEffectiveTime(date);
      return time === undefined ? undefined : findLot(time);
    },
    isUncertainAt(date: string): boolean {
      const time = parseEffectiveTime(date);
      if (time === undefined) return true;
      return (admittedAt === undefined || time >= admittedAt) && findLot(time) === undefined;
    }
  };
}
