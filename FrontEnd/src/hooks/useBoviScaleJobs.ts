import { useState, useEffect, useCallback, useRef } from 'react';
import { db } from '../lib/database/db';
import { MediaRepository } from '../lib/database/repositories/media.repository';
import { WeighingRepository } from '../lib/database/repositories/weighing.repository';
import { BoviScaleAnalysisService } from '../services/boviscale-analysis.service';
import type {
  LocalCattle,
  LocalMedia,
  LocalWeighing,
  LocalWeighingAnalysisJob,
  OutboxOperationState
} from '../lib/database/schema';

export interface EnrichedBoviScaleJob {
  job: LocalWeighingAnalysisJob;
  media?: LocalMedia;
  cattle?: LocalCattle;
  confirmedWeighing?: LocalWeighing;
  outboxState?: OutboxOperationState;
}

const ACTIVE_POLLING_STATES = new Set([
  'pendiente_de_analisis',
  'enviando_analisis',
  'error_analisis',
  'cuota_excedida'
]);

export async function loadEnrichedBoviScaleJobs(): Promise<EnrichedBoviScaleJob[]> {
  const rawJobs = await MediaRepository.getAllAnalysisJobs();
  if (rawJobs.length === 0) return [];

  const mediaIds = Array.from(new Set(rawJobs.map((j) => j.idMedia)));
  const cattleIds = Array.from(new Set(rawJobs.map((j) => j.idBovino)));
  const weighingIds = Array.from(
    new Set(rawJobs.map((j) => j.idPesajeConfirmado).filter((id): id is string => Boolean(id)))
  );
  const opIds = Array.from(
    new Set(rawJobs.map((j) => j.idOperacion).filter((id): id is string => Boolean(id)))
  );

  // 4 lecturas masivas `bulkGet` en lugar de 4*N lecturas individuales N+1
  const [mediaRows, cattleRows, weighingRows, outboxRows] = await Promise.all([
    mediaIds.length > 0 ? db.media.bulkGet(mediaIds) : Promise.resolve([]),
    cattleIds.length > 0 ? db.cattle.bulkGet(cattleIds) : Promise.resolve([]),
    weighingIds.length > 0 ? db.weighings.bulkGet(weighingIds) : Promise.resolve([]),
    opIds.length > 0 ? db.outbox.bulkGet(opIds) : Promise.resolve([])
  ]);

  const mediaById = new Map<string, LocalMedia>();
  for (const row of mediaRows) {
    if (row) mediaById.set(row.id, row);
  }
  const cattleById = new Map<string, LocalCattle>();
  for (const row of cattleRows) {
    if (row) cattleById.set(row.id, row);
  }
  const weighingById = new Map<string, LocalWeighing>();
  for (const row of weighingRows) {
    if (row) weighingById.set(row.id, row);
  }
  const outboxById = new Map<string, OutboxOperationState>();
  for (const row of outboxRows) {
    if (row) outboxById.set(row.id, row.estado);
  }

  return rawJobs.map((job) => ({
    job,
    media: mediaById.get(job.idMedia),
    cattle: cattleById.get(job.idBovino),
    confirmedWeighing: job.idPesajeConfirmado ? weighingById.get(job.idPesajeConfirmado) : undefined,
    outboxState: job.idOperacion ? outboxById.get(job.idOperacion) : undefined
  }));
}

export function useBoviScaleJobs() {
  const [jobs, setJobs] = useState<EnrichedBoviScaleJob[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const hasActiveJobsRef = useRef<boolean>(false);

  const reloadJobs = useCallback(async () => {
    try {
      const enriched = await loadEnrichedBoviScaleJobs();
      hasActiveJobsRef.current = enriched.some((item) =>
        ACTIVE_POLLING_STATES.has(item.job.estado)
      );
      setJobs(enriched);
      setError(null);
    } catch (err) {
      console.error('Error al cargar capturas de BoviScale:', err);
      setError('No se pudieron cargar las capturas locales de pesaje.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;

    const init = async () => {
      await reloadJobs();
      if (active && typeof navigator !== 'undefined' && navigator.onLine) {
        await BoviScaleAnalysisService.processPendingQueue();
        if (active) await reloadJobs();
      }
    };

    void init();

    const handleOnline = () => {
      void (async () => {
        await BoviScaleAnalysisService.processPendingQueue();
        if (active) await reloadJobs();
      })();
    };

    window.addEventListener('online', handleOnline);
    const interval = window.setInterval(() => {
      // Ahorro de batería y RAM móvil: no sondear en segundo plano ni cuando no hay trabajos activos
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      if (!hasActiveJobsRef.current) {
        return;
      }
      void (async () => {
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          await BoviScaleAnalysisService.processPendingQueue();
        }
        if (active) await reloadJobs();
      })();
    }, 15000);

    return () => {
      active = false;
      window.removeEventListener('online', handleOnline);
      window.clearInterval(interval);
    };
  }, [reloadJobs]);

  const captureEvidence = async (params: {
    fileOrBlob: Blob;
    idBovino: string;
    angulo?: string;
    distanciaEstimadaCm?: number;
  }) => {
    const result = await MediaRepository.saveCapture({
      fileOrBlob: params.fileOrBlob,
      tipo: 'BoviScaleVision',
      entidadRelacionada: 'cattle',
      idEntidadRelacionada: params.idBovino,
      cattleId: params.idBovino,
      crearTrabajoPesaje: true,
      metadatosCaptura: {
        angulo: params.angulo || 'Lateral 90°',
        distanciaEstimadaCm: params.distanciaEstimadaCm,
        dispositivo: typeof navigator !== 'undefined' ? navigator.platform : 'PWA'
      }
    });

    await reloadJobs();

    // Disparo asíncrono no bloqueante si hay conexión; si no hay red, permanece en pendiente_de_analisis
    if (result.weighingJob && typeof navigator !== 'undefined' && navigator.onLine) {
      void BoviScaleAnalysisService.analyzeSingleJob(result.weighingJob.idTrabajo).then(() => {
        void reloadJobs();
      });
    }

    return result;
  };

  const retryAnalysis = async (idTrabajo: string) => {
    await BoviScaleAnalysisService.retryImmediately(idTrabajo);
    await reloadJobs();
  };

  const confirmWeight = async (params: {
    idTrabajo: string;
    pesoConfirmadoKg: number;
    observaciones?: string;
  }) => {
    const weighing = await WeighingRepository.confirmFromAnalysisJob(params);
    await reloadJobs();
    return weighing;
  };

  const cancelJob = async (idTrabajo: string) => {
    await MediaRepository.cancelAnalysisJob(idTrabajo);
    await reloadJobs();
  };

  return {
    jobs,
    loading,
    error,
    reloadJobs,
    captureEvidence,
    retryAnalysis,
    confirmWeight,
    cancelJob
  };
}
