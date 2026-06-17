# Project Handoff: Support Memory Reliability Layer

> This document is a complete handoff summary. An engineer or AI model reading this
> should be able to continue implementation from Step 2 onward without needing any
> prior conversation context.

---

## 1. Project Goal

### What This Builds

A local REST API service that ingests raw support events (from CRM, contracts, chat,
email, agent notes, and system logs), derives structured facts from them, and answers
questions like:

- "What should a support rep know before calling Helios Apps?"
- "Why does the system believe Helios is on Enterprise Support?"
- "Which facts are contradicted, stale, or unsafe to use without review?"

### The Business Problem It Solves

Aster Support's account managers have no reliable way to know the current state of a
customer before a call. Evidence is scattered across multiple systems. Facts change over
time (plans upgrade, contacts change preferences, seat counts get corrected). Some facts
contradict each other. Some contacts may be the same person under different names.

This service provides a single, traceable memory layer that:
- Preserves everything that arrived as immutable raw events
- Derives the best current belief per fact, with evidence
- Surfaces conflicts and ambiguities instead of hiding them
- Gives reps a compact, trustworthy briefing before customer contact

---

## 2. Current Decisions

### Stack

| Technology | Version | Reason |
|---|---|---|
| Node.js | 20+ | Familiar runtime, strong TypeScript support |
| Express.js | 4.x | Minimal, well-understood HTTP layer — no framework overhead |
| TypeScript | 5.x | Type safety across the pipeline, especially for event/fact shapes |
| Prisma | 5.x | Clean schema-first ORM, excellent SQLite support, type-safe queries |
| SQLite | — | Zero infrastructure — reviewer clones repo and runs immediately |

### Why SQLite Over Postgres

This is an assessment deliverable, not a production deployment. SQLite means:
- No Docker, no running database server, no connection strings to configure
- `npm run db:migrate && npm run seed` is the entire setup
- The schema is Postgres-compatible — switching providers later requires only changing
  `datasource.provider` and converting JSON-string array fields to native `String[]`

---

## 3. Current Architecture

The system is a four-layer pipeline. Each layer has a single responsibility and clean
boundaries with the layer above and below it.

```
POST /events
     │
     ▼
┌─────────────────────┐
│   INGEST LAYER      │  Validate, hash, idempotency-check, save RawEvent
└─────────────────────┘
     │
     ▼
┌─────────────────────┐
│   EXTRACT LAYER     │  Derive DerivedFacts, detect conflicts/staleness/ambiguity
└─────────────────────┘
     │
     ▼
┌─────────────────────┐
│   MEMORY LAYER      │  Entity-scoped fact reads, snapshot assembly
└─────────────────────┘
     │
     ▼
┌─────────────────────┐
│   API LAYER         │  /context  /explain  /flags
└─────────────────────┘
```

### Layer Responsibilities

**Ingest layer** (`src/ingest/`)
Receives raw events via `POST /events`. Validates shape, computes a `bodyHash`, runs the
idempotency guard, and writes to `RawEvent`. Triggers fact extraction after a successful
save. Returns counts of saved / skipped / conflicted events.

**Extract layer** (`src/extract/`)
Runs after each ingest. Parses payload fields into structured `DerivedFact` records.
Calls conflict detector before saving each fact. Handles contradictions, staleness,
ambiguity, identity overlaps, and shared-phone detection.

**Memory layer** (`src/memory/`)
Reads `DerivedFact` records scoped to a given entity. Resolves related entities
(e.g. a Helios account context also pulls its tickets and contacts). Returns a
structured snapshot used by the API layer.

**API layer** (`src/api/`)
Three endpoints. No business logic — delegates entirely to the memory layer and formats
the response. Surfaces warnings for any non-active facts.

---

## 4. Current Database Design

### Model: `RawEvent`

**Purpose:** Immutable record of every event the system has ever received. Never updated
after insert. The audit log and evidence base for all derived facts.

**Important fields:**

| Field | Type | Notes |
|---|---|---|
| `id` | String PK | The `event_id` from the source system |
| `idempotencyKey` | String | Used by the idempotency guard |
| `bodyHash` | String | sha256(text + payload) — detects body-changed retries |
| `occurredAt` | DateTime | When the event happened in the real world |
| `source` | String | crm \| contract \| chat \| email \| agent_note \| system |
| `entityType` | String | account \| contact \| ticket \| policy |
| `entityId` | String | The entity this event describes |
| `relatedEntityIds` | String | JSON-encoded string[] — other entities this event touches |
| `reliability` | String | high \| medium \| low — from the source system |
| `text` | String | Free-text description |
| `payload` | String | JSON-encoded structured fields |

**Relationships:** Has many `DerivedFact` records via `sourceEvents`.

**Indexed on:** `entityId`, `idempotencyKey`

---

### Model: `DerivedFact`

**Purpose:** A single structured claim about one attribute of one entity, derived from
one or more raw events. Multiple facts can exist for the same `(entityId, attribute)`
pair — they form a resolution chain linked by `contradictedById`.

**Important fields:**

| Field | Type | Notes |
|---|---|---|
| `id` | String PK | cuid() |
| `entityType` | String | Mirrors the source event's entityType |
| `entityId` | String | The entity this fact describes |
| `attribute` | String | e.g. "plan", "contact_preference", "affected_seats" |
| `value` | String | JSON-encoded — preserves type flexibility |
| `reliability` | String | Inherited from the source event |
| `validFrom` | DateTime | The source event's `occurredAt` — not the ingest time |
| `status` | String | active \| contradicted \| stale \| ambiguous \| flagged |
| `confidence` | String | high \| medium \| low — computed during resolution |
| `sourceEventIds` | String | JSON-encoded string[] of RawEvent IDs |
| `contradictedById` | String? | FK to the fact that superseded this one |

**Relationships:**
- Self-referential contradiction chain via `contradictedBy` / `contradicts`
- Many-to-many with `RawEvent` via `sourceEvents`

**Indexed on:** `(entityId, attribute)`, `status`

**Resolution precedence:**
1. Higher `reliability` wins over lower
2. Among equal reliability, later `validFrom` wins
3. If new fact has *lower* reliability than existing → mark new as `ambiguous`,
   do not auto-overwrite
4. Payload field `old_fact: true` → immediately mark as `stale` on insert

---

### Model: `IdempotencyLog`

**Purpose:** Tracks which idempotency keys have been processed and whether any caused a
body-hash conflict. Enables deterministic deduplication without scanning `RawEvent`.

**Important fields:**

| Field | Type | Notes |
|---|---|---|
| `key` | String PK | The `idempotencyKey` from the event |
| `firstEventId` | String | The event ID that was first accepted under this key |
| `bodyHash` | String | The body hash of the first accepted event |
| `conflictFlag` | Boolean | True if a later event used the same key with a different body |
| `conflictNote` | String? | Human-readable description of the conflict |

**Three cases at ingest time:**
- **Case A** — key not seen: allow insert, record key + bodyHash
- **Case B** — key seen, bodyHash matches: safe retry, return SKIP signal
- **Case C** — key seen, bodyHash differs: raise `AmbiguityFlag`, return CONFLICT signal,
  skip fact extraction until human reviews

**Seed data trap this handles:** `evt-1008` and `evt-1009` share idempotency key
`idem-1008` but have different bodies and different entity IDs. Case C must fire.

---

### Model: `AmbiguityFlag`

**Purpose:** A first-class human-review queue. Raised whenever the system detects
something it cannot safely resolve automatically. Decoupled from `DerivedFact` status
so the flag lifecycle is independent.

**Important fields:**

| Field | Type | Notes |
|---|---|---|
| `id` | String PK | cuid() |
| `flagType` | String | identity_overlap \| shared_phone_cross_account \| idempotency_conflict \| possible_duplicate |
| `entityIds` | String | JSON-encoded string[] of all affected entity IDs |
| `sourceEventIds` | String | JSON-encoded string[] of evidence event IDs |
| `note` | String | Plain-English description for the reviewer |
| `status` | String | open \| resolved \| dismissed (default: open) |

**Flags raised by the seed data:**
- `identity_overlap` — "Mona Salem" (evt-1004) vs "M. Salem" (evt-1005) on same ticket
- `possible_duplicate` — `contact_mona_779` and `contact_m_salem_779` share a phone (evt-1014)
- `shared_phone_cross_account` — phone `+20 10 5555 0142` appears on both Helios (evt-1014)
  and Nova Clinic (evt-1015) contacts
- `idempotency_conflict` — `evt-1008` and `evt-1009` share `idem-1008` with different bodies

---

## 5. Important Architecture Decisions Already Made

These decisions are final. Do not reverse them during implementation.

**Events are immutable.**
`RawEvent` records are never updated or deleted after insert. All correction happens
at the `DerivedFact` level. This is the audit guarantee.

**Facts are derived from events, not from other facts.**
`DerivedFact` always cites at least one `RawEvent` in `sourceEventIds`. A fact with no
source event is invalid. No fact is computed from another fact.

**Every fact must preserve evidence links.**
`sourceEventIds` is a required field on `DerivedFact`. The explain endpoint must be
able to hydrate the full source event for any fact it returns.

**Conflicts are not deleted, they are chained.**
When a fact is superseded, its `status` changes to `contradicted` or `stale` and it
receives a `contradictedById` pointer. The old fact is never deleted. The contradiction
chain is traversable in both directions.

**Duplicate retries must be idempotent.**
Running `npm run seed` twice must produce identical database state. Case B (same key,
same body) is a normal operating condition, not an error.

**Ambiguous identities require human review.**
The system never auto-merges contacts or entities. It raises an `AmbiguityFlag` and
stops. The `/flags` endpoint is the review interface.

**Policy scope must not leak.**
Nova Clinic's data processing policy (`policy_nova_779_privacy`) must never appear in
a context response for `acct_helios_779` or `acct_delta_779`. Entity scope is enforced
by `entityId` on every fact.

---

## 6. Known Limitations and Tradeoffs

| Limitation | Impact | Future fix |
|---|---|---|
| SQLite instead of Postgres | No native arrays, no `SELECT FOR UPDATE` for concurrent idempotency checks | Change `provider` in schema.prisma, convert JSON string fields to `String[]` |
| JSON strings instead of native arrays | `relatedEntityIds`, `sourceEventIds`, `entityIds` require `JSON.parse()` at read time | Native array columns in Postgres |
| Contradiction chain is linear | One fact can only point to one predecessor. Cannot model two simultaneous conflicting facts both contradicting an original | Add a junction table `FactContradiction(factId, contradictedFactId)` |
| No LLM extraction | Facts are extracted from structured `payload` fields only. Free-text signals in `text` are largely ignored | Add an optional LLM extraction pass with confidence scoring |
| No background queue | Fact extraction runs synchronously after ingest. Slow on large batches | Add Bull/BullMQ worker queue |
| No `FactSource` junction table | Fact-to-event links are stored as a JSON array on `DerivedFact`. Cannot efficiently query "all facts derived from event X" | Add explicit `FactSource(factId, eventId)` junction table |
| `relatedEntityIds` not on `DerivedFact` | Finding facts that reference an entity as a *related* entity requires going back through `RawEvent` | Mirror `relatedEntityIds` onto `DerivedFact` during extraction |

---

## 7. Current Folder Structure

```
memory-service/
├── prisma/
│   └── schema.prisma            ✓ Complete — 4 models defined
├── sample-outputs/
│   ├── helios-context.json      (empty — populated after Step 5)
│   └── explain-fact.json        (empty — populated after Step 5)
├── scripts/
│   └── seed.ts                  (placeholder — implemented in Step 2)
├── seed/
│   └── events.json              (empty — 20 seed events added in Step 2)
├── src/
│   ├── server.ts                (placeholder — implemented in Step 2)
│   ├── routes.ts                (placeholder — implemented in Step 2)
│   ├── api/
│   │   ├── context.ts           (placeholder — implemented in Step 5)
│   │   ├── explain.ts           (placeholder — implemented in Step 5)
│   │   └── flags.ts             (placeholder — implemented in Step 5)
│   ├── extract/
│   │   ├── factExtractor.ts     (placeholder — implemented in Step 4)
│   │   └── conflictDetector.ts  (placeholder — implemented in Step 4)
│   ├── ingest/
│   │   ├── ingestEvents.ts      (placeholder — implemented in Step 3)
│   │   └── idempotency.ts       (placeholder — implemented in Step 3)
│   ├── memory/
│   │   └── entityMemory.ts      (placeholder — implemented in Step 5)
│   └── middleware/
│       └── index.ts             (placeholder — implemented in Step 2)
├── tests/
│   ├── ingest.test.ts           (placeholder — implemented in Step 5)
│   ├── extract.test.ts          (placeholder — implemented in Step 5)
│   └── context.test.ts          (placeholder — implemented in Step 5)
├── .env.example                 ✓ Complete
├── .gitignore                   ✓ Complete
├── package.json                 ✓ Complete
├── tsconfig.json                ✓ Complete
├── PROJECT_HANDOFF.md           ✓ This file
├── README.md                    (to be written last)
├── ARCHITECTURE.md              (to be written last)
├── DAILY_UPDATE.md              (to be written last)
└── NEXT.md                      (to be written last)
```

---

## 8. Implementation Plan

### Step 2 — Project Foundation
- `npm install` all dependencies from `package.json`
- Copy `.env.example` to `.env`
- Run `npx prisma migrate dev --name init` to create the SQLite database
- Run `npx prisma generate` to generate the Prisma client
- Implement `src/server.ts` — Express app setup, middleware registration, port binding
- Implement `src/routes.ts` — mount all route handlers
- Implement `src/middleware/index.ts` — request logger and error handler
- Add the 20 seed events to `seed/events.json`
- Implement `scripts/seed.ts` — reads events.json and calls the ingest service

### Step 3 — Ingest Pipeline
- Implement `src/ingest/idempotency.ts`:
  - `checkIdempotency(key, bodyHash)` → returns `ALLOW | SKIP | CONFLICT`
  - On CONFLICT, creates an `AmbiguityFlag` record
- Implement `src/ingest/ingestEvents.ts`:
  - Validates incoming event shape
  - Computes `bodyHash = sha256(text + JSON.stringify(payload))`
  - Calls idempotency guard
  - Saves to `RawEvent` on ALLOW
  - Triggers fact extraction
  - Returns `{ saved, skipped, conflicted }` summary

### Step 4 — Fact Extraction and Conflict Detection
- Implement `src/extract/factExtractor.ts`:
  - `extractFacts(event: RawEvent)` → `DerivedFact[]`
  - Attribute map: `plan`, `contact_preference`, `affected_seats`, `priority`,
    `status`, `phone`, `p1_response_hours`, `no_training`, `root_cause`
  - Check `payload.old_fact === true` → set status to `stale` immediately
- Implement `src/extract/conflictDetector.ts`:
  - `detectConflicts(newFact, existingFacts)` → updates statuses and creates flags
  - Contradiction rule: same `(entityId, attribute)`, different value
  - Staleness rule: `validFrom` gap > 30 days between old and new fact
  - Ambiguity rule: new fact reliability lower than existing active fact
  - Identity overlap: fuzzy name match on same ticket's actor fields
  - Shared phone: same phone number across contacts in different accounts

### Step 5 — API, Memory Layer, and Tests
- Implement `src/memory/entityMemory.ts`:
  - `getMemorySnapshot(entityId)` → active facts + warnings + open flags
  - Resolves related entities for account-level context
- Implement `src/api/context.ts` — formats snapshot as a rep briefing
- Implement `src/api/explain.ts` — hydrates source events, builds belief sentence,
  returns contradiction chain
- Implement `src/api/flags.ts` — returns open `AmbiguityFlag` records for an entity
- Write tests in `tests/ingest.test.ts`, `tests/extract.test.ts`, `tests/context.test.ts`
- Generate `sample-outputs/helios-context.json` and `sample-outputs/explain-fact.json`
- Write `README.md`, `ARCHITECTURE.md`, `DAILY_UPDATE.md`, `NEXT.md`

---

## 9. Rules for Future Implementation

**Keep it simple.**
This is a 3-hour assessment. A focused, working, well-tested slice is worth more than a
large unfinished system. Do not add abstractions that are not required by the current step.

**No over-engineering.**
No dependency injection containers. No event bus. No repository pattern on top of Prisma.
Prisma is already the data layer — call it directly from service functions.

**Follow MVC / service separation.**
- Routes: URL mapping only
- Controllers (`src/api/`): parse request, call service, format response
- Services (`src/ingest/`, `src/extract/`, `src/memory/`): all business logic
- No business logic in routes or middleware

**Always preserve evidence links.**
Every `DerivedFact` written must have at least one entry in `sourceEventIds`. If you
cannot link a fact to a source event, do not write it.

**Prefer deterministic logic.**
Fact extraction is rule-based (payload field mapping). Do not add an LLM API call unless
explicitly asked. Deterministic extraction is testable, fast, and has no hallucination risk.

**Surface uncertainty, do not hide it.**
If two facts conflict, both must be visible in the API response. If an identity is
ambiguous, raise a flag. Never silently pick a winner when the data is unclear.

**Idempotency is not optional.**
`npm run seed` run twice must produce identical state. Tests must be able to reset and
re-seed the database. Every ingest path goes through the idempotency guard.

**Test the planted traps.**
The seed data contains specific edge cases that must be tested explicitly:
- `evt-1008` / `evt-1009` idempotency key conflict
- `affected_seats` contradiction (42 vs 48)
- `plan` upgrade (Starter → Enterprise, lower reliability loses)
- `contact_preference` change (WhatsApp → email-only, newer wins)
- `evt-1018` stale note (old_fact flag)
- Nova policy scope isolation (must not appear in Helios context)
- Mona Salem / M. Salem identity overlap
- Cross-account shared phone number