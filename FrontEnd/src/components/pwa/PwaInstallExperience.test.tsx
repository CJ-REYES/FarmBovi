import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PwaInstallManager, type BeforeInstallPromptEvent } from '../../pwa/install-manager';
import PwaInstallCard from './PwaInstallCard';
import InstallPage from '../public/InstallPage';

describe('Experiencia de instalación PWA-First de GanaBivi', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36'
    });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 0 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    });
    PwaInstallManager.__resetForTests();
  });

  it('1. Captura beforeinstallprompt, muestra "Instalar GanaBivi", ejecuta prompt y refleja aceptación', async () => {
    const user = userEvent.setup();
    const promptSpy = vi.fn().mockResolvedValue(undefined);
    const fakeEvent = {
      preventDefault: vi.fn(),
      prompt: promptSpy,
      userChoice: Promise.resolve({ outcome: 'accepted' as const })
    } as unknown as BeforeInstallPromptEvent;

    PwaInstallManager.__setDeferredPromptForTests(fakeEvent);

    render(
      <MemoryRouter>
        <PwaInstallCard variant="card" />
      </MemoryRouter>
    );

    const installBtn = screen.getByRole('button', { name: /Instalar GanaBivi/i });
    expect(installBtn).toBeInTheDocument();

    await user.click(installBtn);

    await waitFor(() => {
      expect(promptSpy).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText(/Instalación aceptada/i)).toBeInTheDocument();
  });

  it('usa el evento de instalación una sola vez y ofrece la guía al cancelar', async () => {
    const user = userEvent.setup();
    const promptSpy = vi.fn().mockResolvedValue(undefined);
    PwaInstallManager.__setDeferredPromptForTests(Object.assign(new Event('beforeinstallprompt'), {
      prompt: promptSpy,
      userChoice: Promise.resolve({ outcome: 'dismissed' as const })
    }));

    render(<MemoryRouter><PwaInstallCard variant="card" /></MemoryRouter>);
    await user.click(screen.getByRole('button', { name: 'Instalar GanaBivi' }));
    expect(await screen.findByText(/Instalación pospuesta/i)).toBeInTheDocument();
    expect(screen.getByText(/Instalación desde el menú del navegador/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Instalar GanaBivi' })).not.toBeInTheDocument();
    await expect(PwaInstallManager.promptInstall()).resolves.toBe('unavailable');
    expect(promptSpy).toHaveBeenCalledTimes(1);
  });

  it('2. Detecta modo standalone (app instalada) y oculta el botón de instalación', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(display-mode: standalone)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    });
    PwaInstallManager.__resetForTests();

    render(
      <MemoryRouter>
        <PwaInstallCard variant="card" />
      </MemoryRouter>
    );

    expect(screen.getByText(/GanaBivi instalada en este dispositivo/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Instalar GanaBivi/i })).toBeNull();
  });

  it('3. En Safari iOS muestra la guía visual paso a paso (Compartir -> Añadir a pantalla de inicio) sin invocar prompt inexistente', () => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1'
    });
    PwaInstallManager.__resetForTests();

    render(
      <MemoryRouter>
        <PwaInstallCard variant="card" />
      </MemoryRouter>
    );

    expect(screen.getByTestId('ios-install-guide')).toBeInTheDocument();
    expect(screen.getByText(/Pulsa Compartir/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Añadir a pantalla de inicio/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/Confirma en «Añadir»/i)).toBeInTheDocument();
  });

  it('4. En contexto HTTP no seguro informa honestamente que se requiere HTTPS y /install expone los 5 estados independientes', () => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    PwaInstallManager.__resetForTests();

    render(
      <MemoryRouter initialEntries={['/install']}>
        <InstallPage />
      </MemoryRouter>
    );

    expect(screen.getByText(/Conexión HTTP no segura detectada/i)).toBeInTheDocument();
    expect(screen.getByText(/Aplicación disponible offline/i)).toBeInTheDocument();
    expect(screen.getByText(/Datos disponibles offline/i)).toBeInTheDocument();
    expect(screen.getByText('Sesión iniciada')).toBeInTheDocument();
    expect(screen.getByText(/Sesión local desbloqueada \(Offline\)/i)).toBeInTheDocument();
    expect(screen.getByText('Conexión a Internet')).toBeInTheDocument();
  });
});
