import type { WeighingOrigin } from '../../types/weighing';
import type { LocalWeighing } from './schema';

export function hasBoviScaleEvidence(fuente?: string | null, observaciones?: string | null): boolean {
  return /^boviscale/i.test(fuente?.trimStart() ?? '') ||
    /^validado boviscale ia/i.test(observaciones?.trimStart() ?? '');
}

type StoredWeighingAmount = Pick<LocalWeighing, 'peso' | 'pesoEstimadoKg' | 'pesoOrigenNoConfirmadoKg'>;

/** Acepta instantáneas de versiones anteriores sin presentar una estimación como peso real. */
export function classifyStoredWeighing(
  amount: StoredWeighingAmount,
  rawOrigin?: string,
  source?: string,
  notes?: string
): StoredWeighingAmount & { origenPesaje: WeighingOrigin } {
  if (rawOrigin === 'boviscale_ia') {
    return { origenPesaje: rawOrigin, pesoEstimadoKg: amount.pesoEstimadoKg ?? amount.peso };
  }
  if (rawOrigin !== 'manual' || amount.pesoEstimadoKg != null || amount.pesoOrigenNoConfirmadoKg != null ||
      hasBoviScaleEvidence(source, notes)) {
    return {
      origenPesaje: 'historico_sin_verificar',
      pesoOrigenNoConfirmadoKg: amount.pesoOrigenNoConfirmadoKg ?? amount.peso ?? amount.pesoEstimadoKg
    };
  }
  return { origenPesaje: 'manual', peso: amount.peso };
}
