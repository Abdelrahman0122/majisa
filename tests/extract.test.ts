import { extractFactsFromRawEvent } from "../src/extract/factExtractor";
import { resolveFact } from "../src/extract/conflictDetector";
import prisma from "../src/prisma";
import { RawEventCreateInput } from "../src/ingest/types";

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

async function saveRaw(raw: RawEventCreateInput) {
  return prisma.rawEvent.create({ data: raw });
}

function makeRaw(
  overrides: Partial<RawEventCreateInput> = {},
): RawEventCreateInput {
  return {
    id: "evt-x-001",
    idempotencyKey: "idem-x-001",
    bodyHash: "abc123",
    occurredAt: new Date("2024-03-01T10:00:00Z"),
    source: "crm",
    actor: "system",
    entityType: "account",
    entityId: "acct_helios_779",
    relatedEntityIds: "[]",
    reliability: "high",
    text: "",
    payload: "{}",
    ...overrides,
  };
}

// ─── factExtractor ────────────────────────────────────────────────────────────

describe("extractFactsFromRawEvent — payload field mapping", () => {
  test("extracts plan from payload", async () => {
    const raw = makeRaw({ payload: JSON.stringify({ plan: "Enterprise" }) });
    await saveRaw(raw);
    await extractFactsFromRawEvent(raw);

    const fact = await prisma.derivedFact.findFirst({
      where: { entityId: "acct_helios_779", attribute: "plan" },
    });
    expect(fact).not.toBeNull();
    expect(JSON.parse(fact!.value)).toBe("Enterprise");
  });

  test("extracts contact_preference from payload", async () => {
    const raw = makeRaw({
      entityType: "contact",
      entityId: "contact_mona_779",
      payload: JSON.stringify({ contact_preference: "email-only" }),
    });
    await saveRaw(raw);
    await extractFactsFromRawEvent(raw);

    const fact = await prisma.derivedFact.findFirst({
      where: { entityId: "contact_mona_779", attribute: "contact_preference" },
    });
    expect(fact).not.toBeNull();
    expect(JSON.parse(fact!.value)).toBe("email-only");
  });

  test("extracts phone from payload", async () => {
    const raw = makeRaw({
      entityType: "contact",
      entityId: "contact_mona_779",
      payload: JSON.stringify({ phone: "+20 10 5555 0142" }),
    });
    await saveRaw(raw);
    await extractFactsFromRawEvent(raw);

    const fact = await prisma.derivedFact.findFirst({
      where: { entityId: "contact_mona_779", attribute: "phone" },
    });
    expect(fact).not.toBeNull();
    expect(JSON.parse(fact!.value)).toBe("+20 10 5555 0142");
  });

  test("extracts affected_seats from payload", async () => {
    const raw = makeRaw({ payload: JSON.stringify({ affected_seats: 42 }) });
    await saveRaw(raw);
    await extractFactsFromRawEvent(raw);

    const fact = await prisma.derivedFact.findFirst({
      where: { entityId: "acct_helios_779", attribute: "affected_seats" },
    });
    expect(fact).not.toBeNull();
    expect(JSON.parse(fact!.value)).toBe(42);
  });

  test("handles empty payload without throwing", async () => {
    const raw = makeRaw({ payload: "{}" });
    await saveRaw(raw);
    await expect(extractFactsFromRawEvent(raw)).resolves.not.toThrow();
  });

  test("handles malformed payload without throwing", async () => {
    const raw = makeRaw({ payload: "not-json" });
    await saveRaw(raw);
    await expect(extractFactsFromRawEvent(raw)).resolves.not.toThrow();
  });

  test("links sourceEventIds on every derived fact", async () => {
    const raw = makeRaw({ payload: JSON.stringify({ plan: "Starter" }) });
    await saveRaw(raw);
    await extractFactsFromRawEvent(raw);

    const facts = await prisma.derivedFact.findMany({
      where: { entityId: "acct_helios_779" },
    });
    for (const fact of facts) {
      const ids: string[] = JSON.parse(fact.sourceEventIds);
      expect(ids).toContain("evt-x-001");
    }
  });
});

// ─── seed trap: old_fact flag → status = stale immediately ──────────────────

describe("extractFactsFromRawEvent — old_fact flag (evt-1018)", () => {
  test("fact is marked stale when old_fact = true in payload", async () => {
    const raw = makeRaw({
      id: "evt-1018",
      idempotencyKey: "idem-1018",
      payload: JSON.stringify({ no_training: true, old_fact: true }),
      reliability: "low",
      occurredAt: new Date("2023-06-01T08:00:00Z"),
    });
    await saveRaw(raw);
    await extractFactsFromRawEvent(raw);

    const facts = await prisma.derivedFact.findMany({
      where: { entityId: "acct_helios_779", entityType: "account" },
    });
    // All facts from this event should be stale
    for (const fact of facts) {
      expect(fact.status).toBe("stale");
    }
  });
});

// ─── conflictDetector ────────────────────────────────────────────────────────

describe("resolveFact — basic resolution", () => {
  test("creates active fact when none exists", async () => {
    const raw = makeRaw({ id: "evt-r-001", idempotencyKey: "idem-r-001" });
    await saveRaw(raw);
    await resolveFact(raw, "plan", "Starter");

    const fact = await prisma.derivedFact.findFirst({
      where: { entityId: "acct_helios_779", attribute: "plan" },
    });
    expect(fact!.status).toBe("active");
    expect(JSON.parse(fact!.value)).toBe("Starter");
  });

  test("is idempotent — same value twice does not create duplicate", async () => {
    const raw = makeRaw({ id: "evt-r-001", idempotencyKey: "idem-r-001" });
    await saveRaw(raw);
    await resolveFact(raw, "plan", "Starter");
    await resolveFact(raw, "plan", "Starter");

    const facts = await prisma.derivedFact.findMany({
      where: { entityId: "acct_helios_779", attribute: "plan" },
    });
    expect(facts).toHaveLength(1);
  });
});

// ─── seed trap: plan upgrade Starter → Enterprise ───────────────────────────

describe("resolveFact — contradiction (plan upgrade)", () => {
  test("new high-reliability fact contradicts old active fact", async () => {
    const raw1 = makeRaw({
      id: "evt-r-001",
      idempotencyKey: "idem-r-001",
      occurredAt: new Date("2024-03-01T09:00:00Z"),
    });
    const raw2 = makeRaw({
      id: "evt-r-002",
      idempotencyKey: "idem-r-002",
      occurredAt: new Date("2024-03-15T10:00:00Z"),
    }); // 14 days later
    await saveRaw(raw1);
    await saveRaw(raw2);

    await resolveFact(raw1, "plan", "Starter");
    await resolveFact(raw2, "plan", "Enterprise");

    const starter = await prisma.derivedFact.findFirst({
      where: {
        entityId: "acct_helios_779",
        attribute: "plan",
        value: '"Starter"',
      },
    });
    const enterprise = await prisma.derivedFact.findFirst({
      where: {
        entityId: "acct_helios_779",
        attribute: "plan",
        value: '"Enterprise"',
      },
    });

    expect(starter!.status).toBe("contradicted");
    expect(enterprise!.status).toBe("active");
    expect(starter!.contradictedById).toBe(enterprise!.id);
  });
});

// ─── seed trap: contact_preference newer wins ────────────────────────────────

describe("resolveFact — contact_preference (newer wins)", () => {
  test("later fact supersedes older one", async () => {
    const raw1 = makeRaw({
      id: "evt-r-003",
      idempotencyKey: "idem-r-003",
      entityType: "contact",
      entityId: "contact_mona_779",
      occurredAt: new Date("2024-02-01T08:00:00Z"),
    });
    const raw2 = makeRaw({
      id: "evt-r-004",
      idempotencyKey: "idem-r-004",
      entityType: "contact",
      entityId: "contact_mona_779",
      occurredAt: new Date("2024-05-20T11:00:00Z"),
    });
    await saveRaw(raw1);
    await saveRaw(raw2);

    await resolveFact(raw1, "contact_preference", "WhatsApp");
    await resolveFact(raw2, "contact_preference", "email-only");

    const active = await prisma.derivedFact.findFirst({
      where: {
        entityId: "contact_mona_779",
        attribute: "contact_preference",
        status: "active",
      },
    });
    expect(JSON.parse(active!.value)).toBe("email-only");
  });
});

// ─── ambiguity: lower-reliability new fact ───────────────────────────────────

describe("resolveFact — ambiguity (lower reliability loses)", () => {
  test("lower-reliability new fact is marked ambiguous, not active", async () => {
    const rawHigh = makeRaw({
      id: "evt-r-005",
      idempotencyKey: "idem-r-005",
      reliability: "high",
      occurredAt: new Date("2024-03-01T00:00:00Z"),
    });
    const rawLow = makeRaw({
      id: "evt-r-006",
      idempotencyKey: "idem-r-006",
      reliability: "low",
      occurredAt: new Date("2024-03-10T00:00:00Z"),
    }); // 9 days later
    await saveRaw(rawHigh);
    await saveRaw(rawLow);

    await resolveFact(rawHigh, "plan", "Enterprise");
    await resolveFact(rawLow, "plan", "Basic");

    const lowFact = await prisma.derivedFact.findFirst({
      where: {
        entityId: "acct_helios_779",
        attribute: "plan",
        value: '"Basic"',
      },
    });
    expect(lowFact!.status).toBe("ambiguous");

    // Original high-reliability fact remains active
    const highFact = await prisma.derivedFact.findFirst({
      where: {
        entityId: "acct_helios_779",
        attribute: "plan",
        value: '"Enterprise"',
      },
    });
    expect(highFact!.status).toBe("active");
  });

  test("ambiguous fact raises a possible_duplicate AmbiguityFlag", async () => {
    const rawHigh = makeRaw({
      id: "evt-r-007",
      idempotencyKey: "idem-r-007",
      reliability: "high",
      occurredAt: new Date("2024-03-01T00:00:00Z"),
    });
    const rawLow = makeRaw({
      id: "evt-r-008",
      idempotencyKey: "idem-r-008",
      reliability: "low",
      occurredAt: new Date("2024-03-10T00:00:00Z"),
    }); // 9 days later
    await saveRaw(rawHigh);
    await saveRaw(rawLow);

    await resolveFact(rawHigh, "plan", "Enterprise");
    await resolveFact(rawLow, "plan", "Basic");

    const flags = await prisma.ambiguityFlag.findMany({
      where: { flagType: "possible_duplicate" },
    });
    expect(flags.length).toBeGreaterThan(0);
  });
});

// ─── staleness: > 30 day gap ─────────────────────────────────────────────────

describe("resolveFact — staleness (>30 day gap)", () => {
  test("marks old active fact as stale when new fact is >30 days later", async () => {
    const rawOld = makeRaw({
      id: "evt-r-009",
      idempotencyKey: "idem-r-009",
      occurredAt: new Date("2024-01-01T00:00:00Z"),
    });
    const rawNew = makeRaw({
      id: "evt-r-010",
      idempotencyKey: "idem-r-010",
      occurredAt: new Date("2024-03-01T00:00:00Z"),
    }); // 60 days later
    await saveRaw(rawOld);
    await saveRaw(rawNew);

    await resolveFact(rawOld, "plan", "Starter");
    await resolveFact(rawNew, "plan", "Enterprise");

    const oldFact = await prisma.derivedFact.findFirst({
      where: {
        entityId: "acct_helios_779",
        attribute: "plan",
        value: '"Starter"',
      },
    });
    expect(["stale", "contradicted"]).toContain(oldFact!.status);
  });
});

// ─── policy scope isolation ───────────────────────────────────────────────────

describe("resolveFact — policy scope isolation", () => {
  test("Nova Clinic facts are scoped to acct_nova_779, not acct_helios_779", async () => {
    const novaRaw = makeRaw({
      id: "evt-nova-001",
      idempotencyKey: "idem-nova-001",
      entityType: "policy",
      entityId: "policy_nova_779_privacy",
      relatedEntityIds: JSON.stringify(["acct_nova_779"]),
      payload: JSON.stringify({ plan: "GDPR-compliant" }),
    });
    await saveRaw(novaRaw);
    await resolveFact(novaRaw, "plan", "GDPR-compliant");

    const heliosFacts = await prisma.derivedFact.findMany({
      where: { entityId: "acct_helios_779" },
    });
    const leaked = heliosFacts.some(
      (f) => JSON.parse(f.value) === "GDPR-compliant",
    );
    expect(leaked).toBe(false);
  });
});
