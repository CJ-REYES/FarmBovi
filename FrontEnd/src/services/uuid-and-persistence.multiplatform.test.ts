import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthTokenStore } from '../lib/auth-storage';
import { DatabaseManager, db } from '../lib/database/db';
import { CattleRepository } from '../lib/database/repositories/cattle.repository';
import { MovementRepository } from '../lib/database/repositories/movement.repository';
import { OutboxRepository } from '../lib/database/repositories/outbox.repository';
import {
  generateUuid,
  getUuidEnvironmentDiagnostics,
  isValidUuid,
  UuidGenerationError
} from '../lib/uuid';
import { resetCachedPlatformInfo } from '../platform/runtime';
import { CattleService } from './cattle.service';
import { LotService } from './lot.service';
import { PushSyncEngine } from './sync/push-sync.engine';
import { WeighingService } from './weighing.service';

const RANCH_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const LOT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

function setNavigatorOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online
  });
}

function setSecureContext(secure: boolean): void {
  Object.defineProperty(globalThis, 'isSecureContext', {
    configurable: true,
    value: secure
  });
}

function buildValidJwt(): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(
    JSON.stringify({
      sub: '11111111-1111-4111-8111-111111111111',
      exp: Math.floor(Date.now() / 1000) + 3600
    })
  );
  return `${header}.${payload}.sig`;
}

function buildCattleInput(arete: string, sexo: 'Hembra' | 'Macho' = 'Hembra') {
  return {
    idRancho: RANCH_ID,
    idLote: LOT_ID,
    arete,
    raza: 'Brahman',
    sexo,
    fechaNacimiento: null,
    fechaIngreso: '2026-11-27',
    procedencia: 'Propio',
    estado: 'Activo' as const,
    fechaSalida: null,
    observaciones: null
  };
}

describe('UUID multiplataforma y persistencia offline atómica (Prompt 9)', () => {
  const originalRandomUUID = globalThis.crypto.randomUUID;
  const originalGetRandomValues = globalThis.crypto.getRandomValues;
  const originalIsSecureContext = globalThis.isSecureContext;

  beforeEach(async () => {
    vi.restoreAllMocks();
    resetCachedPlatformInfo();
    setSecureContext(true);
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      value: originalRandomUUID
    });
    Object.defineProperty(globalThis.crypto, 'getRandomValues', {
      configurable: true,
      value: originalGetRandomValues
    });
    setNavigatorOnline(false);
    AuthTokenStore.clearAccessToken();
    DatabaseManager.resetToDefaultDatabase();
    await db.open();
    await Promise.all(db.tables.map((t) => t.clear()));

    const now = new Date().toISOString();
    await db.ranches.put({
      id: RANCH_ID,
      remoteId: RANCH_ID,
      ranchId: RANCH_ID,
      nombre: 'Rancho La Esperanza',
      ubicacionGeneral: 'Zona Rural',
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: 1,
      deletedAt: null
    });
    await db.lots.put({
      id: LOT_ID,
      remoteId: LOT_ID,
      ranchId: RANCH_ID,
      nombre: 'Potrero Norte',
      capacidad: 50,
      ubicacion: undefined,
      estado: 'Activo',
      createdAt: now,
      updatedAt: now,
      syncStatus: 'synced',
      serverVersion: 1,
      deletedAt: null
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setSecureContext(originalIsSecureContext);
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      value: originalRandomUUID
    });
    Object.defineProperty(globalThis.crypto, 'getRandomValues', {
      configurable: true,
      value: originalGetRandomValues
    });
    setNavigatorOnline(true);
    AuthTokenStore.clearAccessToken();
    resetCachedPlatformInfo();
  });

  it('1. Chrome Android sobre IP local HTTP (isSecureContext=false, sin crypto.randomUUID): crea animales y Outbox con UUID v4 válido', async () => {
    setSecureContext(false);
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      value: undefined
    });

    const diag = getUuidEnvironmentDiagnostics();
    expect(diag.isSecureContext).toBe(false);
    expect(diag.hasRandomUUID).toBe(false);
    expect(diag.hasGetRandomValues).toBe(true);
    expect(diag.strategy).toBe('crypto-get-random-values');

    const result = await CattleService.create(buildCattleInput('MX-LAN-001', 'Hembra'));

    expect(isValidUuid(result.animal.id)).toBe(true);
    expect(result.synced).toBe(false);

    const saved = await db.cattle.get(result.animal.id);
    const outboxOps = await db.outbox.where('idEntidad').equals(result.animal.id).toArray();
    expect(saved?.arete).toBe('MX-LAN-001');
    expect(outboxOps).toHaveLength(1);
    expect(isValidUuid(outboxOps[0].idOperacion)).toBe(true);
    expect(outboxOps[0].tipoOperacion).toBe('CREATE');
  });

  it('2. Safari iOS sin crypto.randomUUID: crea lote, animal, traslado y pesaje offline de forma consistente', async () => {
    setSecureContext(false);
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      value: undefined
    });

    const createdLot = await LotService.create({
      idRancho: RANCH_ID,
      nombre: 'Potrero Safari iOS',
      ubicacion: 'Sur',
      estado: 'Activo'
    });
    expect(isValidUuid(createdLot.lot.id)).toBe(true);

    const createdAnimal = await CattleService.create(buildCattleInput('IOS-002', 'Macho'));
    expect(isValidUuid(createdAnimal.animal.id)).toBe(true);

    const transfer = await MovementRepository.registerCattleTransfer({
      cattleId: createdAnimal.animal.id,
      origenLotId: LOT_ID,
      destinoLotId: createdLot.lot.id,
      fecha: '2026-11-27',
      motivo: 'Rotación de pastoreo'
    });
    expect(isValidUuid(transfer.id)).toBe(true);

    const weighing = await WeighingService.create({
      idAnimal: createdAnimal.animal.id,
      pesoRealKg: '412.5',
      fecha: '2026-11-27T10:00',
      fuenteBascula: 'Báscula mecánica',
      responsable: 'Encargado de corral',
      observaciones: 'Báscula corral'
    });
    expect(isValidUuid(weighing.weighing.id)).toBe(true);

    const allOps = await OutboxRepository.getAll();
    expect(allOps.length).toBeGreaterThanOrEqual(4);
    for (const op of allOps) {
      expect(isValidUuid(op.idOperacion)).toBe(true);
    }
  });

  it('3. Escritorio (Chrome/Firefox/Edge) y PWA instalada (contexto seguro): genera UUIDs estándar compatibles', async () => {
    setSecureContext(true);

    const diag = getUuidEnvironmentDiagnostics();
    expect(diag.isSecureContext).toBe(true);
    expect(diag.strategy).toBe('crypto-random-uuid');

    const created = await CattleService.create(buildCattleInput('PWA-003', 'Hembra'));

    expect(isValidUuid(created.animal.id)).toBe(true);
    expect(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        created.animal.id
      )
    ).toBe(true);
  });

  it('4. Sin CSPRNG (ni randomUUID ni getRandomValues): NUNCA usa Math.random, falla explícitamente y deja 0 registros incompletos', async () => {
    const mathRandomSpy = vi.spyOn(Math, 'random');
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      value: undefined
    });
    Object.defineProperty(globalThis.crypto, 'getRandomValues', {
      configurable: true,
      value: undefined
    });

    expect(() => generateUuid()).toThrow(UuidGenerationError);
    await expect(
      CattleService.create(buildCattleInput('FAIL-NO-CSPRNG', 'Macho'))
    ).rejects.toThrow(UuidGenerationError);

    expect(mathRandomSpy).not.toHaveBeenCalled();
    expect(await db.cattle.count()).toBe(0);
    expect(await db.outbox.count()).toBe(0);
  });

  it('5. Atomicidad en IndexedDB: si falla la escritura en db.outbox, revierte db.cattle sin dejar registros huérfanos', async () => {
    vi.spyOn(db.outbox, 'put').mockRejectedValueOnce(
      new DOMException('Cuota de almacenamiento excedida', 'QuotaExceededError')
    );

    await expect(
      CattleService.create(buildCattleInput('ATOMIC-ROLLBACK-01', 'Hembra'))
    ).rejects.toThrow(/Cuota de almacenamiento excedida|QuotaExceededError/i);

    expect(await db.cattle.count()).toBe(0);
    expect(await db.outbox.count()).toBe(0);
  });

  it('6. Guardado simultáneo: 5 creaciones concurrentes generan UUIDs únicos y exactamente 5 operaciones Outbox', async () => {
    setSecureContext(false);
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      value: undefined
    });

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((idx) =>
        CattleService.create(
          buildCattleInput(`CONCURRENT-00${idx}`, idx % 2 === 0 ? 'Macho' : 'Hembra')
        )
      )
    );

    const animalIds = new Set(results.map((r) => r.animal.id));
    expect(animalIds.size).toBe(5);

    const outboxOps = await db.outbox.toArray();
    const opIds = new Set(outboxOps.map((op) => op.idOperacion));
    expect(outboxOps).toHaveLength(5);
    expect(opIds.size).toBe(5);
  });

  it('7. Reintento sin duplicados y recuperación de Internet con idempotencia en Push', async () => {
    setSecureContext(false);
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      value: undefined
    });

    const fixedAnimalId = generateUuid();
    const payload = {
      idAnimal: fixedAnimalId,
      idRancho: RANCH_ID,
      arete: 'IDEMPOTENT-007',
      raza: 'Charolais',
      sexo: 'Hembra',
      fechaIngreso: '2026-11-27',
      procedencia: 'Propio',
      estado: 'Activo'
    };

    const first = await CattleRepository.create(
      {
        id: fixedAnimalId,
        ranchId: RANCH_ID,
        arete: 'IDEMPOTENT-007',
        areteSiniiga: 'IDEMPOTENT-007',
        raza: 'Charolais',
        sexo: 'Hembra',
        gender: 'Hembra',
        fechaIngreso: '2026-11-27',
        procedencia: 'Propio',
        estado: 'Activo'
      },
      payload
    );

    // Simular fallo previo transitorio y reintento de creación del mismo animal
    const firstOp = (await db.outbox.where('idEntidad').equals(fixedAnimalId).toArray())[0];
    await db.outbox.update(firstOp.idOperacion, {
      estado: 'retryable',
      intentos: 1,
      proximoIntento: new Date(Date.now() - 1000).toISOString()
    });

    const retried = await CattleRepository.create(
      {
        id: fixedAnimalId,
        ranchId: RANCH_ID,
        arete: 'IDEMPOTENT-007',
        areteSiniiga: 'IDEMPOTENT-007',
        raza: 'Charolais',
        sexo: 'Hembra',
        gender: 'Hembra',
        fechaIngreso: '2026-11-27',
        procedencia: 'Propio',
        estado: 'Activo'
      },
      payload
    );

    expect(retried.id).toBe(first.id);
    const opsAfterRetry = await db.outbox.where('idEntidad').equals(fixedAnimalId).toArray();
    expect(opsAfterRetry).toHaveLength(1);
    expect(opsAfterRetry[0].idOperacion).toBe(firstOp.idOperacion);

    // Recuperar Internet y ejecutar Push: el servidor reconoce idOperacion (idempotente)
    setNavigatorOnline(true);
    AuthTokenStore.setAccessToken(buildValidJwt());

    const sentOpIds: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { idOperacion?: string };
      if (body.idOperacion) sentOpIds.push(body.idOperacion);
      return new Response(
        JSON.stringify({
          idOperacion: body.idOperacion,
          entidad: 'Animal',
          idRegistro: fixedAnimalId,
          operacion: 'Crear',
          version: 1,
          versionResultante: 1,
          idCambio: generateUuid(),
          ocurrioEn: new Date().toISOString(),
          aplicadoEn: new Date().toISOString(),
          estadoServidor: payload,
          duplicadoIgnorado: true
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const pushSummary = await PushSyncEngine.pushPendingOperations();
    expect(pushSummary.status).toBe('completed');
    expect(pushSummary.confirmedCount).toBe(1);
    expect(pushSummary.alreadyProcessedCount).toBe(1);
    expect(sentOpIds).toEqual([firstOp.idOperacion]);

    const syncedAnimal = await db.cattle.get(fixedAnimalId);
    expect(syncedAnimal?.syncStatus).toBe('synced');
    expect(await db.cattle.count()).toBe(1);
  });
});
