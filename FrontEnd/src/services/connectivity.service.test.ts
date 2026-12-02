import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectivityService } from './connectivity.service';

afterEach(() => {
  ConnectivityService.discardPendingProbe();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Sonda pública de conectividad', () => {
  it('comparte la primera sonda y su reintento, sin publicar una caída aislada', async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const fetchHealth = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new DOMException('Interrumpida al reanudar', 'AbortError'))
      .mockResolvedValueOnce(new Response('Healthy'));
    const listener = vi.fn();
    const unsubscribe = ConnectivityService.subscribe(listener);
    try {
      const checks = Promise.all([
        ConnectivityService.checkBackendAvailability(),
        ConnectivityService.checkBackendAvailability()
      ]);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchHealth).toHaveBeenCalledTimes(1);
      expect(listener).not.toHaveBeenCalled();

      await vi.runAllTimersAsync();
      expect(await checks).toEqual([
        expect.objectContaining({ state: 'online' }),
        expect.objectContaining({ state: 'online' })
      ]);
      expect(fetchHealth).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: 'online' }));
    } finally {
      unsubscribe();
    }
  });

  it('descarta la respuesta de la ventana suspendida aunque llegue después de recuperar la red', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    let completeStale!: (value: Response) => void;
    const fetchHealth = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => new Promise((resolve) => { completeStale = resolve; }))
      .mockResolvedValueOnce(new Response('Healthy'));
    const listener = vi.fn();
    const unsubscribe = ConnectivityService.subscribe(listener);
    try {
      const stale = ConnectivityService.checkBackendAvailability();
      ConnectivityService.discardPendingProbe();
      expect(fetchHealth.mock.calls[0][1]?.signal?.aborted).toBe(true);

      online.mockReturnValue(false);
      await expect(ConnectivityService.checkBackendAvailability())
        .resolves.toMatchObject({ state: 'offline' });
      online.mockReturnValue(true);
      await expect(ConnectivityService.checkBackendAvailability())
        .resolves.toMatchObject({ state: 'online' });

      completeStale(new Response('Unavailable', { status: 503 }));
      await expect(stale).resolves.toBeNull();
      expect(listener.mock.calls.map(([probe]) => probe.state)).toEqual(['offline', 'online']);
      expect(ConnectivityService.getLastResult()?.state).toBe('online');
      expect(fetchHealth).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });
});
