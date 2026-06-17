# Support Memory Reliability Layer

A local REST API that ingests raw support events, derives structured facts, detects
conflicts and ambiguities, and returns compact, evidence-linked context for support reps
before customer calls.

Built as a take-home assessment for Aster Support.

---

## What It Does

**Before this system:** A rep calling Helios Apps has to check the CRM, read recent
emails, skim agent notes, and hope nothing important was missed.

**After this system:** One API call returns:

```
GET /context/acct_helios_779
```

```json
{
  "entity": "Helios Apps (acct_helios_779)",
  "briefing": {
    "plan": "Enterprise Support (upgraded 2026-04-02, signed contract)",
    "sla": "P1 response within 2 hours. Phone escalation included.",
    "primary_contact": "Mona Salem — email only unless P1 outage (changed 2026-04-06)",
    "open_tickets": [],
    "last_incident": "ticket_h_779_p1 — resolved 2026-04-10, root cause: cache invalidation",
    "key_preference": "Finance dashboard uptime is the account's top priority"
  },
  "warnings": [
    "STALE: Old note (evt-1018) references Starter plan — superseded by contract",
    "CONTRADICTION: affected_seats was reported as 42 (evt-1006), corrected to 48 (evt-1007)"
  ],
  "open_flags": [
    "IDENTITY OVERLAP: 'Mona Salem' and 'M. Salem' on same ticket — not auto-merged",
    "POSSIBLE DUPLICATE: contact_mona_779 and contact_m_salem_779 share phone +20 10 5555 0142"
  ]
}
```

---

## Setup

### Requirements

- Node.js 20+
- npm 9+

### Install

```bash
git clone <repo-url>
cd memory-service
npm install
```

### Configure

```bash
cp .env.example .env
```

`.env` defaults are ready to use as-is:

```
DATABASE_URL="file:./dev.db"
PORT=3000
NODE_ENV=development
```

### Database

```bash
npm run db:migrate     # creates dev.db and runs the schema migration
npm run db:generate    # generates the Prisma client
```

### Seed

```bash
npm run seed
```

Seeds all 20 events from `seed/events.json`. Safe to run multiple times — the
idempotency guard ensures duplicate runs produce identical state.

Expected output:

```
Seeding 20 events...
✓ saved    18 events
~ skipped   1 event  (safe retry: idem-1008 / evt-1008 already exists)
✗ flagged   1 event  (idempotency conflict: idem-1008 reused with different body — evt-1009)

Ambiguity flags raised:
  • identity_overlap         — Mona Salem / M. Salem on ticket_h_779_p1
  • possible_duplicate       — contact_mona_779 / contact_m_salem_779 share phone
  • shared_phone_cross_account — +20 10 5555 0142 appears on Helios and Nova Clinic contacts
  • idempotency_conflict     — idem-1008 reused with different body (evt-1008 vs evt-1009)

Seed complete.
```

### Start

```bash
npm run dev      # development with auto-reload
npm start        # production (requires npm run build first)
```

---

## API Reference

### `POST /events`

Ingest one or more events. Accepts an array.

```bash
curl -X POST http://localhost:3000/events \
  -H "Content-Type: application/json" \
  -d '[{ "event_id": "evt-1001", "idempotency_key": "idem-1001", ... }]'
```

Response:

```json
{
  "saved": 1,
  "skipped": 0,
  "conflicted": 0,
  "results": [
    { "event_id": "evt-1001", "status": "saved" }
  ]
}
```

---

### `GET /context/:entityId`

Returns a compact rep briefing for an account, contact, or ticket.

```bash
curl http://localhost:3000/context/acct_helios_779
curl http://localhost:3000/context/acct_nova_779
curl http://localhost:3000/context/ticket_h_779_p1
```

Includes: active facts, open tickets, contact preferences, warnings for
contradicted/stale facts, open ambiguity flags.

---

### `GET /explain/:factId`

Returns the full evidence chain behind a single derived fact.

```bash
curl http://localhost:3000/explain/<factId>
```

Returns: the fact, the source events that support it, the belief sentence, any facts
it superseded, and any ambiguity flags on the entity.

---

### `GET /flags/:entityId`

Returns all ambiguity flags for an entity, grouped by type.

```bash
curl http://localhost:3000/flags/acct_helios_779
curl http://localhost:3000/flags/acct_nova_779?status=open
```

---

## Run Tests

```bash
npm test
```

Tests cover:
- Ingest happy path, safe retry (Case B), body conflict (Case C)
- Fact extraction from payload fields
- Contradiction detection (affected_seats 42 → 48)
- Plan upgrade resolution (Starter → Enterprise, contract wins)
- Staleness detection (evt-1018 old_fact flag)
- Nova Clinic policy scope isolation (must not appear in Helios context)
- Identity overlap and shared phone flag generation

---

## Design Summary

The system is a four-layer pipeline:

```
POST /events → [Ingest] → [Extract] → [Memory] → GET /context|explain|flags
```

**Ingest** validates events, computes a body hash, runs an idempotency guard, and
writes to the append-only `RawEvent` table.

**Extract** derives structured `DerivedFact` records from event payloads. Every fact
is linked back to its source event IDs. A conflict detector runs before each fact is
saved to handle contradictions, staleness, and ambiguity.

**Memory** reads facts scoped to one entity, resolves related entities (tickets and
contacts linked to an account), and assembles a snapshot used by the API layer.

**API** formats the snapshot into a rep briefing (`/context`), a full evidence chain
(`/explain`), or a human-review queue (`/flags`).

See `ARCHITECTURE.md` for a full design walkthrough.

---

## Key Tradeoffs

| Decision | Reason | Production alternative |
|---|---|---|
| SQLite | Zero infrastructure — `git clone` and run | Postgres — change one line in `schema.prisma` |
| Rule-based fact extraction | Deterministic, testable, no hallucination risk | Add LLM pass for unstructured text with confidence scores |
| Synchronous extraction | Simple, fits assessment scope | Bull/BullMQ background queue |
| JSON strings for arrays | SQLite has no native array type | Native `String[]` in Postgres |
| Linear contradiction chain | Sufficient for seed data patterns | Junction table for many-to-many conflicts |

---

## Sample Outputs

See `sample-outputs/` for pre-generated examples:

- `helios-context.json` — full context response for `acct_helios_779`
- `explain-fact.json` — explain response for the Helios plan fact