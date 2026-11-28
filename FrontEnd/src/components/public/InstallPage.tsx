import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft,
  CheckCircle2,
  CloudOff,
  Database,
  Globe,
  Laptop,
  Lock,
  Monitor,
  RefreshCw,
  Server,
  ShieldCheck,
  Smartphone,
  Wifi,
  WifiOff
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useConnectivity } from '../../hooks/useConnectivity';
import { useInstallPrompt } from '../../hooks/useInstallPrompt';
import { usePwaUpdate } from '../../hooks/usePwaUpdate';
import { GanaBiviLogo } from '../brand/GanaBiviLogo';
import PwaInstallCard, { IosInstallVisualGuide } from '../pwa/PwaInstallCard';

export default function InstallPage() {
  const { isAuthenticated, isOnlineAuthenticated, isOfflineUnlocked, offlineSnapshot } = useAuth();
  const { isOnline } = useConnectivity();
  const { isInstalled, isSecureContext } = useInstallPrompt();
  const { swState, swVersion, offlineReady, updateAvailable, checkForUpdates, applyUpdate } =
    usePwaUpdate();

  const [checkingUpdate, setCheckingUpdate] = useState(false);

  const handleCheckUpdates = async () => {
    setCheckingUpdate(true);
    try {
      await checkForUpdates();
    } finally {
      setCheckingUpdate(false);
    }
  };

  const statusConditions = [
    {
      id: 'app-offline',
      icon: CloudOff,
      label: 'Aplicación disponible offline',
      active: offlineReady || swState === 'registered' || swState === 'update_available',
      detail: offlineReady
        ? `Service Worker activo (${swVersion ?? 'precargado'}). La interfaz abre sin red.`
        : isSecureContext
          ? 'Se activa automáticamente en producción HTTPS tras la primera carga.'
          : 'Requiere HTTPS (o localhost) para registrar el Service Worker.'
    },
    {
      id: 'data-offline',
      icon: Database,
      label: 'Datos disponibles offline',
      active: typeof indexedDB !== 'undefined',
      detail:
        'IndexedDB (Dexie) conserva ganado, pesajes, salud, fotos Blob y cola Outbox sin borrarse al actualizar.'
    },
    {
      id: 'user-auth',
      icon: ShieldCheck,
      label: 'Usuario autenticado (Online JWT)',
      active: isOnlineAuthenticated,
      detail: isOnlineAuthenticated
        ? 'Sesión validada con el backend mediante JWT/cookie.'
        : 'Inicia sesión con Internet para sincronizar con el servidor.'
    },
    {
      id: 'local-unlock',
      icon: Lock,
      label: 'Sesión local desbloqueada (Offline)',
      active: isOfflineUnlocked,
      detail: isOfflineUnlocked
        ? 'Desbloqueada localmente con Passkey/PIN (sin emitir JWT).'
        : offlineSnapshot.hasEnrolledAccount
          ? 'Cuenta vinculada en bóveda local (Passkey/PIN listo para uso offline).'
          : 'Configura tu PIN local y Passkey en Perfil o Configuración tras iniciar sesión.'
    },
    {
      id: 'backend-available',
      icon: isOnline ? Wifi : WifiOff,
      label: 'Conectividad / Backend',
      active: isOnline,
      detail: isOnline
        ? 'Red disponible para sincronización Push/Pull y validación con ASP.NET Core.'
        : 'Sin conexión a Internet; operando localmente con cola Outbox.'
    }
  ];

  return (
    <div className="h-screen overflow-y-auto scroll-smooth bg-surface-app text-[#163B4D] flex flex-col">
      {/* Navbar superior */}
      <header className="sticky top-0 z-30 bg-surface-white/95 backdrop-blur-md border-b border-border-light shrink-0">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-3">
          <Link to="/" className="hover:opacity-90 transition-opacity min-w-0">
            <GanaBiviLogo
              variant="horizontal"
              tone="color"
              size={36}
              subtitle="Instalación PWA Oficial"
            />
          </Link>

          <div className="flex items-center gap-2 shrink-0">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold text-[#163B4D] hover:bg-surface-secondary transition-colors"
            >
              <ArrowLeft size={14} />
              <span className="hidden sm:inline">Inicio</span>
            </Link>
            <Link
              to={isAuthenticated ? '/dashboard' : '/login'}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#1F6B4E] hover:bg-[#0E4D36] text-white text-xs font-semibold transition-colors"
            >
              <Globe size={14} />
              {isAuthenticated ? 'Ir al Panel' : 'Abrir GanaBivi'}
            </Link>
          </div>
        </div>
      </header>

      {/* Hero PWA-First */}
      <section
        className="text-white border-b-4 border-[#E8B24D] shrink-0"
        style={{
          background: 'linear-gradient(145deg, #143A2E 0%, #1F6B4E 52%, #0F2A38 100%)'
        }}
      >
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-10 sm:py-14 space-y-4">
          <div className="inline-flex flex-wrap items-center gap-2 px-3 py-1 rounded-full bg-white/10 border border-white/20 text-xs font-semibold">
            <ShieldCheck size={14} className="text-[#E8B24D]" aria-hidden="true" />
            <span className="text-[#E8B24D]">Progressive Web App (PWA) Oficial</span>
            <span className="text-white/60">·</span>
            <span>Sin instaladores externos ni tiendas intermedias</span>
          </div>

          <h1 className="font-condensed text-3xl sm:text-5xl font-bold tracking-tight leading-tight">
            Instala <span className="text-[#E8B24D]">GanaBivi</span> directamente desde tu navegador
          </h1>
          <p className="text-sm sm:text-base text-white/85 max-w-3xl leading-relaxed">
            Una sola aplicación multiplataforma para Windows, Linux, macOS, Android e iOS/iPadOS: se
            instala en segundos desde el navegador, funciona sin conexión en el campo con IndexedDB
            y desbloqueo local seguro (Passkeys WebAuthn + PIN cifrado con AES-256-GCM) y se
            actualiza automáticamente sin perder tus registros.
          </p>
        </div>
      </section>

      <main className="max-w-6xl mx-auto w-full px-4 sm:px-6 lg:px-8 py-8 sm:py-10 space-y-8 flex-1">
        {/* Tarjeta interactiva principal de instalación */}
        <PwaInstallCard variant="card" showHelpLink={false} />

        {/* Guía específica por plataforma */}
        <section aria-labelledby="platform-guides-heading" className="space-y-4">
          <div>
            <h2
              id="platform-guides-heading"
              className="font-condensed text-2xl sm:text-3xl font-bold text-[#143A2E]"
            >
              Cómo instalar en cada dispositivo
            </h2>
            <p className="text-xs sm:text-sm text-[#163B4D]/75">
              GanaBivi detecta las capacidades reales de tu navegador y siempre permanece utilizable
              como web incluso si tu navegador no ofrece botón automático de instalación.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Android */}
            <article className="rounded-2xl bg-surface-white border border-border-light p-5 space-y-3 shadow-sm">
              <div className="flex items-center gap-2.5 text-[#143A2E]">
                <div className="w-9 h-9 rounded-xl bg-[#1F6B4E]/10 text-[#1F6B4E] flex items-center justify-center shrink-0">
                  <Smartphone size={19} />
                </div>
                <div>
                  <h3 className="font-condensed text-xl font-bold">Android</h3>
                  <p className="text-[11px] text-[#163B4D]/65">Chrome, Edge, Samsung Internet, Brave</p>
                </div>
              </div>
              <ol className="list-decimal pl-5 space-y-1.5 text-xs text-[#163B4D]/85">
                <li>Abre GanaBivi por HTTPS en Chrome, Edge o Samsung Internet.</li>
                <li>
                  Pulsa el botón <strong>«Instalar GanaBivi»</strong> arriba cuando aparezca, o abre
                  el menú del navegador (<code>⋮</code>) → <strong>«Instalar aplicación»</strong>.
                </li>
                <li>Confirma el diálogo: se añadirá el ícono oficial a tu pantalla de inicio.</li>
              </ol>
            </article>

            {/* Escritorio */}
            <article className="rounded-2xl bg-surface-white border border-border-light p-5 space-y-3 shadow-sm">
              <div className="flex items-center gap-2.5 text-[#143A2E]">
                <div className="w-9 h-9 rounded-xl bg-[#1F6B4E]/10 text-[#1F6B4E] flex items-center justify-center shrink-0">
                  <Monitor size={19} />
                </div>
                <div>
                  <h3 className="font-condensed text-xl font-bold">
                    Escritorio (Windows 10/11, Linux, macOS)
                  </h3>
                  <p className="text-[11px] text-[#163B4D]/65">Chrome, Edge, Safari macOS, Firefox</p>
                </div>
              </div>
              <ol className="list-decimal pl-5 space-y-1.5 text-xs text-[#163B4D]/85">
                <li>
                  <strong>Chrome / Edge (Windows, Linux, macOS):</strong> haz clic en{' '}
                  <strong>«Instalar GanaBivi»</strong> o en el ícono de instalación de la barra de
                  direcciones.
                </li>
                <li>
                  <strong>Safari en macOS (Sonoma+):</strong> menú{' '}
                  <code>Archivo → Añadir al Dock…</code>
                </li>
                <li>
                  <strong>Firefox escritorio:</strong> utiliza la versión web completa con
                  persistencia offline e IndexedDB sin necesidad de instalación.
                </li>
              </ol>
            </article>
          </div>

          {/* Guía visual dedicada iOS / iPadOS */}
          <IosInstallVisualGuide />
        </section>

        {/* Diagnóstico de los 5 estados independientes */}
        <section aria-labelledby="states-heading" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2
                id="states-heading"
                className="font-condensed text-2xl sm:text-3xl font-bold text-[#143A2E]"
              >
                Estado operativo de tu PWA en este dispositivo
              </h2>
              <p className="text-xs sm:text-sm text-[#163B4D]/75">
                GanaBivi distingue de forma independiente disponibilidad offline, datos locales,
                autenticación online, desbloqueo local y conectividad con el servidor.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCheckUpdates()}
                disabled={checkingUpdate}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border-light bg-surface-white text-xs font-semibold text-[#163B4D] hover:bg-surface-secondary cursor-pointer disabled:opacity-50"
              >
                <RefreshCw size={14} className={checkingUpdate ? 'animate-spin' : ''} />
                Buscar actualizaciones
              </button>
              {updateAvailable && (
                <button
                  type="button"
                  onClick={() => applyUpdate(false)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#1F6B4E] hover:bg-[#0E4D36] text-white text-xs font-semibold cursor-pointer"
                >
                  <RefreshCw size={14} />
                  Aplicar nueva versión
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {statusConditions.map((cond) => {
              const Icon = cond.icon;
              return (
                <div
                  key={cond.id}
                  className="rounded-xl bg-surface-white border border-border-light p-4 space-y-2 shadow-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[#143A2E] font-bold text-sm">
                      <Icon size={16} className="text-[#1F6B4E] shrink-0" />
                      <span>{cond.label}</span>
                    </div>
                    <span
                      className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full shrink-0 ${
                        cond.active
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {cond.active ? 'Activo' : 'Inactivo'}
                    </span>
                  </div>
                  <p className="text-xs text-[#163B4D]/75 leading-relaxed">{cond.detail}</p>
                </div>
              );
            })}
          </div>

          <div className="rounded-xl bg-[#143A2E] text-white p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <Server size={18} className="text-[#E8B24D] shrink-0 mt-0.5" />
              <div className="text-xs space-y-1">
                <p className="font-bold text-sm">
                  Modo actual:{' '}
                  {isInstalled ? 'PWA Instalada (Standalone)' : 'Navegador Web'} · Contexto:{' '}
                  {isSecureContext ? 'Seguro (HTTPS / localhost)' : 'HTTP no seguro'}
                </p>
                <p className="text-white/80">
                  Tus datos en IndexedDB y operaciones pendientes en Outbox nunca se borran al
                  actualizar la PWA mediante Service Worker.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Laptop size={16} className="text-[#E8B24D]" aria-hidden="true" />
              <CheckCircle2 size={16} className="text-emerald-300" aria-hidden="true" />
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
