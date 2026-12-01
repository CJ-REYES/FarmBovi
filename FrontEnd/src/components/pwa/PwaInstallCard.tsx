import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  Info,
  Monitor,
  PlusSquare,
  Share,
  Smartphone
} from 'lucide-react';
import { useInstallPrompt } from '../../hooks/useInstallPrompt';
import { GanaBiviLogo } from '../brand/GanaBiviLogo';

export interface PwaInstallCardProps {
  variant?: 'banner' | 'card' | 'compact';
  hideWhenInstalled?: boolean;
  showHelpLink?: boolean;
  className?: string;
}

function getManualBrowserInstructions(browserFamily: string): {
  title: string;
  steps: string[];
} {
  switch (browserFamily) {
    case 'safari-macos':
      return {
        title: 'Instalación en Safari (macOS Sonoma o superior)',
        steps: [
          'Abre el menú Archivo en la barra superior de Safari.',
          'Selecciona "Añadir al Dock…".',
          'Confirma el nombre GanaBivi y pulsa "Añadir".'
        ]
      };
    case 'firefox':
      return {
        title: 'Uso en Firefox',
        steps: [
          'Firefox en escritorio no soporta instalación automática (beforeinstallprompt); puedes usar GanaBivi completa como aplicación web offline.',
          'En Firefox para Android, abre el menú (⋮) y selecciona "Instalar" o "Añadir a la pantalla de inicio".',
          'Para instalación directa en escritorio, también puedes abrir GanaBivi en Chrome o Microsoft Edge.'
        ]
      };
    case 'samsung':
      return {
        title: 'Instalación en Samsung Internet',
        steps: [
          'Pulsa el ícono de flecha de descarga en la barra de direcciones o abre el menú (≡).',
          'Selecciona "Añadir página a" → "Pantalla de inicio".',
          'Confirma para crear el acceso independiente de GanaBivi.'
        ]
      };
    case 'chromium':
      return {
        title: 'Instalación desde el menú del navegador (Chrome / Edge / Brave)',
        steps: [
          'Verifica que estás navegando mediante HTTPS (o localhost).',
          'En escritorio: haz clic en el ícono de instalación en la barra de direcciones o abre el menú (⋮) → "Instalar GanaBivi".',
          'En Android: abre el menú (⋮) y selecciona "Instalar aplicación" o "Añadir a pantalla de inicio".'
        ]
      };
    default:
      return {
        title: 'Instalación manual desde tu navegador',
        steps: [
          'Abre el menú principal de tu navegador.',
          'Busca la opción "Instalar aplicación", "Instalar GanaBivi" o "Añadir a pantalla de inicio".',
          'Si tu navegador no soporta instalación directa, puedes seguir usando GanaBivi normalmente en la web con soporte offline.'
        ]
      };
  }
}

export function IosInstallVisualGuide() {
  return (
    <div
      data-testid="ios-install-guide"
      className="rounded-xl bg-[#F4F8FA] border border-[#1F6B4E]/25 p-4 space-y-3"
    >
      <div className="flex items-center gap-2 text-[#143A2E]">
        <Smartphone size={18} className="text-[#1F6B4E] shrink-0" aria-hidden="true" />
        <h4 className="font-condensed text-lg font-bold">
          Guía visual para instalar GanaBivi en iPhone / iPad (Safari)
        </h4>
      </div>
      <p className="text-xs text-[#163B4D]/80 leading-relaxed">
        Safari en iOS/iPadOS no habilita el cuadro automático <code>beforeinstallprompt</code>, pero
        soporta instalación nativa en pantalla de inicio siguiendo estos 4 pasos:
      </p>
      <ol className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        <li className="rounded-lg bg-white border border-border-light p-3 flex items-start gap-2.5">
          <span className="w-6 h-6 rounded-full bg-[#143A2E] text-[#E8B24D] font-bold flex items-center justify-center shrink-0">
            1
          </span>
          <div>
            <p className="font-bold text-[#143A2E]">Abre GanaBivi en Safari</p>
            <p className="text-[#163B4D]/75 mt-0.5">
              Asegúrate de usar el navegador Safari (en iOS, solo Safari permite añadir PWAs a la
              pantalla de inicio).
            </p>
          </div>
        </li>
        <li className="rounded-lg bg-white border border-border-light p-3 flex items-start gap-2.5">
          <span className="w-6 h-6 rounded-full bg-[#143A2E] text-[#E8B24D] font-bold flex items-center justify-center shrink-0">
            2
          </span>
          <div>
            <p className="font-bold text-[#143A2E] flex items-center gap-1">
              Pulsa Compartir <Share size={13} className="text-[#1F6B4E]" aria-hidden="true" />
            </p>
            <p className="text-[#163B4D]/75 mt-0.5">
              Toca el botón de cuadrado con flecha hacia arriba en la barra inferior de Safari (o
              superior en iPad).
            </p>
          </div>
        </li>
        <li className="rounded-lg bg-white border border-border-light p-3 flex items-start gap-2.5">
          <span className="w-6 h-6 rounded-full bg-[#143A2E] text-[#E8B24D] font-bold flex items-center justify-center shrink-0">
            3
          </span>
          <div>
            <p className="font-bold text-[#143A2E] flex items-center gap-1">
              Añadir a pantalla de inicio{' '}
              <PlusSquare size={13} className="text-[#1F6B4E]" aria-hidden="true" />
            </p>
            <p className="text-[#163B4D]/75 mt-0.5">
              Desliza hacia abajo en el menú y selecciona «Añadir a pantalla de inicio».
            </p>
          </div>
        </li>
        <li className="rounded-lg bg-white border border-border-light p-3 flex items-start gap-2.5">
          <span className="w-6 h-6 rounded-full bg-[#143A2E] text-[#E8B24D] font-bold flex items-center justify-center shrink-0">
            4
          </span>
          <div>
            <p className="font-bold text-[#143A2E]">Confirma en «Añadir»</p>
            <p className="text-[#163B4D]/75 mt-0.5">
              Verás el ícono oficial de GanaBivi listo para abrirse en pantalla completa sin barra
              del navegador.
            </p>
          </div>
        </li>
      </ol>
    </div>
  );
}

export default function PwaInstallCard({
  variant = 'card',
  hideWhenInstalled = false,
  showHelpLink = true,
  className = ''
}: PwaInstallCardProps) {
  const {
    status,
    isInstalled,
    canInstall,
    isIOS,
    isSecureContext,
    browserFamily,
    lastOutcome,
    promptInstall
  } = useInstallPrompt();

  const [installing, setInstalling] = useState(false);
  const [showIosGuide, setShowIosGuide] = useState(variant === 'card');
  const [showManualGuide, setShowManualGuide] = useState(variant === 'card');
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(null);

  if (isInstalled && hideWhenInstalled) {
    return null;
  }

  const handleInstall = async () => {
    if (!canInstall || installing) return;
    setInstalling(true);
    setFeedbackMsg(null);
    try {
      const outcome = await promptInstall();
      if (outcome === 'accepted') {
        setFeedbackMsg('Instalación aceptada. GanaBivi se añadirá a tu dispositivo.');
      } else if (outcome === 'dismissed') {
        setFeedbackMsg('Instalación pospuesta. Puedes instalar GanaBivi cuando lo desees.');
      }
    } finally {
      setInstalling(false);
    }
  };

  const manualInfo = getManualBrowserInstructions(browserFamily);

  if (variant === 'compact') {
    if (isInstalled) {
      return (
        <div
          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1F6B4E]/10 text-[#143A2E] text-xs font-semibold ${className}`}
        >
          <CheckCircle2 size={14} className="text-[#1F6B4E]" />
          <span>App instalada</span>
        </div>
      );
    }

    if (canInstall) {
      return (
        <button
          type="button"
          onClick={() => void handleInstall()}
          disabled={installing}
          className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#1F6B4E] hover:bg-[#0E4D36] text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-60 ${className}`}
        >
          <Download size={14} />
          <span>{installing ? 'Instalando…' : 'Instalar GanaBivi'}</span>
        </button>
      );
    }

    return (
      <Link
        to="/install"
        className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#1F6B4E]/35 text-[#143A2E] hover:bg-[#1F6B4E]/10 text-xs font-semibold transition-colors ${className}`}
      >
        <Download size={14} className="text-[#1F6B4E]" />
        <span>{isIOS ? 'Instalar en iOS' : 'Instalar GanaBivi'}</span>
      </Link>
    );
  }

  return (
    <section
      aria-label="Instalación de aplicación PWA GanaBivi"
      className={`rounded-2xl bg-surface-white border border-border-light shadow-sm p-4 sm:p-5 space-y-4 ${className}`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <GanaBiviLogo variant="compact" tone="color" size={38} className="shrink-0 mt-0.5" />
          <div className="min-w-0">
            <h3 className="font-condensed text-xl font-bold text-[#143A2E] leading-tight">
              {isInstalled
                ? 'GanaBivi instalada en este dispositivo'
                : 'Instalar GanaBivi como App (PWA)'}
            </h3>
            <p className="text-xs text-[#163B4D]/75 mt-0.5 leading-relaxed">
              {isInstalled
                ? 'Estás ejecutando GanaBivi en modo independiente con soporte offline y actualización automática por Service Worker.'
                : 'Instala GanaBivi directamente desde tu navegador para abrirla desde tu pantalla de inicio y trabajar en el potrero sin conexión.'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {isInstalled ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-bold">
              <CheckCircle2 size={15} />
              Instalada (Standalone)
            </span>
          ) : canInstall ? (
            <button
              type="button"
              onClick={() => void handleInstall()}
              disabled={installing}
              className="inline-flex items-center justify-center gap-2 px-4 min-h-[40px] rounded-xl bg-[#1F6B4E] hover:bg-[#0E4D36] text-white text-xs font-bold shadow-sm transition-colors cursor-pointer disabled:opacity-60"
            >
              <Download size={15} />
              {installing ? 'Abriendo instalador…' : 'Instalar GanaBivi'}
            </button>
          ) : isIOS ? (
            <button
              type="button"
              onClick={() => setShowIosGuide((prev) => !prev)}
              className="inline-flex items-center justify-center gap-2 px-4 min-h-[40px] rounded-xl bg-[#143A2E] hover:bg-[#0E4D36] text-white text-xs font-bold transition-colors cursor-pointer"
            >
              <Share size={14} className="text-[#E8B24D]" />
              {showIosGuide ? 'Ocultar guía iOS' : 'Cómo instalar en iOS'}
            </button>
          ) : !isSecureContext ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-amber-50 border border-amber-300 text-amber-900 text-xs font-semibold">
              <AlertTriangle size={14} />
              Requiere HTTPS
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setShowManualGuide((prev) => !prev)}
              className="inline-flex items-center justify-center gap-2 px-4 min-h-[40px] rounded-xl border border-[#1F6B4E]/40 text-[#143A2E] hover:bg-[#1F6B4E]/10 text-xs font-bold transition-colors cursor-pointer"
            >
              <Monitor size={14} className="text-[#1F6B4E]" />
              {showManualGuide ? 'Ocultar instrucciones' : 'Ver cómo instalar'}
            </button>
          )}

          {showHelpLink && (
            <Link
              to="/install"
              className="inline-flex items-center gap-1 px-3 min-h-[40px] rounded-xl border border-border-light text-[#163B4D] hover:bg-surface-secondary text-xs font-semibold transition-colors"
            >
              <span>Guía completa</span>
              <ExternalLink size={13} />
            </Link>
          )}
        </div>
      </div>

      {feedbackMsg && (
        <div
          role="status"
          className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-900 flex items-center gap-2"
        >
          <CheckCircle2 size={14} className="shrink-0" />
          <span>{feedbackMsg}</span>
        </div>
      )}

      {!isInstalled && status === 'insecure-context' && (
        <div
          role="alert"
          className="rounded-xl bg-amber-50 border border-amber-300 text-amber-950 p-3.5 text-xs flex items-start gap-2.5"
        >
          <AlertTriangle size={16} className="shrink-0 mt-0.5 text-amber-700" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-bold">Conexión HTTP no segura detectada</p>
            <p className="leading-relaxed">
              Los navegadores bloquean la instalación de PWAs, el Service Worker y Passkeys/WebAuthn
              en direcciones HTTP por IP local. Para instalar GanaBivi accede mediante{' '}
              <strong>HTTPS</strong> (o <code>http://localhost</code> en desarrollo).
            </p>
          </div>
        </div>
      )}

      {!isInstalled && isIOS && showIosGuide && <IosInstallVisualGuide />}

      {!isInstalled && !canInstall && !isIOS && isSecureContext && showManualGuide && (
        <div className="rounded-xl bg-[#F4F8FA] border border-border-light p-4 space-y-2 text-xs text-[#163B4D]">
          <div className="flex items-center gap-2 font-bold text-[#143A2E]">
            <Info size={15} className="text-[#1F6B4E] shrink-0" aria-hidden="true" />
            <span>{manualInfo.title}</span>
          </div>
          <ol className="list-decimal pl-5 space-y-1 text-[#163B4D]/85">
            {manualInfo.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          {lastOutcome === 'dismissed' && (
            <p className="text-[11px] text-[#163B4D]/65 pt-1">
              Nota: algunos navegadores ocultan temporalmente el aviso automático si se canceló
              recientemente; siempre puedes instalar desde el menú del navegador.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
