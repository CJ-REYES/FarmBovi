import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E_API_URL, provisionIsolatedAccount, queryIsolatedE2EDatabase } from './support/e2e-helpers';

test('Push rechaza un origen contradictorio y Pull conserva únicamente el peso autorizado', async ({ request }) => {
  const account = await provisionIsolatedAccount(request, { prefix: 'pesaje-origen' });
  const headers = { Authorization: `Bearer ${account.token}` };
  const animal = randomUUID();
  const created = await request.post(`${E2E_API_URL}/api/animales`, { headers, data: {
    idAnimal: animal, idRancho: account.idRancho, arete: `H10-${animal.slice(0, 8)}`, sexo: 'Hembra',
    raza: 'Angus', procedencia: 'PROPIO', estado: 'Activo', fechaIngreso: '2026-11-29'
  } });
  expect(created.status(), await created.text()).toBe(201);
  const basics = { idAnimal: animal, fecha: '2026-11-30T15:00:00Z', fuenteBascula: 'Equipo de báscula', responsable: 'Operador' };
  const envelope = (payload: Record<string, unknown>) => ({
    idOperacion: randomUUID(), idRegistro: randomUUID(), idRancho: account.idRancho,
    idDispositivo: account.idDispositivo, entidad: 'Pesaje', operacion: 'Crear', payload: { ...basics, ...payload }
  });
  const push = (data: ReturnType<typeof envelope>) => request.post(`${E2E_API_URL}/api/sync/operaciones`, { headers, data });
  const mixed = envelope({ origenPesaje: 'boviscale_ia', pesoRealKg: 388.75 });
  const legacy = envelope({ peso: 356.225 });
  for (const op of [mixed, legacy, mixed]) {
    expect((await push(op)).status()).toBe(400);
    expect(queryIsolatedE2EDatabase(`SELECT COUNT(*) FROM Pesaje WHERE IdPesaje='${op.idRegistro}'; SELECT COUNT(*) FROM RegistroSyncServidor WHERE IdOperacion='${op.idOperacion}'`)).toBe('0\n0');
  }

  const manual = envelope({ pesoRealKg: 321.125, origenPesaje: 'manual' });
  expect((await push(manual)).status()).toBe(201);
  expect((await push(manual)).status()).toBe(200);
  expect(queryIsolatedE2EDatabase(`SELECT OrigenPesaje,PesoRealKg,PesoEstimadoKg,PesoOrigenNoConfirmadoKg FROM Pesaje WHERE IdAnimal='${animal}'`))
    .toBe('manual\t321.125\tNULL\tNULL');
  const pulled = await request.get(`${E2E_API_URL}/api/sync/cambios`, { headers, params: { entidad: 'weighings', idRancho: account.idRancho } });
  expect(pulled.status()).toBe(200);
  expect((await pulled.json()).cambios).toMatchObject([{
    remoteId: manual.idRegistro, datos: { idAnimal: animal, origenPesaje: 'manual', pesoRealKg: 321.125 }
  }]);
});
