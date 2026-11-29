import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { GanaBiviLogo } from '../brand/GanaBiviLogo';
import { useAuth } from '../../hooks/useAuth';
import { useSharedCattle } from '../../hooks/useCattle';
import { useSyncStatus } from '../../hooks/useSyncStatus';
import { formatLastConfirmedSync } from '../../services/sync/sync-status-presenter';
import RecordSyncBadge from '../shared/RecordSyncBadge';
import { FeedingRepository } from '../../lib/database/repositories/feeding.repository';
import { WeighingRepository } from '../../lib/database/repositories/weighing.repository';
import { AlertRepository } from '../../lib/database/repositories/alert.repository';
import { TreatmentRepository } from '../../lib/database/repositories/treatment.repository';
import { ReproductionRepository } from '../../lib/database/repositories/reproduction.repository';
import { SyncScheduler } from '../../services/sync/sync-scheduler';
import { AlertService } from '../../services/alert.service';
import {
  classifyAlertTiming,
  formatAlertRelativeTiming,
  isAlertPendingEstado
} from '../../services/alert.validation';
import { HealthService } from '../../services/health.service';
import { isTreatmentPending } from '../../services/health.validation';
import { WeighingService } from '../../services/weighing.service';
import { computeWeightAnalytics } from '../../services/weighing.validation';
import type { LocalFeedingRecord, LocalReproductionRecord } from '../../lib/database/schema';
import type { AlertRecord } from '../../types/alert';
import type { Treatment } from '../../types/health';
import type { Weighing } from '../../types/weighing';
import KpiCard from './KpiCard';
import EmptyState from '../ui/EmptyState';
import PwaInstallCard from '../pwa/PwaInstallCard';
import WeightEvolutionChart from '../management/WeightEvolutionChart';
import {
  Beef, Scale, Activity, AlertTriangle, TrendingUp, ChevronRight,
  Map as MapIcon, PieChart, Wheat, ClipboardList, Stethoscope, Plus,
  Wifi, WifiOff, RefreshCw, CloudCheck, AlertOctagon
} from 'lucide-react';

/**
 * Aísla la suscripción reactiva a `useSyncStatus()` dentro del banner de sincronización
 * para que las actualizaciones de estado de red/sincronización no re-rendericen
 * los KPIs, gráficas SVG ni listados del Dashboard.
 */
const DashboardSyncBanner = memo(function DashboardSyncBanner({
  onOpenSyncCenter
}: {
  onOpenSyncCenter: () => void;
}) {
  const sync = useSyncStatus();

  return (
    <section
      aria-label="Estado de sincronización del rancho"
      data-testid="dashboard-sync-summary"
      data-connectivity-state={sync.connectivityState}
      data-sync-state={sync.syncState}
      className="bg-surface-white border border-border-light rounded-xl px-4 py-3.5 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-3"
    >
      <div className="space-y-1 min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${
              sync.isOnline
                ? 'bg-status-success/10 text-status-success border-status-success/25'
                : 'bg-status-warning/20 text-amber-900 border-status-warning/40'
            }`}
          >
            {sync.isOnline ? (
              <Wifi size={12} aria-hidden="true" />
            ) : (
              <WifiOff size={12} aria-hidden="true" />
            )}
            Red: {sync.connectivityLabel}
          </span>
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${
              sync.syncState === 'synced'
                ? 'bg-status-success/10 text-status-success border-status-success/25'
                : sync.syncState === 'conflict'
                  ? 'bg-purple-500/10 text-purple-700 border-purple-500/30'
                  : sync.hasActionableIssue
                    ? 'bg-status-error/10 text-status-error border-status-error/30'
                    : sync.isSyncing
                      ? 'bg-brand-primary/10 text-brand-primary border-brand-primary/30'
                      : 'bg-status-warning/15 text-amber-800 border-amber-500/30'
            }`}
          >
            {sync.isSyncing ? (
              <RefreshCw size={12} className="animate-spin" aria-hidden="true" />
            ) : sync.syncState === 'synced' ? (
              <CloudCheck size={12} aria-hidden="true" />
            ) : sync.syncState === 'conflict' ? (
              <AlertOctagon size={12} aria-hidden="true" />
            ) : (
              <AlertTriangle size={12} aria-hidden="true" />
            )}
            {sync.isSyncing ? 'Sincronizando…' : sync.syncStateLabel}
          </span>
          <span className="text-[11px] font-semibold text-brand-slate/75" data-testid="dashboard-sync-pending">
            Pendientes: {sync.totalPendingWork}
          </span>
          {sync.totalAttentionCount > 0 && (
            <span className="text-[11px] font-bold text-status-error" data-testid="dashboard-sync-attention">
              · Requieren atención: {sync.totalAttentionCount}
            </span>
          )}
        </div>
        <p className="text-[12px] text-brand-slate/75">{sync.statusDetail}</p>
        <p className="text-[11px] text-brand-slate/55">
          Última sincronización confirmada: {formatLastConfirmedSync(sync.lastCompletedSyncAt)}
        </p>
      </div>

      <div className="flex items-center gap-2 shrink-0 flex-wrap">
        <button
          type="button"
          onClick={onOpenSyncCenter}
          className="px-3 min-h-[36px] rounded-lg border border-border-light bg-surface-white hover:bg-surface-secondary text-[12px] font-semibold text-brand-slate cursor-pointer"
        >
          {sync.hasActionableIssue ? 'Ver errores y detalle' : 'Centro de sincronización'}
        </button>
        <button
          type="button"
          disabled={sync.isSyncing || !sync.isOnline}
          onClick={() => void sync.triggerManualSync()}
          className="inline-flex items-center gap-1.5 px-3 min-h-[36px] rounded-lg bg-brand-primary hover:bg-brand-dark text-white text-[12px] font-semibold disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw size={13} className={sync.isSyncing ? 'animate-spin' : ''} />
          {sync.isSyncing ? 'Sincronizando…' : 'Sincronizar'}
        </button>
      </div>
    </section>
  );
});

export function DashboardPage() {
  const navigate = useNavigate();
  const { activeRanch, activeRanchId, session } = useAuth();
  const { cattle, ranches, lots, loading, error: cattleError } = useSharedCattle();
  const activeRanchLabel =
    activeRanch?.nombre ||
    ranches.find((r) => r.id === activeRanchId)?.nombre ||
    ranches[0]?.nombre ||
    session?.ranchos[0]?.nombre ||
    'Sin rancho asignado';
  const alertWindowDays = session?.configuracion?.diasAvisoAlertas ?? 7;

  const [recentFeeding, setRecentFeeding] = useState<LocalFeedingRecord[]>([]);
  const [weighings, setWeighings] = useState<Weighing[]>([]);
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);
  const [pendingTreatments, setPendingTreatments] = useState<Treatment[]>([]);
  const [reproductionEvents, setReproductionEvents] = useState<LocalReproductionRecord[]>([]);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    return SyncScheduler.subscribeToDataUpdates(
      [
        'cattle',
        'lots',
        'weighings',
        'alerts',
        'treatments',
        'feedingRecords',
        'reproductionRecords',
        'ranches'
      ],
      () => {
        setReloadTick((prev) => prev + 1);
      }
    );
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [feedingItems, weighingItems, alertItems, treatmentItems, reproItems] =
          await Promise.all([
            FeedingRepository.getAllWithOptions({ includeDeleted: false }),
            WeighingRepository.getAllWithOptions({ includeDeleted: false, order: 'asc' }),
            AlertRepository.getAllWithOptions({ includeDeleted: false, order: 'asc' }),
            TreatmentRepository.getAllWithOptions({ includeDeleted: false }),
            ReproductionRepository.getAllWithOptions({
              includeDeleted: false,
              ranchId: activeRanchId ?? undefined,
              order: 'desc'
            })
          ]);
        if (active) {
          setDashboardError(null);
          const scopedFeeding = activeRanchId
            ? feedingItems.filter((f) => !f.ranchId || f.ranchId === activeRanchId)
            : feedingItems;
          setRecentFeeding(
            [...scopedFeeding]
              .sort((a, b) => b.fecha.localeCompare(a.fecha))
              .slice(0, 4)
          );
          setWeighings(weighingItems.map((w) => WeighingService.toWeighing(w)));
          const mappedAlerts = alertItems.map((a) => AlertService.toAlertRecord(a));
          setAlerts(
            activeRanchId
              ? mappedAlerts.filter((a) => !a.idRancho || a.idRancho === activeRanchId)
              : mappedAlerts
          );
          setPendingTreatments(
            treatmentItems
              .map((t) => HealthService.toTreatment(t))
              .filter((t) => isTreatmentPending(t.estado))
          );
          setReproductionEvents(reproItems);
        }
      } catch (err) {
        if (active) {
          setDashboardError(
            err instanceof Error
              ? `No se pudieron cargar algunos indicadores locales: ${err.message}`
              : 'No se pudieron cargar algunos indicadores locales del tablero.'
          );
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [activeRanchId, reloadTick]);

  const scopedCattle = useMemo(() => {
    const list = (cattle || []).filter((c) => !c.deletedAt);
    if (!activeRanchId) return list;
    return list.filter((c) => c.idRancho === activeRanchId);
  }, [cattle, activeRanchId]);

  const activeCattle = useMemo(
    () =>
      scopedCattle.filter((c) => {
        const st = (c.estado || 'Activo').trim().toLowerCase();
        return st !== 'vendido' && st !== 'venta' && st !== 'baja';
      }),
    [scopedCattle]
  );

  const scopedCattleIds = useMemo(() => new Set(scopedCattle.map((c) => c.id)), [scopedCattle]);

  const scopedLots = useMemo(() => {
    const list = lots || [];
    if (!activeRanchId) return list;
    return list.filter((l) => l.idRancho === activeRanchId);
  }, [lots, activeRanchId]);

  const scopedWeighings = useMemo(() => {
    if (!activeRanchId) return weighings;
    return weighings.filter(
      (w) =>
        (w.idRancho && w.idRancho === activeRanchId) || scopedCattleIds.has(w.idAnimal)
    );
  }, [weighings, activeRanchId, scopedCattleIds]);

  const scopedPendingTreatments = useMemo(() => {
    if (!activeRanchId) return pendingTreatments;
    return pendingTreatments.filter(
      (t) =>
        (t.idRancho && t.idRancho === activeRanchId) || scopedCattleIds.has(t.idAnimal)
    );
  }, [pendingTreatments, activeRanchId, scopedCattleIds]);

  const weightAnalytics = useMemo(
    () => computeWeightAnalytics(scopedWeighings, scopedCattle),
    [scopedWeighings, scopedCattle]
  );

  const pregnancyStats = useMemo(() => {
    const eventsByFemale = new Map<string, LocalReproductionRecord[]>();
    for (const ev of reproductionEvents) {
      if (ev.deletedAt) continue;
      if (activeRanchId && ev.ranchId && ev.ranchId !== activeRanchId) continue;
      const list = eventsByFemale.get(ev.cattleId) ?? [];
      list.push(ev);
      eventsByFemale.set(ev.cattleId, list);
    }

    let diagnosedCount = 0;
    let pregnantCount = 0;

    for (const [, events] of eventsByFemale) {
      const sortedDesc = [...events].sort((a, b) => {
        const diff = Date.parse(b.fecha) - Date.parse(a.fecha);
        return !Number.isNaN(diff) && diff !== 0 ? diff : b.fecha.localeCompare(a.fecha);
      });

      const latestRelevant = sortedDesc.find((ev) => {
        const tipo = (ev.evento || '').toLowerCase();
        const res = (ev.resultado || '').toLowerCase();
        return (
          tipo.includes('gestaci') ||
          tipo.includes('diagn') ||
          tipo.includes('palpaci') ||
          tipo.includes('ecograf') ||
          tipo.includes('preñ') ||
          tipo.includes('parto') ||
          tipo.includes('pérdida') ||
          tipo.includes('perdida') ||
          res.includes('positiv') ||
          res.includes('gestant') ||
          res.includes('preñ') ||
          res.includes('negativ') ||
          res.includes('vacía') ||
          res.includes('vacia')
        );
      });

      if (!latestRelevant) continue;
      const tipo = (latestRelevant.evento || '').toLowerCase();
      const res = (latestRelevant.resultado || '').toLowerCase();

      if (tipo.includes('parto') || tipo.includes('pérdida') || tipo.includes('perdida')) {
        continue;
      }

      if (res.includes('positiv') || res.includes('gestant') || res.includes('preñ') || tipo.includes('confirmación de gestación')) {
        diagnosedCount++;
        pregnantCount++;
      } else if (res.includes('negativ') || res.includes('vacía') || res.includes('vacia')) {
        diagnosedCount++;
      }
    }

    return {
      totalEvents: reproductionEvents.length,
      diagnosedCount,
      pregnantCount,
      rate: diagnosedCount > 0 ? Math.round((pregnantCount / diagnosedCount) * 100) : null
    };
  }, [reproductionEvents, activeRanchId]);

  const lotDistribution = useMemo(() => {
    const countsByLotId = new Map<string, number>();
    let unassignedCount = 0;

    for (const animal of activeCattle) {
      if (animal.idLote) {
        countsByLotId.set(animal.idLote, (countsByLotId.get(animal.idLote) ?? 0) + 1);
      } else {
        unassignedCount++;
      }
    }

    const total = activeCattle.length;
    const rows = scopedLots
      .map((lot) => {
        const count = countsByLotId.get(lot.id) ?? 0;
        return {
          id: lot.id,
          nombre: lot.nombre,
          count,
          pct: total > 0 ? Math.round((count / total) * 100) : 0
        };
      })
      .sort((a, b) => b.count - a.count || a.nombre.localeCompare(b.nombre));

    if (unassignedCount > 0) {
      rows.push({
        id: '__unassigned__',
        nombre: 'Sin lote asignado',
        count: unassignedCount,
        pct: total > 0 ? Math.round((unassignedCount / total) * 100) : 0
      });
    }

    return rows;
  }, [scopedLots, activeCattle]);

  const alertSummary = useMemo(() => {
    const activePending = alerts.filter((a) => !a.deletedAt && isAlertPendingEstado(a.estado));
    const now = new Date();
    const overdue = activePending.filter(
      (a) => classifyAlertTiming(a, now, alertWindowDays) === 'vencida'
    );
    const upcoming = activePending.filter(
      (a) => classifyAlertTiming(a, now, alertWindowDays) === 'proxima'
    );
    return {
      activePending,
      overdue,
      upcoming,
      totalActiveCount: activePending.length + scopedPendingTreatments.length
    };
  }, [alerts, scopedPendingTreatments, alertWindowDays]);

  const { totalBovinos, machos, hembras, pctMachos, pctHembras } = useMemo(() => {
    let males = 0;
    let females = 0;
    for (const c of activeCattle) {
      if (c.sexo === 'Macho') males++;
      else if (c.sexo === 'Hembra') females++;
    }
    const total = activeCattle.length;
    return {
      totalBovinos: total,
      machos: males,
      hembras: females,
      pctMachos: total > 0 ? Math.round((males / total) * 100) : 0,
      pctHembras: total > 0 ? Math.round((females / total) * 100) : 0
    };
  }, [activeCattle]);

  const recentCattle = useMemo(() => {
    return [...scopedCattle]
      .sort((a, b) => {
        const dateA = a.fechaIngreso || a.createdAt || '';
        const dateB = b.fechaIngreso || b.createdAt || '';
        const diff = dateB.localeCompare(dateA);
        if (diff !== 0) return diff;
        return (b.createdAt || '').localeCompare(a.createdAt || '');
      })
      .slice(0, 4);
  }, [scopedCattle]);

  const handleOpenSyncCenter = useCallback(
    () => navigate('/settings?tab=sincronizacion'),
    [navigate]
  );
  const handleGoToWeighing = useCallback(() => navigate('/weighing'), [navigate]);

  return (
    <div className="space-y-6 pb-8 animate-in fade-in duration-300">

      <header className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-border-light pb-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <GanaBiviLogo variant="compact" tone="color" size={22} />
            <span className="px-2 py-0.5 bg-brand-primary/10 text-brand-primary rounded text-[11px] font-bold uppercase tracking-wider">
              Contexto Operativo
            </span>
            <span className="text-[12px] font-medium text-brand-slate/60">
              {activeRanchLabel}
            </span>
          </div>
          <h1 className="text-3xl md:text-4xl text-brand-forest font-bold font-condensed tracking-tight">
            Resumen del Rancho
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
          <button
            onClick={() => navigate('/cattle/new')}
            className="flex items-center gap-2 bg-surface-white border border-border-light hover:border-brand-primary/50 text-brand-slate px-3.5 sm:px-4 min-h-[40px] rounded-md font-semibold text-[13px] transition-colors shadow-sm cursor-pointer"
          >
            <Plus size={16} className="text-brand-primary" /> Nuevo Registro
          </button>
          <button
            onClick={() => navigate('/weighing')}
            className="flex items-center gap-2 bg-brand-primary hover:bg-brand-dark text-white px-3.5 sm:px-4 min-h-[40px] rounded-md font-semibold text-[13px] transition-colors shadow-sm cursor-pointer"
          >
            <Scale size={16} /> Capturar Pesaje
          </button>
        </div>
      </header>

      <PwaInstallCard variant="banner" hideWhenInstalled />

      {/* Resumen unificado de sincronización (fuente única: useSyncStatus, aislado para evitar re-renders) */}
      <DashboardSyncBanner onOpenSyncCenter={handleOpenSyncCenter} />

      {(dashboardError || cattleError) && (
        <div
          role="alert"
          className="bg-status-error/10 border border-status-error/30 text-status-error rounded-xl px-4 py-3 text-[13px] font-medium flex items-center gap-2"
        >
          <AlertTriangle size={16} className="shrink-0" />
          <span>{dashboardError || cattleError}</span>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiCard
          title="Población Activa"
          icon={Beef}
          value={loading ? '...' : totalBovinos.toString()}
          unit="Cabezas"
          sub={`Hembras: ${hembras} | Machos: ${machos}`}
          color="bg-brand-primary"
        />
        <KpiCard
          title="GDP Promedio"
          icon={Scale}
          value={
            weightAnalytics.averageGdpKgDay !== null
              ? `${weightAnalytics.averageGdpKgDay > 0 ? '+' : ''}${weightAnalytics.averageGdpKgDay.toFixed(2)}`
              : '--.-'
          }
          unit="kg/día"
          sub={
            weightAnalytics.latestWeighing
              ? `Último pesaje: ${weightAnalytics.latestWeighing.pesoRealKg.toFixed(1)} kg`
              : 'Sin registros históricos recientes'
          }
          color={weightAnalytics.averageGdpKgDay !== null ? 'bg-brand-primary' : 'bg-brand-slate/30'}
        />
        <KpiCard
          title="Tasa de Preñez"
          icon={Activity}
          value={pregnancyStats.rate !== null ? `${pregnancyStats.rate}%` : '--%'}
          sub={
            pregnancyStats.diagnosedCount > 0
              ? `${pregnancyStats.pregnantCount} de ${pregnancyStats.diagnosedCount} hembra(s) diagnosticada(s)`
              : pregnancyStats.totalEvents > 0
                ? `${pregnancyStats.totalEvents} evento(s) registrados · Sin diagnósticos`
                : 'Sin diagnósticos de gestación registrados'
          }
          color={pregnancyStats.rate !== null ? 'bg-brand-primary' : 'bg-brand-slate/30'}
        />
        <KpiCard
          title="Alertas Activas"
          icon={AlertTriangle}
          value={alertSummary.totalActiveCount.toString()}
          unit="Pendientes"
          sub={
            alertSummary.overdue.length > 0
              ? `${alertSummary.overdue.length} vencida(s) · ${scopedPendingTreatments.length} trat. activos`
              : alertSummary.totalActiveCount > 0
                ? `${alertSummary.upcoming.length} próxima(s) · ${scopedPendingTreatments.length} trat. activos`
                : 'Sanidad y recordatorios al día'
          }
          color={alertSummary.overdue.length > 0 ? 'bg-status-danger' : 'bg-status-warning'}
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-8 bg-surface-white border border-border-light rounded-xl shadow-sm flex flex-col min-h-[380px] overflow-hidden">
          <div className="px-5 py-4 border-b border-border-light flex justify-between items-center bg-surface-app/30">
            <div>
              <h2 className="font-bold text-[16px] text-brand-slate flex items-center gap-2">
                <TrendingUp size={18} className="text-brand-primary" /> Evolución de Pesos y Ganancia
              </h2>
            </div>
            <button
              type="button"
              onClick={() => navigate('/weighing')}
              className="text-[12px] font-semibold text-brand-primary hover:underline cursor-pointer"
            >
              Ir a Pesajes
            </button>
          </div>
          <div className="flex-1 p-5 flex flex-col justify-center">
            <WeightEvolutionChart
              points={weightAnalytics.evolutionPoints}
              subtitle={`Promedio real del hato (${weightAnalytics.evolutionPoints.length} jornada(s))`}
              emptyActionLabel="Ir a Pesajes"
              onEmptyAction={handleGoToWeighing}
            />
          </div>
        </div>

        <div className="lg:col-span-4 bg-surface-white border border-border-light rounded-xl shadow-sm flex flex-col h-[380px] overflow-hidden">
          <div className="px-5 py-4 border-b border-border-light bg-surface-app/30 flex items-center justify-between">
            <h2 className="font-bold text-[16px] text-brand-slate flex items-center gap-2">
              <AlertTriangle size={18} className="text-status-warning" /> Panel de Alertas
            </h2>
            <button
              type="button"
              onClick={() => navigate('/alerts')}
              className="text-[12px] font-semibold text-brand-primary hover:underline cursor-pointer"
            >
              Ver todas
            </button>
          </div>
          <div className="flex-1 p-4 overflow-y-auto">
            {alertSummary.overdue.length === 0 && scopedPendingTreatments.length === 0 ? (
              <EmptyState
                title="Hato Saludable"
                message="No hay alertas vencidas ni tratamientos pendientes registrados actualmente."
                icon={Stethoscope}
              />
            ) : (
              <ul className="divide-y divide-border-light text-[13px]">
                {alertSummary.overdue.slice(0, 3).map((a) => (
                  <li key={a.id} className="py-2.5 space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-status-danger">{a.tipo}</span>
                      <span className="text-[11px] font-semibold text-status-danger">
                        {formatAlertRelativeTiming(a)}
                      </span>
                    </div>
                    <p className="text-[12px] text-brand-slate/80 line-clamp-2">{a.descripcion}</p>
                  </li>
                ))}
                {scopedPendingTreatments.slice(0, 3).map((t) => (
                  <li key={t.id} className="py-2.5 space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-brand-forest">{t.producto}</span>
                      <span className="text-[11px] font-semibold text-status-info">{t.estado}</span>
                    </div>
                    <p className="text-[12px] text-brand-slate/75">
                      {t.dosis} {t.unidadDosis} · {t.frecuencia}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="bg-surface-white border border-border-light rounded-xl shadow-sm flex flex-col h-[300px]">
          <div className="px-5 py-4 border-b border-border-light flex items-center justify-between gap-2">
            <h2 className="font-bold text-[15px] text-brand-slate flex items-center gap-2">
              <MapIcon size={18} className="text-brand-primary" /> Distribución por Lotes
            </h2>
            <button
              type="button"
              onClick={() => navigate('/lots')}
              className="text-[12px] font-semibold text-brand-primary hover:underline cursor-pointer"
            >
              Ver lotes
            </button>
          </div>
          <div className="flex-1 p-5 overflow-y-auto">
            {lotDistribution.length === 0 ? (
              <EmptyState
                title="Sin asignaciones"
                message="No se han configurado potreros o lotes en este rancho."
                icon={MapIcon}
                actionLabel="Ir a Lotes"
                onAction={() => navigate('/lots')}
              />
            ) : (
              <ul className="space-y-3.5">
                {lotDistribution.slice(0, 5).map((lotRow) => (
                  <li key={lotRow.id}>
                    <div className="flex justify-between text-[13px] font-semibold text-brand-slate mb-1 gap-2">
                      <span className="truncate">{lotRow.nombre}</span>
                      <span className="shrink-0 text-[12px]">
                        {lotRow.count} ({lotRow.pct}%)
                      </span>
                    </div>
                    <div className="w-full bg-surface-secondary rounded-full h-2">
                      <div
                        className={`h-2 rounded-full ${
                          lotRow.id === '__unassigned__' ? 'bg-brand-slate/40' : 'bg-brand-primary'
                        }`}
                        style={{ width: `${lotRow.pct}%` }}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="bg-surface-white border border-border-light rounded-xl shadow-sm flex flex-col h-[300px]">
          <div className="px-5 py-4 border-b border-border-light">
            <h2 className="font-bold text-[15px] text-brand-slate flex items-center gap-2">
              <PieChart size={18} className="text-brand-primary" /> Categorías del Hato
            </h2>
          </div>
          <div className="flex-1 p-5 flex flex-col justify-center">
            {totalBovinos === 0 ? (
              <EmptyState title="Sin registros" message="Agrega bovinos para ver la distribución." icon={PieChart} />
            ) : (
              <div className="space-y-5">
                <div>
                  <div className="flex justify-between text-[13px] font-semibold text-brand-slate mb-1">
                    <span>Hembras</span>
                    <span>{hembras} ({pctHembras}%)</span>
                  </div>
                  <div className="w-full bg-surface-secondary rounded-full h-2.5">
                    <div className="bg-brand-primary h-2.5 rounded-full" style={{ width: `${pctHembras}%` }}></div>
                  </div>
                </div>
                <div>
                  <div className="flex justify-between text-[13px] font-semibold text-brand-slate mb-1">
                    <span>Machos</span>
                    <span>{machos} ({pctMachos}%)</span>
                  </div>
                  <div className="w-full bg-surface-secondary rounded-full h-2.5">
                    <div className="bg-brand-yellow h-2.5 rounded-full" style={{ width: `${pctMachos}%` }}></div>
                  </div>
                </div>
                <div className="pt-4 border-t border-border-light text-center">
                  <span className="text-[12px] font-medium text-brand-slate/60">Total: {totalBovinos} cabezas registradas</span>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="bg-surface-white border border-border-light rounded-xl shadow-sm flex flex-col h-[300px]">
          <div className="px-5 py-4 border-b border-border-light flex items-center justify-between gap-2">
            <h2 className="font-bold text-[15px] text-brand-slate flex items-center gap-2">
              <Wheat size={18} className="text-brand-yellow" /> Alimentación Diaria
            </h2>
            <button
              type="button"
              onClick={() => navigate('/feeding')}
              className="text-[12px] font-semibold text-brand-primary hover:underline cursor-pointer"
            >
              Ver módulo
            </button>
          </div>
          <div className="flex-1 p-4 overflow-y-auto">
            {recentFeeding.length === 0 ? (
              <EmptyState
                title="Sin registros de alimentación"
                message="Registra suministros por potrero o animal individual desde el módulo de alimentación."
                icon={Wheat}
                actionLabel="Ir a Alimentación"
                onAction={() => navigate('/feeding')}
              />
            ) : (
              <ul className="divide-y divide-border-light/60 text-[13px]">
                {recentFeeding.map((item) => (
                  <li
                    key={item.id}
                    onClick={() => navigate('/feeding')}
                    className="py-2.5 flex items-center justify-between gap-2 cursor-pointer hover:bg-surface-app/60 px-2 rounded-md transition-colors"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold text-brand-forest truncate">
                        {item.tipoAlimento}
                      </p>
                      <p className="text-[11px] text-brand-slate/65 truncate">
                        {item.racion || item.tipoAlimento} • {item.frecuencia || 'Diaria'}
                      </p>
                    </div>
                    <span className="text-[12px] font-bold text-brand-slate shrink-0">
                      {item.cantidadKg} {item.unidad || 'kg'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-8 bg-surface-white border border-border-light rounded-xl shadow-sm flex flex-col min-h-[300px]">
          <div className="px-5 py-4 border-b border-border-light flex justify-between items-center">
            <h2 className="font-bold text-[16px] text-brand-slate flex items-center gap-2">
              <ClipboardList size={18} className="text-brand-primary" /> Actividad Reciente (Altas)
            </h2>
            <button onClick={() => navigate('/cattle')} className="text-[12px] font-semibold text-brand-primary hover:underline">
              Ver Padrón Completo
            </button>
          </div>
          <div className="flex-1 p-2">
            {loading ? (
               <div className="p-8 text-center text-[13px] text-brand-slate/50">Cargando registros...</div>
            ) : recentCattle.length === 0 ? (
               <div className="p-8"><EmptyState title="Bitácora Vacía" message="No hay actividad reciente en el rancho." icon={ClipboardList} /></div>
            ) : (
               <ul className="divide-y divide-border-light/50">
                 {recentCattle.map((bovino) => (
                   <li
                     key={bovino.id}
                     onClick={() => navigate(`/cattle/${bovino.id}`)}
                     className="flex items-center gap-4 p-3 hover:bg-surface-secondary/50 transition-colors cursor-pointer group"
                   >
                     <div className="w-10 h-10 rounded-full bg-surface-secondary border border-border-light flex items-center justify-center text-brand-slate shrink-0">
                       <Beef size={18} />
                     </div>
                     <div className="flex-1 min-w-0">
                       <p className="text-[14px] font-semibold text-brand-slate truncate">
                         Registro en Padrón: {bovino.arete || bovino.id}
                       </p>
                       <p className="text-[12px] text-brand-slate/60 truncate">
                         {bovino.raza || 'Bovino'} • {bovino.sexo} • {bovino.estado}
                       </p>
                     </div>
                     <div className="shrink-0">
                       <RecordSyncBadge syncStatus={bovino.syncStatus} />
                     </div>
                     <ChevronRight size={18} className="text-brand-slate/30 group-hover:text-brand-primary transition-colors" />
                   </li>
                 ))}
               </ul>
            )}
          </div>
        </div>

        <div className="lg:col-span-4 bg-surface-white border border-border-light rounded-xl shadow-sm flex flex-col min-h-[300px]">
          <div className="px-5 py-4 border-b border-border-light flex items-center justify-between">
            <h2 className="font-bold text-[16px] text-brand-slate flex items-center gap-2">
              <Activity size={18} className="text-brand-primary" /> Tareas de Seguimiento
            </h2>
            <button
              type="button"
              onClick={() => navigate('/alerts')}
              className="text-[12px] font-semibold text-brand-primary hover:underline cursor-pointer"
            >
              Gestionar
            </button>
          </div>
          <div className="flex-1 p-4">
            {alertSummary.activePending.length === 0 ? (
              <EmptyState
                title="Sin tareas pendientes"
                message="Las actividades programadas de vacunación o manejo aparecerán aquí."
                icon={Activity}
              />
            ) : (
              <ul className="divide-y divide-border-light text-[13px]">
                {alertSummary.activePending.slice(0, 4).map((a) => (
                  <li key={a.id} className="py-2.5 space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-brand-forest">{a.tipo}</span>
                      <span className="text-[11px] font-semibold text-brand-slate/70">
                        {formatAlertRelativeTiming(a)}
                      </span>
                    </div>
                    <p className="text-[12px] text-brand-slate/75 line-clamp-2">{a.descripcion}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default DashboardPage;
