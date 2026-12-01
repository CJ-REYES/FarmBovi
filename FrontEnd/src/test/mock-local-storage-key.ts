import { vi } from 'vitest';
import { authApi } from '../lib/api';
import { exportAccountDataKey, generateAccountDataKey } from '../lib/security/local-crypto';

const issuedKeys = new Map<string, { owner: string; dataKey: string }>();

export function mockLocalStorageKeyApi() {
  return vi.spyOn(authApi, 'openLocalStorageKey').mockImplementation(async (userId, input) => {
    if (input.envelope) {
      const stored = issuedKeys.get(input.envelope);
      if (stored?.owner !== userId) throw new Error('No se pudo abrir el sobre de la cuenta.');
      return { envelope: input.envelope, dataKey: stored.dataKey };
    }
    const dataKey = input.dataKey ?? await exportAccountDataKey(await generateAccountDataKey());
    const envelope = `test-envelope-${crypto.randomUUID()}`;
    issuedKeys.set(envelope, { owner: userId, dataKey });
    return { envelope, dataKey };
  });
}
