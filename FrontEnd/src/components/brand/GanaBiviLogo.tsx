import { memo } from 'react';

export type GanaBiviLogoVariant = 'horizontal' | 'vertical' | 'symbol' | 'compact';
export type GanaBiviLogoTone = 'color' | 'white' | 'dark' | 'mono';

export interface GanaBiviLogoProps {
  variant?: GanaBiviLogoVariant;
  tone?: GanaBiviLogoTone;
  size?: number;
  subtitle?: string;
  className?: string;
}

/**
 * Componente oficial de identidad visual de GanaBivi.
 * Utiliza el emblema oficial (esquinas de enfoque azul petróleo, escudo con hoja botánica,
 * cabeza bovina estilizada y arete dorado en oreja derecha) y el logotipo tipográfico GanaBivi.
 */
function GanaBiviLogoComponent({
  variant = 'horizontal',
  tone = 'color',
  size = 40,
  subtitle,
  className = ''
}: GanaBiviLogoProps) {
  const symbolSrc =
    tone === 'white'
      ? '/brand/ganabivi-symbol-white.png'
      : tone === 'mono'
        ? '/brand/ganabivi-symbol-mono.png'
        : '/brand/ganabivi-symbol.png';

  const colors = (() => {
    switch (tone) {
      case 'white':
        return {
          wordFirst: 'text-white',
          wordSecond: 'text-[#E8B24D]',
          sub: 'text-white/75'
        };
      case 'mono':
        return {
          wordFirst: 'text-[#1B3946]',
          wordSecond: 'text-[#1B3946]',
          sub: 'text-[#4A6572]'
        };
      case 'dark':
      case 'color':
      default:
        return {
          wordFirst: 'text-[#1B3946]',
          wordSecond: 'text-[#3C784E]',
          sub: 'text-[#4A6572]'
        };
    }
  })();

  const isSymbolOnly = variant === 'symbol' || variant === 'compact';

  const symbolElement = (
    <img
      src={symbolSrc}
      alt={isSymbolOnly ? 'GanaBivi' : ''}
      aria-hidden={isSymbolOnly ? undefined : true}
      width={size}
      height={size}
      decoding="async"
      draggable={false}
      style={{ width: size, height: size }}
      className="shrink-0 object-contain select-none"
    />
  );

  if (isSymbolOnly) {
    return (
      <span className={`inline-flex items-center justify-center ${className}`}>
        {symbolElement}
      </span>
    );
  }

  if (variant === 'vertical') {
    return (
      <div className={`inline-flex flex-col items-center text-center gap-1.5 ${className}`}>
        {symbolElement}
        <div>
          <span className={`font-sans text-2xl font-bold tracking-tight leading-none block ${colors.wordFirst}`}>
            Gana<span className={colors.wordSecond}>Bivi</span>
          </span>
          {subtitle && (
            <span className={`text-[10px] font-bold uppercase tracking-[0.16em] block mt-1 ${colors.sub}`}>
              {subtitle}
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`inline-flex items-center gap-2.5 ${className}`}>
      {symbolElement}
      <div className="min-w-0">
        <span className={`font-sans text-[22px] font-bold tracking-tight leading-none block ${colors.wordFirst}`}>
          Gana<span className={colors.wordSecond}>Bivi</span>
        </span>
        {subtitle && (
          <span className={`text-[10px] font-bold uppercase tracking-[0.14em] block mt-0.5 truncate ${colors.sub}`}>
            {subtitle}
          </span>
        )}
      </div>
    </div>
  );
}

export const GanaBiviLogo = memo(GanaBiviLogoComponent);
export default GanaBiviLogo;
