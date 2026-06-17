# Architecture: Support Memory Reliability Layer

---

## Problem Statement

Aster Support's account managers operate across multiple disconnected systems: a CRM,
a contract importer, email, live chat, and internal agent notes. Each system emits events
independently. Facts change over time. Some facts conflict. Some contacts appear under
multiple names. Some retries arrive with the same key but a different body.

The memory layer exists to answer one question reliably: *what is the best current
belief about this entity, and what evidence supports it?*

---

## System Overview

```
                         ┌──────────────────────────────────┐
                         │           POST /events            │
                         └────────────────┬─────────────────┘
                                          │
                              ┌───────────▼───────────┐
                              │     INGEST LAYER       │
                              │  • Validate shape      │
                              │  • Compute body hash   │
                              │  • Idempotency guard   │
                              │  • Write RawEvent      │
                              └───────────┬───────────┘
                                          │ triggers
                              ┌───────────▼───────────┐
                              │     EXTRACT LAYER      │
                              │  • Parse payload       │
                              │  • Derive facts        │
                              │  • Detect conflicts    │
                              │  • Write DerivedFact   │
                              │  • Raise AmbiguityFlag │
                              └───────────┬───────────┘
                                          │
                              ┌───────────▼───────────┐
                              │     MEMORY LAYER       │
                              │  • Scope by entity     │
                              │  • Resolve related     │
                              │  • Assemble snapshot   │
                              └───────────┬───────────┘
                                          │
               ┌──────────────────────────┼──────────────────────┐
               │                          │                       │
   ┌───────────▼──────────┐  ┌────────────▼──────────┐  ┌───────▼──────────────┐
   │   GET /context/:id   │  │  GET /explain/:factId  │  │  GET /flags/:id      │
   │   Rep briefing       │  │  Evidence chain        │  │  Human review queue  │
   └──────────────────────┘  └───────────────────────┘  └──────────────────────┘
```

---

## Data Model

### `RawEvent` — The Immutable Record

Every event that enters the system is stored exactly once and never updated. This is the
foundation of all traceability. If a fact is wrong, you can always trace back to the
raw event that produced it and understand why.

```
RawEvent
├── id               (event_id from source — natural PK)
├── idempotencyKey   (for duplicate detection)
├── bodyHash         (sha256 of text + payload — detects body-changed retries)
├── occurredAt       (when it happened — not when we received it)
├── source           (crm | contract | chat | email | agent_note | system)
├── actor            (who produced this event)
├── entityType       (account | contact | ticket | policy)
├── entityId         (the primary entity this event describes)
├── relatedEntityIds (JSON string[] — other entities this event touches)
├── reliability      (high | medium | low — from the source system)
├── text             (free-text description)
└── payload          (JSON string — structured fields)
```

**Key constraint:** `RawEvent` has no `updatedAt`. There is no update path. The Prisma
schema intentionally has no `@@update` operation defined for this model.

---

### `DerivedFact` — The Structured Belief

A single claim about one attribute of one entity. Multiple facts can exist for the same
`(entityId, attribute)` pair — only one is `active` at a time. The others are
`contradicted`, `stale`, or `ambiguous`, and they remain in the table permanently.

```
DerivedFact
├── id               (cuid)
├── entityType
├── entityId
├── attribute        ("plan", "contact_preference", "affected_seats", etc.)
├── value            (JSON string — typed at read time)
├── reliability      (inherited from source event)
├── validFrom        (source event's occurredAt — not ingest time)
├── status           (active | contradicted | stale | ambiguous | flagged)
├── confidence       (high | medium | low — computed during resolution)
├── sourceEventIds   (JSON string[] — which raw events support this fact)
└── contradictedById (FK → the fact that superseded this one, nullable)
```

**The contradiction chain:** When fact B supersedes fact A:
- A: `status = "contradicted"`, `contradictedById = B.id`
- B: `status = "active"`, `contradictedById = null`

The chain is traversable in both directions via the `contradicts` / `contradictedBy`
Prisma relations.

---

### `IdempotencyLog` — The Deduplication Guard

One row per unique idempotency key. The body hash is stored alongside the key so the
system can distinguish a safe retry (same key, same hash) from a body conflict (same
key, different hash).

```
IdempotencyLog
├── key           (idempotency key — PK)
├── firstEventId  (the event that was accepted first under this key)
├── bodyHash      (sha256 of the first accepted event's text + payload)
├── conflictFlag  (true if a later event reused the key with a different body)
└── conflictNote  (plain-English description of the conflict)
```

**Three cases on every ingest:**

| Case | Condition | Action |
|---|---|---|
| A | Key not seen | Insert RawEvent, record in IdempotencyLog, run extractor |
| B | Key seen, hash matches | Skip — safe retry. No write, no extraction. |
| C | Key seen, hash differs | Insert RawEvent with conflict note, raise AmbiguityFlag, skip extraction |

**Seed data trap:** `evt-1008` and `evt-1009` both carry `idempotency_key: "idem-1008"`.
evt-1008 is a chat event about `ticket_h_779_p1`. evt-1009 is a system event about
`ticket_h_779_billing` with a different payload. Case C fires — both events are
preserved, a flag is raised, and extraction is blocked until human review.

---

### `AmbiguityFlag` — The Human Review Queue

Everything the system cannot safely resolve automatically lands here. This is a
first-class table, not a status field on `DerivedFact`, because the flag lifecycle
(open → resolved → dismissed) is independent of the fact lifecycle.

```
AmbiguityFlag
├── id             (cuid)
├── flagType       (identity_overlap | shared_phone_cross_account |
│                   idempotency_conflict | possible_duplicate)
├── entityIds      (JSON string[] — affected entity IDs)
├── sourceEventIds (JSON string[] — evidence event IDs)
├── note           (plain-English description for the reviewer)
└── status         (open | resolved | dismissed)
```

**Flags raised by the seed data:**

| Flag | Evidence | Note |
|---|---|---|
| `identity_overlap` | evt-1004, evt-1005 | "Mona Salem" and "M. Salem" on same ticket — possibly the same person |
| `possible_duplicate` | evt-1002, evt-1014 | contact_mona_779 and contact_m_salem_779 share phone +20 10 5555 0142 |
| `shared_phone_cross_account` | evt-1014, evt-1015 | Same phone appears on Helios contact and Nova Clinic contact |
| `idempotency_conflict` | evt-1008, evt-1009 | idem-1008 reused with different body and different entity |

---

## Fact Resolution Strategy

When a new fact arrives for an `(entityId, attribute)` pair that already has an active
fact, the system applies this precedence chain:

```
1. If values are the same → no-op (already known)

2. If new reliability > old reliability → new wins
   → old: status = "contradicted", contradictedById = new.id
   → new: status = "active"
   Example: contract (high) beats crm (medium) for Helios plan

3. If new reliability == old reliability → newer validFrom wins
   → old: status = "contradicted"
   → new: status = "active"
   Example: affected_seats 42 (evt-1006) → 48 (evt-1007), same source type

4. If new reliability < old reliability → do not auto-overwrite
   → new: status = "ambiguous"
   → old: status unchanged (remains "active")
   → raise a note in the context warning
   Example: a low-reliability chat guess about Nova's privacy policy (evt-1012)
            does not overwrite the high-reliability contract fact (evt-1011)

5. If payload.old_fact === true → new fact status = "stale" immediately on insert
   Example: evt-1018 (old March note about Helios Starter plan)
```

**Staleness by time:** Any fact whose `validFrom` is more than 30 days before a newer
fact on the same attribute is also marked `stale`, regardless of reliability. This
threshold is hardcoded for now and noted as a future configuration point.

---

## Entity Scope and Isolation

Every `DerivedFact` is scoped to exactly one `entityId`. The memory layer enforces
this scope strictly:

- A context request for `acct_helios_779` returns facts where `entityId = "acct_helios_779"`,
  plus facts from directly related entities (tickets and contacts whose
  `relatedEntityIds` includes `acct_helios_779`).
- Nova Clinic's `policy_nova_779_privacy` fact has `entityId = "acct_nova_779"`. It
  will never appear in a Helios or Delta Stores context response.
- The test suite explicitly verifies this isolation.

---

## Explainability

Every `/explain/:factId` response includes:

```json
{
  "fact": { "attribute": "plan", "value": "Enterprise Support", "status": "active" },
  "belief": "Plan is Enterprise Support per signed contract (evt-1003, high reliability, 2026-04-02). Supersedes Starter plan from CRM import (evt-1001, medium reliability). A stale agent note (evt-1018) also references Starter but is marked low reliability and predates the contract.",
  "sources": [
    {
      "eventId": "evt-1003",
      "occurredAt": "2026-04-02T13:12:00Z",
      "source": "contract",
      "actor": "contract_importer",
      "reliability": "high",
      "text": "Signed addendum says Helios upgraded to Enterprise Support..."
    }
  ],
  "supersedes": [
    { "factId": "...", "attribute": "plan", "value": "Starter", "status": "contradicted", "reason": "lower reliability, earlier date" }
  ],
  "flags": [
    { "type": "identity_overlap", "note": "Mona Salem and M. Salem on same ticket — not merged" }
  ]
}
```

The `belief` field is a plain-English sentence constructed deterministically from the
resolution outcome. It requires no LLM call — the system knows why it chose this value
because the resolution logic is rule-based and recorded.

---

## Reliability Assumptions

- **Source reliability is trusted as-given.** The `reliability` field from each event
  is taken at face value. The system does not re-derive reliability from source type.
- **`contract` source events are always more trustworthy in practice.** This is
  consistent with the seed data (all contracts are `high` reliability) but the system
  does not hard-code this — it uses the `reliability` field directly.
- **`occurredAt` is trusted.** The system does not attempt to detect clock skew or
  out-of-order delivery beyond the explicit staleness check.
- **A single `bodyHash` conflict is treated as a hard block.** The system does not
  attempt to merge or reconcile conflicting bodies — it raises a flag and stops.

---

## What Was Intentionally Not Built

| Feature | Reason not built | Design if needed |
|---|---|---|
| LLM fact extraction | Non-deterministic, slow, hard to test in 3 hours | Add an optional extraction pass after rule-based extraction; store LLM-derived facts with `confidence: low` and `source: "llm"` |
| Background job queue | Synchronous extraction is sufficient for 20 events | Replace `triggerExtraction()` call in ingest with a Bull job enqueue |
| `FactSource` junction table | JSON array on `DerivedFact` works for this scale | Add `FactSource(factId, eventId)` to support "find all facts derived from event X" query |
| Contact merge workflow | Out of scope — flags require human decision | Add `POST /flags/:id/resolve` with a `mergedInto` field and a merge service |
| Context snapshot / diff | Lina's scope change request | `context_snapshot` table keyed by `(entityId, builtAt)`; diff two snapshots to produce a changelog (see `NEXT.md`) |
| Auth / multi-tenancy | Local assessment — single user | Add JWT middleware and a `tenantId` column on all tables |
| Soft deletes | No delete paths at all in this design | Add `deletedAt` column if needed; raw events should never be deleted |
| Postgres | SQLite is sufficient for local demo | Change `provider = "sqlite"` to `provider = "postgresql"` in `schema.prisma`; convert JSON-string array fields to native `String[]` |