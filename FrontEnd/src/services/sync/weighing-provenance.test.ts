import { describe, expect, it } from 'vitest';
import { classifyStoredWeighing } from '../../lib/database/weighing-origin';
import { normalizeBackendPushPayload } from './sync-http.client';
import type { SyncOperationRequestDto } from '../../types/sync-contracts';

function payload(fields: Record<string, unknown>) {
  return normalizeBackendPushPayload({
    entidad: 'weighings',
    idEntidad: '4d11e2d7-887f-43ae-839b-4c3848870821',
    tipoOperacion: 'CREATE',
    payload: fields
  } as SyncOperationRequestDto);
}

describe('procedencia de pesajes en la cola', () => {
  it('conserva un alias ambiguo para intervención sin enviarlo como peso de báscula', () => {
    const body = payload({ peso: 388.75, cattleId: 'bovino' });
    expect(body).toMatchObject({ peso: 388.75, idAnimal: 'bovino' });
    expect(body).not.toHaveProperty('pesoRealKg');
    expect(body).not.toHaveProperty('fuenteBascula');
  });

  it('conserva todos los campos contradictorios para que la API los rechace', () => {
    expect(payload({ pesoRealKg: 388.75, pesoEstimadoKg: 401, origenPesaje: 'boviscale_ia' }))
      .toMatchObject({ pesoRealKg: 388.75, pesoEstimadoKg: 401, origenPesaje: 'boviscale_ia' });
  });

  it('preserva un alias de báscula con procedencia manual explícita', () => {
    expect(payload({ peso: 388.75, origenPesaje: 'manual', fuenteBascula: 'Tru-Test' }))
      .toMatchObject({ pesoRealKg: 388.75, origenPesaje: 'manual', fuenteBascula: 'Tru-Test' });
  });

  it('clasifica un peso local sin procedencia explícita como histórico', () => {
    expect(classifyStoredWeighing({ peso: 388.75 }))
      .toEqual({ origenPesaje: 'historico_sin_verificar', pesoOrigenNoConfirmadoKg: 388.75 });
  });
});
