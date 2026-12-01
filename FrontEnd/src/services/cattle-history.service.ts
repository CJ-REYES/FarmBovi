import {
  AlertRepository,
  FeedingRepository,
  GenealogyRepository,
  HealthRepository,
  MediaRepository,
  MovementRepository,
  ReproductionRepository,
  TreatmentRepository,
  WeighingRepository
} from '../lib/database/repositories';
import type { BaseLocalEntity } from '../lib/database/schema';
import type { Cattle } from '../types/cattle';
import { WEIGHING_ORIGIN_LABELS, weighingAmount } from '../types/weighing';
import { MOVEMENT_TYPE_LABELS, type MovementType } from '../types/movement';
import { WeighingService } from './weighing.service';
import { buildAnimalLotHistory } from './animal-lot-history';

interface AnimalHistoryEvent {
  key: string;
  date: string;
  category: string;
  summary: string;
  status?: BaseLocalEntity['syncStatus'];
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
  const lotHistory = buildAnimalLotHistory(movements.map((move) => ({
    ...move, idLoteOrigen: move.origenLotId, idLoteDestino: move.destinoLotId
  })), animal.fechaIngreso);
  const [dietByLot, reminders] = await Promise.all([
    Promise.all(Array.from(lotHistory.lots, (lotId) => FeedingRepository.getByLotId(lotId))),
    AlertRepository.getByCattleId(id, animal.idRancho, treatments.filter((item) => item.ranchId === animal.idRancho)
      .flatMap((item) => typeof item.remoteId === 'string' && item.remoteId !== item.id ? [item.id, item.remoteId] : [item.id]))
  ]);
  const recordedLotDiet = dietByLot.flat();
  const lotDiet = recordedLotDiet.filter((feeding) => feeding.lotId && feeding.lotId === lotHistory.at(feeding.fecha));
  const lotHistoryIncomplete = !lotHistory.hasEntry || recordedLotDiet.some((feeding) => lotHistory.at(feeding.fecha) === undefined);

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
    ...reminders.map((item) => event('Recordatorio', item, item.fecha,
      `${item.mensaje} · ${item.estado ?? (item.leida ? 'Completado' : 'Pendiente')}`)),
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
  return { events, genealogy, descendantsCount: descendants.length, photos, lotHistoryIncomplete };
}
