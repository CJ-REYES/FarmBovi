import { memo, useMemo } from 'react';
import { Scale } from 'lucide-react';
import type { WeightEvolutionPoint } from '../../types/weighing';
import EmptyState from '../ui/EmptyState';

export interface WeightEvolutionChartProps {
  points: WeightEvolutionPoint[];
  subtitle?: string;
  emptyActionLabel?: string;
  onEmptyAction?: () => void;
  onSelectWeighingId?: (weighingId: string) => void;
}

const CHART_WIDTH = 680;
const CHART_HEIGHT = 240;
const PAD_LEFT = 56;
const PAD_RIGHT = 24;
const PAD_TOP = 22;
const PAD_BOTTOM = 38;
const CHART_W = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
const CHART_H = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

function WeightEvolutionChartComponent({
  points,
  subtitle,
  emptyActionLabel,
  onEmptyAction,
  onSelectWeighingId
}: WeightEvolutionChartProps) {
  const geometry = useMemo(() => {
    if (points.length < 2) return null;

    let rawMin = points[0].pesoKg;
    let rawMax = points[0].pesoKg;
    for (let i = 1; i < points.length; i++) {
      const w = points[i].pesoKg;
      if (w < rawMin) rawMin = w;
      if (w > rawMax) rawMax = w;
    }

    const spread = rawMax - rawMin;
    const margin = spread > 0 ? Math.max(spread * 0.15, 5) : Math.max(rawMax * 0.1, 10);
    const yMin = Math.max(0, Math.floor(rawMin - margin));
    const yMax = Math.ceil(rawMax + margin);
    const yRange = Math.max(1, yMax - yMin);

    const coords = points.map((pt, idx) => {
      const x =
        points.length === 1
          ? PAD_LEFT + CHART_W / 2
          : PAD_LEFT + (idx / (points.length - 1)) * CHART_W;
      const y = PAD_TOP + CHART_H - ((pt.pesoKg - yMin) / yRange) * CHART_H;
      return { ...pt, x, y };
    });

    const linePath = coords
      .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
      .join(' ');

    const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(PAD_TOP + CHART_H).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(PAD_TOP + CHART_H).toFixed(1)} Z`;

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
      const value = yMin + ratio * yRange;
      const y = PAD_TOP + CHART_H - ratio * CHART_H;
      return { value: Math.round(value), y };
    });

    // Limitar etiquetas del eje X para evitar solapamiento en series largas
    const maxXLabels = 6;
    const labelStep = Math.max(1, Math.ceil(coords.length / maxXLabels));

    const firstWeight = points[0].pesoKg;
    const lastWeight = points[points.length - 1].pesoKg;
    const netDelta = Math.round((lastWeight - firstWeight) * 100) / 100;

    return { coords, linePath, areaPath, yTicks, labelStep, firstWeight, lastWeight, netDelta };
  }, [points]);

  if (!geometry) {
    return (
      <div className="h-full min-h-[240px] flex items-center justify-center p-4">
        <EmptyState
          title="Datos insuficientes para graficar"
          message={
            points.length === 1
              ? `Existe 1 pesaje registrado (${points[0].pesoKg.toFixed(1)} kg). Registra al menos un segundo pesaje en otra fecha para graficar la evolución real.`
              : 'Registra al menos 2 pesajes reales para generar la gráfica de evolución de peso y calcular la GDP.'
          }
          icon={Scale}
          actionLabel={emptyActionLabel}
          onAction={onEmptyAction}
        />
      </div>
    );
  }

  const { coords, linePath, areaPath, yTicks, labelStep, firstWeight, lastWeight, netDelta } =
    geometry;
  const width = CHART_WIDTH;
  const height = CHART_HEIGHT;
  const padLeft = PAD_LEFT;
  const padRight = PAD_RIGHT;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-brand-slate/75">
        <span>{subtitle || `${points.length} puntos reales graficados`}</span>
        <div className="flex flex-wrap items-center gap-3">
          <span>
            Inicial: <strong className="text-brand-slate">{firstWeight.toFixed(1)} kg</strong>
          </span>
          <span>
            Último: <strong className="text-brand-forest">{lastWeight.toFixed(1)} kg</strong>
          </span>
          <span
            className={`font-bold ${
              netDelta > 0
                ? 'text-status-success'
                : netDelta < 0
                  ? 'text-status-error'
                  : 'text-brand-slate'
            }`}
          >
            {netDelta > 0 ? `+${netDelta.toFixed(1)}` : netDelta.toFixed(1)} kg
          </span>
        </div>
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          role="img"
          aria-label="Gráfica de evolución real de peso en kilogramos"
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-auto min-w-[320px] max-h-[260px]"
        >
          <defs>
            <linearGradient id="weightEvolutionFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.22" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {/* Cuadrícula horizontal y escala Y (kg) */}
          {yTicks.map((tick, i) => (
            <g key={i}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={tick.y}
                y2={tick.y}
                stroke="#E5E7EB"
                strokeDasharray={i === 0 ? undefined : '4 4'}
                strokeWidth="1"
              />
              <text
                x={padLeft - 8}
                y={tick.y + 4}
                textAnchor="end"
                fontSize="11"
                fill="#64748B"
              >
                {tick.value} kg
              </text>
            </g>
          ))}

          {/* Área bajo la curva */}
          <path d={areaPath} fill="url(#weightEvolutionFill)" className="text-brand-primary" />

          {/* Línea de evolución */}
          <path
            d={linePath}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="text-brand-primary"
          />

          {/* Puntos reales y etiquetas del eje X */}
          {coords.map((pt, idx) => {
            const showLabel = idx === 0 || idx === coords.length - 1 || idx % labelStep === 0;
            const clickable = Boolean(pt.weighingId && onSelectWeighingId);
            return (
              <g key={pt.id}>
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={clickable ? 5 : 4}
                  fill="#FFFFFF"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  className={`text-brand-forest ${clickable ? 'cursor-pointer' : ''}`}
                  onClick={() => {
                    if (pt.weighingId && onSelectWeighingId) {
                      onSelectWeighingId(pt.weighingId);
                    }
                  }}
                >
                  <title>
                    {pt.label}: {pt.pesoKg.toFixed(1)} kg
                    {pt.sampleCount > 1 ? ` (promedio de ${pt.sampleCount} pesajes)` : ''}
                  </title>
                </circle>

                <text
                  x={pt.x}
                  y={pt.y - 10}
                  textAnchor="middle"
                  fontSize="10"
                  fontWeight="600"
                  fill="#1F2937"
                >
                  {pt.pesoKg.toFixed(1)}
                </text>

                {showLabel && (
                  <text
                    x={pt.x}
                    y={height - 12}
                    textAnchor="middle"
                    fontSize="11"
                    fill="#64748B"
                  >
                    {pt.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

const WeightEvolutionChart = memo(WeightEvolutionChartComponent);
export default WeightEvolutionChart;
