import {
  FeedingRepository,
  GenealogyRepository,
  HealthRepository,
  MediaRepository,
  MovementRepository,
  ReproductionRepository,
  TreatmentRepository,
  WeighingRepository
} from '../lib/database/repositories';
import type { BaseLocalEntity, LocalMovement } from '../lib/database/schema';
import type { Cattle } from '../types/cattle';
import { WEIGHING_ORIGIN_LABELS, weighingAmount } from '../types/weighing';
import { MOVEMENT_TYPE_LABELS, type MovementType } from '../types/movement';
import { WeighingService } from './weighing.service';

interface AnimalHistoryEvent {
  key: string;
  date: string;
  category: string;
  summary: string;
  status?: BaseLocalEntity['syncStatus'];
}

function lotOnDate(movements: LocalMovement[], date: string): string | undefined {
  const time = Date.parse(date);
  const priorMove = movements.find((move) => Date.parse(move.fecha) <= time);
  return priorMove?.destinoLotId;
}

export async function loadAnimalHistory(animal: Cattle) {
  const id = animal.id;
  const [movements, weighings, health, treatments, individualDiet, reproduction, genealogy, descendants, photos] =
    await Promise.all([
      MovementRepository.getByCattleId(id),
      WeighingRepository.getByCattleId(id),
      HealthRepository.getByCattleId(id),
      TreatmentRepository.getAllWithOptions({ cattleId: id }),
      FeedingRepository.getByCattleId(id),
      ReproductionRepository.getByCattleId(id),
      GenealogyRepository.getByCattleId(id),
      GenealogyRepository.getDescendantsOf(id),
      MediaRepository.getByCattleId(id)
    ]);
  const lotMovements = movements
    .filter((move) => ['Alta', 'CambioInterno', 'Traslado', 'Venta', 'Baja'].includes(move.tipo ?? ''))
    .sort((a, b) => Date.parse(b.fecha) - Date.parse(a.fecha) || b.createdAt.localeCompare(a.createdAt));
  const lots = new Set(lotMovements.flatMap((move) => move.destinoLotId ? [move.destinoLotId] : []));
  const lotDiet = (await Promise.all(Array.from(lots, (lotId) => FeedingRepository.getByLotId(lotId))))
    .flat()
    .filter((feeding) => feeding.lotId === lotOnDate(lotMovements, feeding.fecha));

  const event = (
    category: string,
    item: BaseLocalEntity,
    date: string,
    summary: string
  ): AnimalHistoryEvent => ({
    key: `${category}-${item.id}`,
    date,
    category,
    summary,
    status: item.syncStatus
  });

  const events = [
    ...movements.map((move) =>
      event('Movimiento', move, move.fecha, [
        MOVEMENT_TYPE_LABELS[move.tipo as MovementType] ?? move.tipo,
        move.motivo
      ].filter(Boolean).join(' · '))
    ),
    ...weighings.map((item) => {
      const weighing = WeighingService.toWeighing(item);
      const weight = weighingAmount(weighing);
      return event(
        WEIGHING_ORIGIN_LABELS[weighing.origenPesaje],
        item,
        weighing.fecha,
        weight === null ? 'Peso sin dato' : `${weight} kg`
      );
    }),
    ...health.map((item) => event('Sanidad', item, item.fecha, [item.tipo, item.descripcion].filter(Boolean).join(' · '))),
    ...treatments.map((item) => event('Tratamiento', item, item.fechaInicio, `${item.producto} · ${item.dosis} ${item.unidadDosis}`)),
    ...[...individualDiet, ...lotDiet].map((item) =>
      event(item.lotId ? 'Alimentación del lote' : 'Alimentación', item, item.fecha, [
        item.tipoAlimento,
        item.racion,
        [item.cantidadKg, item.unidad].filter((value) => value != null).join(' '),
        item.cambioDieta
      ].filter(Boolean).join(' · '))
    ),
    ...reproduction.map((item) => event('Reproducción', item, item.fecha, [item.evento, item.resultado].filter(Boolean).join(' · '))),
    ...photos.map((item) => event(item.tipo === 'Documento' ? 'Documento' : 'Fotografía', item, item.fechaCaptura, item.nombreArchivo))
  ];
  if (animal.fechaNacimiento) {
    events.push({
      key: 'nacimiento',
      date: animal.fechaNacimiento,
      category: 'Nacimiento',
      summary: 'Fecha registrada en el expediente'
    });
  }
  if (animal.fechaIngreso && !movements.some((move) => move.tipo === 'Alta')) {
    events.push({
      key: 'ingreso',
      date: animal.fechaIngreso,
      category: 'Ingreso',
      summary: 'Fecha registrada en el expediente'
    });
  }
  if (genealogy) {
    events.push(event('Genealogía documental', genealogy, genealogy.createdAt, genealogy.observaciones || 'Parentesco registrado'));
  }

  events.sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || a.key.localeCompare(b.key));
  return { events, genealogy, descendantsCount: descendants.length, photos };
}
