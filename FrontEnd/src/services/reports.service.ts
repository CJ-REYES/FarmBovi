import type { Cattle } from '../types/cattle';
import { isScaleWeighing } from '../types/weighing';
import { MOVEMENT_TYPE_LABELS, type MovementType } from '../types/movement';
import { buildAnimalLotHistory } from './animal-lot-history';
import {
  UNASSIGNED_LOT_FILTER_VALUE,
  UNASSIGNED_PASTURE_FILTER_VALUE,
  type ComputedReports,
  type DistributionItem,
  type ReportCategory,
  type ReportDataset,
  type ReportFilters
} from '../types/reports';
import { CattleService } from './cattle.service';
import { FeedingService } from './feeding.service';
import { HealthService } from './health.service';
import { isTreatmentPending } from './health.validation';
import { LotService } from './lot.service';
import { MovementService } from './movement.service';
import { ReproductionService } from './reproduction.service';
import { WeighingService } from './weighing.service';
import { computeWeightAnalytics } from './weighing.validation';

function extractDateKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const isoMatch = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (isoMatch) return isoMatch[1];

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  const year = parsed.getUTCFullYear();
  const month = String(parsed.getUTCMonth() + 1).padStart(2, '0');
  const day = String(parsed.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isWithinDateRange(
  rawDate: string | null | undefined,
  fechaDesde: string,
  fechaHasta: string
): boolean {
  const from = fechaDesde.trim();
  const to = fechaHasta.trim();
  if (!from && !to) return true;

  const key = extractDateKey(rawDate);
  if (!key) return false;
  if (from && key < from) return false;
  if (to && key > to) return false;
  return true;
}

function calculateAgeInMonths(fechaNacimiento: string, referenceDate: Date): number | null {
  const key = extractDateKey(fechaNacimiento);
  if (!key) return null;
  const [y, m, d] = key.split('-').map(Number);
  if (!y || !m || !d) return null;

  const refYear = referenceDate.getUTCFullYear();
  const refMonth = referenceDate.getUTCMonth() + 1;
  const refDay = referenceDate.getUTCDate();

  let months = (refYear - y) * 12 + (refMonth - m);
  if (refDay < d) {
    months -= 1;
  }
  return Math.max(0, months);
}

/**
 * Clasifica un animal de forma determinística a partir de `sexo` y `fechaNacimiento` reales.
 * Cuando falta `fechaNacimiento` no inventa edad: lo clasifica explícitamente sin fecha.
 */
export function classifyAnimalCategory(
  animal: Pick<Cattle, 'sexo' | 'fechaNacimiento'>,
  referenceDate: Date = new Date()
): ReportCategory {
  const normalizedSex = (animal.sexo || '').trim().toLowerCase();
  const isFemale = normalizedSex === 'hembra' || normalizedSex === 'f';
  const isMale = normalizedSex === 'macho' || normalizedSex === 'm';

  if (!isFemale && !isMale) {
    return 'Sin clasificar';
  }

  if (!animal.fechaNacimiento) {
    return isFemale ? 'Hembra (sin fecha nac.)' : 'Macho (sin fecha nac.)';
  }

  const ageMonths = calculateAgeInMonths(animal.fechaNacimiento, referenceDate);
  if (ageMonths === null) {
    return isFemale ? 'Hembra (sin fecha nac.)' : 'Macho (sin fecha nac.)';
  }

  if (isFemale) {
    if (ageMonths < 12) return 'Becerra';
    if (ageMonths < 24) return 'Novilla';
    return 'Vaca';
  }

  if (ageMonths < 12) return 'Becerro';
  if (ageMonths < 24) return 'Novillo';
  return 'Toro';
}

function buildDistribution(
  counts: Map<string, { label: string; count: number; detail?: string }>,
  total: number
): DistributionItem[] {
  return Array.from(counts.entries())
    .map(([key, item]) => ({
      key,
      label: item.label,
      count: item.count,
      percentage: total > 0 ? Math.round((item.count / total) * 1000) / 10 : 0,
      detail: item.detail
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'es'));
}

const feedingUnits: Record<string, { unidad: string; factor: number }> = {
  kg: { unidad: 'kg', factor: 1 },
  kilogramo: { unidad: 'kg', factor: 1 },
  kilogramos: { unidad: 'kg', factor: 1 },
  kilo: { unidad: 'kg', factor: 1 },
  kilos: { unidad: 'kg', factor: 1 },
  g: { unidad: 'kg', factor: 0.001 },
  gramo: { unidad: 'kg', factor: 0.001 },
  gramos: { unidad: 'kg', factor: 0.001 },
  l: { unidad: 'L', factor: 1 },
  litro: { unidad: 'L', factor: 1 },
  litros: { unidad: 'L', factor: 1 },
  ml: { unidad: 'L', factor: 0.001 },
  mililitro: { unidad: 'L', factor: 0.001 },
  mililitros: { unidad: 'L', factor: 0.001 },
  paca: { unidad: 'pacas', factor: 1 },
  pacas: { unidad: 'pacas', factor: 1 }
};

function feedingTotals(amounts: ReadonlyMap<string | null, number>) {
  return Array.from(amounts, ([unidad, cantidad]) => ({ unidad, cantidad: Math.round(cantidad * 1e6) / 1e6 }));
}

function resolveMovementTypeLabel(tipo: string): string {
  if (tipo in MOVEMENT_TYPE_LABELS) {
    return MOVEMENT_TYPE_LABELS[tipo as MovementType];
  }
  return tipo || 'Sin tipo';
}

export const ReportsService = {
  /**
   * Carga todos los conjuntos reales desde los servicios del proyecto (API REST cuando hay red
   * + respaldo IndexedDB para operación 100% offline).
   */
  async loadDataset(options?: { includeDeleted?: boolean; ranchId?: string }): Promise<ReportDataset> {
    const includeDeleted = Boolean(options?.includeDeleted);
    const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    const matchesRanch = (id: string | undefined) => !options?.ranchId || id === options.ranchId;

    const [
      cattleRes,
      lotsRes,
      weighingsRes,
      healthRes,
      feedingRes,
      reproductionRes,
      movementsRes
    ] = await Promise.allSettled([
      CattleService.getAll({ includeDeleted }),
      LotService.getAll({ includeDeleted }),
      WeighingService.getAll({ includeDeleted, order: 'asc' }),
      HealthService.getAll({ includeDeleted, order: 'desc' }),
      FeedingService.getAll({ includeDeleted, order: 'desc' }),
      ReproductionService.getAll({ includeDeleted, order: 'desc' }),
      MovementService.getAll({ includeDeleted: true, order: 'desc' })
    ]);

    const results = [
      cattleRes,
      lotsRes,
      weighingsRes,
      healthRes,
      feedingRes,
      reproductionRes,
      movementsRes
    ];
    if (results.every((r) => r.status === 'rejected')) {
      throw new Error(
        'No fue posible cargar los datos de reportes ni desde el servidor ni desde IndexedDB.'
      );
    }

    const warnings: string[] = [];
    const registerRejection = (label: string, reason: unknown) => {
      const msg = reason instanceof Error ? reason.message : 'Error inesperado';
      warnings.push(`${label}: ${msg}`);
    };

    const cattle = cattleRes.status === 'fulfilled' ? cattleRes.value.data : [];
    if (cattleRes.status === 'rejected') registerRejection('Animales', cattleRes.reason);
    else if (cattleRes.value.warning) warnings.push(cattleRes.value.warning);

    const lots = lotsRes.status === 'fulfilled' ? lotsRes.value.data : [];
    if (lotsRes.status === 'rejected') registerRejection('Lotes', lotsRes.reason);
    else if (lotsRes.value.warning) warnings.push(lotsRes.value.warning);

    const weighings = weighingsRes.status === 'fulfilled' ? weighingsRes.value.data : [];
    if (weighingsRes.status === 'rejected') registerRejection('Pesajes', weighingsRes.reason);

    const healthEvents = healthRes.status === 'fulfilled' ? healthRes.value.events : [];
    const treatments = healthRes.status === 'fulfilled' ? healthRes.value.treatments : [];
    if (healthRes.status === 'rejected') registerRejection('Sanidad', healthRes.reason);
    else if (healthRes.value.warning) warnings.push(healthRes.value.warning);

    const feedingRecords = feedingRes.status === 'fulfilled' ? feedingRes.value.data : [];
    if (feedingRes.status === 'rejected') registerRejection('Alimentación', feedingRes.reason);
    else if (feedingRes.value.warning) warnings.push(feedingRes.value.warning);

    const reproductionEvents =
      reproductionRes.status === 'fulfilled' ? reproductionRes.value.data : [];
    if (reproductionRes.status === 'rejected') {
      registerRejection('Reproducción', reproductionRes.reason);
    } else if (reproductionRes.value.warning) {
      warnings.push(reproductionRes.value.warning);
    }

    const ranchByAnimal = new Map(cattle.flatMap((animal) => [
      [animal.id, animal.idRancho], [animal.idAnimal, animal.idRancho]
    ] as const));
    const movements = movementsRes.status === 'fulfilled'
      ? movementsRes.value.data.filter((row) => matchesRanch(row.idRancho || ranchByAnimal.get(row.idAnimal)))
      : [];
    if (movementsRes.status === 'rejected') registerRejection('Movimientos', movementsRes.reason);
    else if (movementsRes.value.warning) warnings.push(movementsRes.value.warning);

    const remoteCapableSources = [
      cattleRes.status === 'fulfilled' ? cattleRes.value.source : 'cache',
      lotsRes.status === 'fulfilled' ? lotsRes.value.source : 'cache',
      healthRes.status === 'fulfilled' ? healthRes.value.source : 'cache',
      feedingRes.status === 'fulfilled' ? feedingRes.value.source : 'cache',
      reproductionRes.status === 'fulfilled' ? reproductionRes.value.source : 'cache',
      movementsRes.status === 'fulfilled' ? movementsRes.value.source : 'cache'
    ];

    const serverCount = remoteCapableSources.filter((s) => s === 'server').length;
    const dataSource: ReportDataset['dataSource'] =
      isOffline || serverCount === 0
        ? 'cache'
        : serverCount === remoteCapableSources.length
          ? 'server'
          : 'mixed';

    return {
      cattle: cattle.filter((row) => matchesRanch(row.idRancho)),
      lots: lots.filter((row) => matchesRanch(row.idRancho)),
      pastures: (cattleRes.status === 'fulfilled' ? cattleRes.value.pastures ?? [] : [])
        .filter((row) => matchesRanch(row.ranchId)),
      weighings: weighings.filter((row) => matchesRanch(row.idRancho)),
      healthEvents: healthEvents.filter((row) => matchesRanch(row.idRancho)),
      treatments: treatments.filter((row) => matchesRanch(row.idRancho)),
      feedingRecords: feedingRecords.filter((row) => matchesRanch(row.idRancho)),
      reproductionEvents: reproductionEvents.filter((row) => matchesRanch(row.idRancho)),
      movements: includeDeleted ? movements : movements.filter((row) => !row.deletedAt),
      deletedMovements: includeDeleted ? undefined : movements.filter((row) => !!row.deletedAt),
      dataSource,
      isOffline,
      warnings: Array.from(new Set(warnings)),
      loadedAt: new Date().toISOString()
    };
  },

  /**
   * Calcula todos los indicadores reales aplicando de forma consistente los filtros de
   * fecha, animal, categoría y potrero. Todos los totales coinciden con los registros reales.
   */
  computeReports(
    dataset: ReportDataset,
    filters: ReportFilters,
    referenceDate: Date = new Date()
  ): ComputedReports {
    const lotNameById: Record<string, string> = {};
    const pastureNameById: Record<string, string> = {};
    for (const pasture of dataset.pastures ?? []) {
      pastureNameById[pasture.id] = pasture.nombre;
    }
    for (const lot of dataset.lots) {
      lotNameById[lot.idLote] = lot.nombre;
      lotNameById[lot.id] = lot.nombre;
    }

    const animalCategoryById: Record<string, ReportCategory> = {};
    const animalAreteById: Record<string, string> = {};

    for (const animal of dataset.cattle) {
      const category = classifyAnimalCategory(animal, referenceDate);
      animalCategoryById[animal.id] = category;
      animalCategoryById[animal.idAnimal] = category;
      animalAreteById[animal.id] = animal.arete;
      animalAreteById[animal.idAnimal] = animal.arete;
    }

    // 1. Filtrar padrón de animales por cohorte (animal, categoría, potrero)
    const filteredAnimals = dataset.cattle.filter((animal) => {
      if (filters.animalId && animal.id !== filters.animalId && animal.idAnimal !== filters.animalId) {
        return false;
      }

      if (filters.categoria) {
        const cat = animalCategoryById[animal.id];
        if (cat !== filters.categoria) return false;
      }

      if (filters.loteId) {
        if (filters.loteId === UNASSIGNED_LOT_FILTER_VALUE) {
          if (animal.idLote) return false;
        } else if (animal.idLote !== filters.loteId) {
          return false;
        }
      }
      if (filters.potreroId) {
        if (filters.potreroId === UNASSIGNED_PASTURE_FILTER_VALUE) {
          if (animal.idPotrero) return false;
        } else if (animal.idPotrero !== filters.potreroId) {
          return false;
        }
      }

      return true;
    });

    const hasCohortFilter = Boolean(filters.animalId || filters.categoria || filters.loteId || filters.potreroId);
    const allowedAnimalIds = new Set<string>();
    for (const animal of filteredAnimals) {
      allowedAnimalIds.add(animal.id);
      allowedAnimalIds.add(animal.idAnimal);
    }

    const matchesAnimalCohort = (idAnimal: string | null | undefined): boolean => {
      if (!hasCohortFilter) return true;
      if (!idAnimal) return false;
      return allowedAnimalIds.has(idAnimal);
    };

    // 2. Filtrar pesajes reales
    const filteredWeighings = dataset.weighings.filter(
      (w) =>
        matchesAnimalCohort(w.idAnimal) &&
        isWithinDateRange(w.fecha, filters.fechaDesde, filters.fechaHasta)
    );

    // 3. Filtrar eventos sanitarios
    const filteredHealthEvents = dataset.healthEvents.filter(
      (ev) =>
        matchesAnimalCohort(ev.idAnimal) &&
        isWithinDateRange(ev.fecha, filters.fechaDesde, filters.fechaHasta)
    );

    // 4. Filtrar tratamientos (y extraer pendientes)
    const filteredTreatments = dataset.treatments.filter(
      (t) =>
        matchesAnimalCohort(t.idAnimal) &&
        isWithinDateRange(t.fechaInicio, filters.fechaDesde, filters.fechaHasta)
    );
    const tratamientosPendientesLista = filteredTreatments.filter((t) =>
      isTreatmentPending(t.estado)
    );

    // Los filtros de dieta consultan la pertenencia histórica, independientemente del padrón actual.
    const feedingHasCattleFilter = Boolean(filters.animalId || filters.categoria || filters.potreroId);
    type LotHistory = ReturnType<typeof buildAnimalLotHistory>;
    const feedingHistoryByAnimal = new Map<string, LotHistory>();
    const feedingHistoriesByLot = new Map<string, LotHistory[]>();
    const incompleteHistoriesByRanch = new Map<string, LotHistory[]>();
    const incompleteHistories: LotHistory[] = [];
    if (hasCohortFilter) {
      const animalIdByAlias = new Map(dataset.cattle.flatMap((animal) => [
        [animal.id, animal.idAnimal], [animal.idAnimal, animal.idAnimal]
      ] as const));
      const movementsByAnimal = new Map<string, ReportDataset['movements']>();
      for (const movement of [...dataset.movements, ...dataset.deletedMovements ?? []]) {
        const animalId = animalIdByAlias.get(movement.idAnimal);
        if (!animalId) continue;
        const records = movementsByAnimal.get(animalId) ?? [];
        records.push(movement);
        movementsByAnimal.set(animalId, records);
      }
      for (const animal of dataset.cattle) {
        if (filters.animalId && animal.id !== filters.animalId && animal.idAnimal !== filters.animalId) continue;
        if (filters.categoria && animalCategoryById[animal.id] !== filters.categoria) continue;
        if (filters.potreroId && (animal.idPotrero ?? UNASSIGNED_PASTURE_FILTER_VALUE) !== filters.potreroId) continue;

        const history = buildAnimalLotHistory(
          movementsByAnimal.get(animal.idAnimal) ?? [], animal
        );
        feedingHistoryByAnimal.set(animal.id, history);
        feedingHistoryByAnimal.set(animal.idAnimal, history);
        if (history.hasGaps) {
          const histories = incompleteHistoriesByRanch.get(animal.idRancho) ?? [];
          histories.push(history);
          incompleteHistoriesByRanch.set(animal.idRancho, histories);
          incompleteHistories.push(history);
        }
        for (const lot of history.lots) {
          const histories = feedingHistoriesByLot.get(lot) ?? [];
          histories.push(history);
          feedingHistoriesByLot.set(lot, histories);
        }
      }
    }

    let registrosSinPertenenciaDemostrada = 0;
    const filteredFeeding = dataset.feedingRecords.filter((f) => {
      if (!isWithinDateRange(f.inicio, filters.fechaDesde, filters.fechaHasta)) {
        return false;
      }

      if (!hasCohortFilter) return true;

      if (f.idAnimal) {
        const history = feedingHistoryByAnimal.get(f.idAnimal);
        if (!history) return false;
        if (!filters.loteId) return true;
        const lot = history.at(f.inicio);
        if (lot === undefined && history.isUncertainAt(f.inicio)) registrosSinPertenenciaDemostrada++;
        return lot === (filters.loteId === UNASSIGNED_LOT_FILTER_VALUE ? null : filters.loteId);
      }

      if (!f.idLote || (filters.loteId && f.idLote !== filters.loteId)) return false;
      if (!feedingHasCattleFilter) return true;

      if (feedingHistoriesByLot.get(f.idLote)?.some((history) => history.at(f.inicio) === f.idLote)) return true;
      const incomplete = f.idRancho ? incompleteHistoriesByRanch.get(f.idRancho) : incompleteHistories;
      if (incomplete?.some((history) => history.isUncertainAt(f.inicio))) registrosSinPertenenciaDemostrada++;
      return false;
    });

    // 6. Filtrar eventos reproductivos
    const filteredReproduction = dataset.reproductionEvents.filter(
      (r) =>
        matchesAnimalCohort(r.idAnimal) &&
        isWithinDateRange(r.fecha, filters.fechaDesde, filters.fechaHasta)
    );

    // 7. Filtrar movimientos registrados
    const filteredMovements = dataset.movements.filter((m) => {
      if (!isWithinDateRange(m.fecha, filters.fechaDesde, filters.fechaHasta)) {
        return false;
      }
      if (!hasCohortFilter) return true;

      if (filters.animalId || filters.categoria) {
        return allowedAnimalIds.has(m.idAnimal);
      }

      if (filters.potreroId) {
        if (allowedAnimalIds.has(m.idAnimal)) return true;
        if (filters.loteId || filters.potreroId === UNASSIGNED_PASTURE_FILTER_VALUE) return false;
        return m.idPotreroOrigen === filters.potreroId || m.idPotreroDestino === filters.potreroId;
      }

      if (filters.loteId) {
        if (filters.loteId === UNASSIGNED_LOT_FILTER_VALUE) {
          return allowedAnimalIds.has(m.idAnimal);
        }
        return (
          allowedAnimalIds.has(m.idAnimal) ||
          m.idLoteOrigen === filters.loteId ||
          m.idLoteDestino === filters.loteId
        );
      }

      return true;
    });

    // 8. Distribuciones del padrón filtrado
    const categoryCounts = new Map<string, { label: string; count: number }>();
    const lotCounts = new Map<string, { label: string; count: number; detail?: string }>();
    const pastureCounts = new Map<string, { label: string; count: number }>();
    const sexoCounts = new Map<string, { label: string; count: number }>();
    const estadoCounts = new Map<string, { label: string; count: number }>();

    let animalesActivos = 0;
    let animalesVendidos = 0;
    let animalesBaja = 0;
    let ingresosEnPeriodo = 0;

    for (const animal of filteredAnimals) {
      const cat = animalCategoryById[animal.id] || 'Sin clasificar';
      const catEntry = categoryCounts.get(cat) ?? { label: cat, count: 0 };
      catEntry.count += 1;
      categoryCounts.set(cat, catEntry);

      const lotKey = animal.idLote || UNASSIGNED_LOT_FILTER_VALUE;
      const lotLabel = animal.idLote
        ? lotNameById[animal.idLote] || `Lote (${animal.idLote.slice(0, 8)})`
        : 'Sin lote asignado';
      const lotEntry = lotCounts.get(lotKey) ?? { label: lotLabel, count: 0 };
      lotEntry.count += 1;
      lotCounts.set(lotKey, lotEntry);
      const pastureKey = animal.idPotrero || UNASSIGNED_PASTURE_FILTER_VALUE;
      const pastureLabel = animal.idPotrero
        ? pastureNameById[animal.idPotrero] ?? 'Potrero asignado'
        : 'Sin potrero asignado';
      const pastureEntry = pastureCounts.get(pastureKey) ?? { label: pastureLabel, count: 0 };
      pastureEntry.count += 1;
      pastureCounts.set(pastureKey, pastureEntry);

      const sexLabel = animal.sexo || 'Sin definir';
      const sexEntry = sexoCounts.get(sexLabel) ?? { label: sexLabel, count: 0 };
      sexEntry.count += 1;
      sexoCounts.set(sexLabel, sexEntry);

      const estadoLabel = animal.estado || 'Activo';
      const estadoEntry = estadoCounts.get(estadoLabel) ?? { label: estadoLabel, count: 0 };
      estadoEntry.count += 1;
      estadoCounts.set(estadoLabel, estadoEntry);

      const normEstado = estadoLabel.toLowerCase();
      if (normEstado === 'activo') animalesActivos += 1;
      else if (normEstado === 'vendido') animalesVendidos += 1;
      else if (normEstado === 'baja') animalesBaja += 1;

      if (isWithinDateRange(animal.fechaIngreso, filters.fechaDesde, filters.fechaHasta)) {
        ingresosEnPeriodo += 1;
      }
    }

    // 9. Evolución real de peso
    const rawWeightAnalytics = computeWeightAnalytics(
      filteredWeighings,
      filteredAnimals,
      filters.animalId || 'todos'
    );
    const latestWeights = rawWeightAnalytics.latestByAnimal.map((item) => item.latestWeightKg);
    const allWeights = filteredWeighings.filter(isScaleWeighing).map((w) => w.pesoRealKg);
    const evolucionPeso = {
      totalWeighings: allWeights.length,
      averageLatestWeightKg:
        latestWeights.length > 0
          ? Math.round(
              (latestWeights.reduce((acc, v) => acc + v, 0) / latestWeights.length) * 100
            ) / 100
          : null,
      minWeightKg: allWeights.length > 0 ? Math.min(...allWeights) : null,
      maxWeightKg: allWeights.length > 0 ? Math.max(...allWeights) : null,
      averageGdpKgDay: rawWeightAnalytics.averageGdpKgDay,
      evolutionPoints: rawWeightAnalytics.evolutionPoints,
      latestByAnimal: rawWeightAnalytics.latestByAnimal
    };

    // 10. Distribuciones de sanidad, alimentación, reproducción y movimientos
    const healthTypeCounts = new Map<string, { label: string; count: number }>();
    for (const ev of filteredHealthEvents) {
      const key = ev.tipo.trim() || 'Otro';
      const entry = healthTypeCounts.get(key) ?? { label: key, count: 0 };
      entry.count += 1;
      healthTypeCounts.set(key, entry);
    }

    const feedTypeCounts = new Map<string, { label: string; count: number; detail?: string }>();
    let feedingPorLote = 0;
    let feedingPorAnimal = 0;
    const qtyByUnit = new Map<string | null, number>();
    const qtyByFeed = new Map<string, Map<string | null, number>>();

    for (const f of filteredFeeding) {
      if (f.targetType === 'lote' || (f.idLote && !f.idAnimal)) feedingPorLote += 1;
      else feedingPorAnimal += 1;

      const rawUnit = f.unidad?.trim() ?? '';
      const conversion = feedingUnits[rawUnit.toLowerCase()];
      const unidad = conversion?.unidad ?? (rawUnit || null);
      const amount = (Number(f.cantidad) || 0) * (conversion?.factor ?? 1);
      qtyByUnit.set(unidad, (qtyByUnit.get(unidad) ?? 0) + amount);

      const key = f.alimento.trim() || 'Sin especificar';
      const entry = feedTypeCounts.get(key) ?? { label: key, count: 0 };
      entry.count += 1;
      feedTypeCounts.set(key, entry);
      const amounts = qtyByFeed.get(key) ?? new Map<string | null, number>();
      amounts.set(unidad, (amounts.get(unidad) ?? 0) + amount);
      qtyByFeed.set(key, amounts);
    }

    for (const [key, entry] of feedTypeCounts.entries()) {
      entry.detail = feedingTotals(qtyByFeed.get(key)!)
        .map(({ unidad, cantidad }) => `${cantidad} ${unidad ?? '(unidad desconocida)'}`).join(' · ');
    }

    const reproTypeCounts = new Map<string, { label: string; count: number }>();
    for (const r of filteredReproduction) {
      const key = r.tipo.trim() || 'Sin tipo';
      const entry = reproTypeCounts.get(key) ?? { label: key, count: 0 };
      entry.count += 1;
      reproTypeCounts.set(key, entry);
    }

    const movTypeCounts = new Map<string, { label: string; count: number }>();
    for (const m of filteredMovements) {
      const key = m.tipo || 'Otro';
      const entry = movTypeCounts.get(key) ?? {
        label: resolveMovementTypeLabel(key),
        count: 0
      };
      entry.count += 1;
      movTypeCounts.set(key, entry);
    }

    return {
      kpis: {
        totalAnimales: filteredAnimals.length,
        animalesActivos,
        animalesVendidos,
        animalesBaja,
        ingresosEnPeriodo,
        totalPesajes: allWeights.length,
        pesoPromedioKg: evolucionPeso.averageLatestWeightKg,
        eventosSanitarios: filteredHealthEvents.length,
        tratamientosPendientes: tratamientosPendientesLista.length,
        actividadesAlimentacion: filteredFeeding.length,
        eventosReproductivos: filteredReproduction.length,
        movimientosRegistrados: filteredMovements.length
      },
      porCategoria: buildDistribution(categoryCounts, filteredAnimals.length),
      porLote: buildDistribution(lotCounts, filteredAnimals.length),
      porPotrero: buildDistribution(pastureCounts, filteredAnimals.length),
      porSexo: buildDistribution(sexoCounts, filteredAnimals.length),
      porEstado: buildDistribution(estadoCounts, filteredAnimals.length),
      evolucionPeso,
      sanidadPorTipo: buildDistribution(healthTypeCounts, filteredHealthEvents.length),
      tratamientosPendientesLista,
      alimentacion: {
        totalActividades: filteredFeeding.length,
        porLote: feedingPorLote,
        porAnimal: feedingPorAnimal,
        totalCantidadKg: Math.round((qtyByUnit.get('kg') ?? 0) * 100) / 100,
        cantidadesPorUnidad: feedingTotals(qtyByUnit),
        registrosSinPertenenciaDemostrada,
        porAlimento: buildDistribution(feedTypeCounts, filteredFeeding.length)
      },
      reproduccionPorTipo: buildDistribution(reproTypeCounts, filteredReproduction.length),
      movimientosPorTipo: buildDistribution(movTypeCounts, filteredMovements.length),
      filteredAnimals,
      filteredWeighings,
      filteredHealthEvents,
      filteredTreatments,
      filteredFeeding,
      filteredReproduction,
      filteredMovements,
      lotNameById,
      pastureNameById,
      animalAreteById,
      animalCategoryById
    };
  }
};
