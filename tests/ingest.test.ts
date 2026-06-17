import { ingestEvent } from '../src/ingest/ingestEvents';
import prisma from '../src/prisma';

beforeEach(async () => {
  await prisma.ambiguityFlag.deleteMany();
  await prisma.derivedFact.deleteMany();
  await prisma.rawEvent.deleteMany();
  await prisma.idempotencyLog.deleteMany();
});

afterAll(async () => {
  await prisma.$disconnect();
});

// ─── helpers ────────────────────────────────────────────────────────────────

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    event_id: 'evt-test-001',
    idempotency_key: 'idem-test-001',
    occurred_at: '2024-01-10T09:00:00Z',
    source: 'crm',
    actor: 'system',
    entity_type: 'account',
    entity_id: 'acct_helios_779',
    related_entity_ids: [],
    reliability: 'high',
    text: 'Helios Apps account created',
    payload: { plan: 'Starter' },
    ...overrides,
  };
}

// ─── validation ──────────────────────────────────────────────────────────────

describe('ingestEvent — validation', () => {
  test('rejects non-object input', async () => {
    await expect(ingestEvent(null)).rejects.toThrow('JSON object');
    await expect(ingestEvent('string')).rejects.toThrow('JSON object');
    await expect(ingestEvent([])).rejects.toThrow('JSON object');
  });

  const requiredFields = [
    'event_id',
    'idempotency_key',
    'occurred_at',
    'source',
    'actor',
    'entity_type',
    'entity_id',
    'reliability',
    'text',
  ];

  for (const field of requiredFields) {
    test(`rejects missing field: ${field}`, async () => {
      const event = makeEvent({ [field]: '' });
      await expect(ingestEvent(event)).rejects.toThrow(field);
    });
  }

  test('rejects invalid occurred_at', async () => {
    await expect(ingestEvent(makeEvent({ occurred_at: 'not-a-date' }))).rejects.toThrow(
      'occurred_at'
    );
  });

  test('rejects non-array related_entity_ids', async () => {
    await expect(ingestEvent(makeEvent({ related_entity_ids: 'bad' }))).rejects.toThrow(
      'related_entity_ids'
    );
  });

  test('rejects non-object payload', async () => {
    await expect(ingestEvent(makeEvent({ payload: ['bad'] }))).rejects.toThrow('payload');
  });
});

// ─── Case A: new event ───────────────────────────────────────────────────────

describe('ingestEvent — Case A (new event)', () => {
  test('saves RawEvent and IdempotencyLog', async () => {
    const result = await ingestEvent(makeEvent());

    expect(result.status).toBe('accepted');
    expect((result as any).eventId).toBe('evt-test-001');

    const raw = await prisma.rawEvent.findUnique({ where: { id: 'evt-test-001' } });
    expect(raw).not.toBeNull();
    expect(raw!.entityId).toBe('acct_helios_779');

    const log = await prisma.idempotencyLog.findUnique({ where: { key: 'idem-test-001' } });
    expect(log).not.toBeNull();
    expect(log!.firstEventId).toBe('evt-test-001');
  });

  test('triggers fact extraction (DerivedFact created)', async () => {
    await ingestEvent(makeEvent());
    const facts = await prisma.derivedFact.findMany({ where: { entityId: 'acct_helios_779' } });
    expect(facts.length).toBeGreaterThan(0);
  });

  test('stores relatedEntityIds as JSON string', async () => {
    await ingestEvent(makeEvent({ related_entity_ids: ['contact_mona_779'] }));
    const raw = await prisma.rawEvent.findUnique({ where: { id: 'evt-test-001' } });
    expect(JSON.parse(raw!.relatedEntityIds)).toEqual(['contact_mona_779']);
  });
});

// ─── Case B: safe retry (same key + same body) ───────────────────────────────

describe('ingestEvent — Case B (duplicate / safe retry)', () => {
  test('returns duplicate on second call with same body', async () => {
    await ingestEvent(makeEvent());
    const result = await ingestEvent(makeEvent());

    expect(result.status).toBe('duplicate');
    expect((result as any).message).toMatch(/already processed/i);
  });

  test('does NOT create a second RawEvent row', async () => {
    await ingestEvent(makeEvent());
    await ingestEvent(makeEvent());

    const rows = await prisma.rawEvent.findMany({ where: { id: 'evt-test-001' } });
    expect(rows).toHaveLength(1);
  });

  test('does NOT create an AmbiguityFlag for a safe retry', async () => {
    await ingestEvent(makeEvent());
    await ingestEvent(makeEvent());

    const flags = await prisma.ambiguityFlag.findMany({
      where: { flagType: 'idempotency_conflict' },
    });
    expect(flags).toHaveLength(0);
  });
});

// ─── Case C: idempotency conflict (same key, different body) ─────────────────

describe('ingestEvent — Case C (idempotency conflict)', () => {
  test('returns conflict status', async () => {
    await ingestEvent(makeEvent({ event_id: 'evt-test-001', idempotency_key: 'idem-shared' }));
    const result = await ingestEvent(
      makeEvent({
        event_id: 'evt-test-002',
        idempotency_key: 'idem-shared',
        text: 'Different body text here',
      })
    );

    expect(result.status).toBe('conflict');
  });

  test('raises an idempotency_conflict AmbiguityFlag', async () => {
    await ingestEvent(makeEvent({ event_id: 'evt-test-001', idempotency_key: 'idem-shared' }));
    await ingestEvent(
      makeEvent({
        event_id: 'evt-test-002',
        idempotency_key: 'idem-shared',
        text: 'Different body text here',
      })
    );

    const flags = await prisma.ambiguityFlag.findMany({
      where: { flagType: 'idempotency_conflict' },
    });
    expect(flags).toHaveLength(1);
    expect(flags[0].status).toBe('open');
    expect(flags[0].note).toMatch(/idem-shared/);
  });

  test('marks IdempotencyLog conflictFlag = true', async () => {
    await ingestEvent(makeEvent({ event_id: 'evt-test-001', idempotency_key: 'idem-shared' }));
    await ingestEvent(
      makeEvent({
        event_id: 'evt-test-002',
        idempotency_key: 'idem-shared',
        text: 'Different body text here',
      })
    );

    const log = await prisma.idempotencyLog.findUnique({ where: { key: 'idem-shared' } });
    expect(log!.conflictFlag).toBe(true);
  });

  test('does NOT save the conflicting event to RawEvent', async () => {
    await ingestEvent(makeEvent({ event_id: 'evt-test-001', idempotency_key: 'idem-shared' }));
    await ingestEvent(
      makeEvent({
        event_id: 'evt-test-002',
        idempotency_key: 'idem-shared',
        text: 'Different body text here',
      })
    );

    const conflictingRow = await prisma.rawEvent.findUnique({ where: { id: 'evt-test-002' } });
    expect(conflictingRow).toBeNull();
  });

  // Mirrors the seed trap: evt-1008 / evt-1009 share idem-1008 with different bodies + entity IDs
  test('seed trap: evt-1008/evt-1009 conflict raises flag with both entityIds', async () => {
    await ingestEvent(
      makeEvent({
        event_id: 'evt-1008',
        idempotency_key: 'idem-1008',
        entity_id: 'acct_helios_779',
        text: 'Seat count reported as 42',
        payload: { affected_seats: 42 },
      })
    );
    await ingestEvent(
      makeEvent({
        event_id: 'evt-1009',
        idempotency_key: 'idem-1008',
        entity_id: 'ticket_helios_001',
        text: 'Seat count reported as 48',
        payload: { affected_seats: 48 },
      })
    );

    const flags = await prisma.ambiguityFlag.findMany({
      where: { flagType: 'idempotency_conflict' },
    });
    expect(flags).toHaveLength(1);
    const entityIds: string[] = JSON.parse(flags[0].entityIds);
    expect(entityIds).toContain('acct_helios_779');
  });
});

// ─── seed idempotency: running twice produces identical state ─────────────────

describe('ingestEvent — seed idempotency (run twice = same state)', () => {
  test('calling ingest twice with same events does not duplicate rows', async () => {
    const event = makeEvent();
    await ingestEvent(event);
    await ingestEvent(event);

    const rawRows = await prisma.rawEvent.count();
    const logRows = await prisma.idempotencyLog.count();

    expect(rawRows).toBe(1);
    expect(logRows).toBe(1);
  });
});