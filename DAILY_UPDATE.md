# Next: Production Roadmap

What would be built if this became a real production service.
Items are ordered by impact relative to effort.

---

## Tier 1 — Complete the Core (High Impact, Low Effort)

### 1. Implement all placeholder files
All business logic is designed and documented. The implementation step is unblocked.
Estimated: 3–4 hours of focused coding.

### 2. Context diff / "what changed since last build"
Lina's mid-test scope change request. Design:

- Add a `ContextSnapshot` table: `(entityId, builtAt, snapshotJson)`
- After every `/context` request, persist the response as a snapshot
- Add `GET /context/:entityId/diff?since=<ISO timestamp>` endpoint
- Diff two consecutive snapshots: new facts, changed facts, resolved flags
- Return a human-readable changelog:

```json
{
  "since": "2026-04-09T00:00:00Z",
  "changed": [
    { "attribute": "ticket_status", "from": "open", "to": "resolved", "at": "2026-04-10T11:00:00Z" },
    { "attribute": "contact_preference", "from": "WhatsApp", "to": "email_only_except_p1", "at": "2026-04-06T13:10:00Z" }
  ],
  "resolved_flags": [],
  "new_flags": [
    { "type": "identity_overlap", "note": "Mona Salem / M. Salem — needs review" }
  ]
}
```

### 3. `FactSource` junction table
Replace the JSON-string `sourceEventIds` field with an explicit junction table:

```sql
FactSource(factId STRING, eventId STRING, PRIMARY KEY (factId, eventId))
```

This enables clean queries like "find all facts derived from evt-1003" without
JSON parsing, and makes the many-to-many relationship a real foreign key constraint.

---

## Tier 2 — Reliability and Operations (High Impact, Medium Effort)

### 4. Postgres migration
Change `provider = "sqlite"` to `provider = "postgresql"` in `schema.prisma`.
Convert JSON-string array fields (`relatedEntityIds`, `sourceEventIds`, `entityIds`)
to native `String[]`. Gains: real array operators, `SELECT FOR UPDATE` for concurrent
idempotency checks, connection pooling via PgBouncer.

### 5. Background extraction queue
Replace synchronous `triggerExtraction()` call in the ingest handler with a Bull job:

```typescript
await extractionQueue.add('extract', { eventId: event.id });
```

Benefits: ingest returns immediately (faster API response), extraction failures can
be retried independently, queue depth is observable.

### 6. Concurrent idempotency safety
Current design has a TOCTOU race: check-then-insert on `IdempotencyLog` is not atomic
under concurrent requests. Fix:

- Postgres: use `INSERT ... ON CONFLICT DO NOTHING` and check `affected rows`
- Or: wrap the check + insert in a transaction with `SELECT FOR UPDATE`

### 7. Flag resolution workflow
Add `POST /flags/:flagId/resolve` accepting:

```json
{ "resolution": "merged | dismissed | escalated", "note": "Confirmed same person via phone call", "resolvedBy": "yara@aster.com" }
```

For `merged` resolutions, add a `ContactMerge` service that:
- Picks the canonical `entityId`
- Re-points all `DerivedFact` records from the duplicate to the canonical ID
- Archives the duplicate contact record with a `mergedInto` pointer

---

## Tier 3 — Intelligence Layer (High Impact, High Effort)

### 8. LLM fact extraction pass
The current extractor only reads structured payload fields. A large portion of signal
lives in the `text` field (e.g. "Mona usually answers after 4pm Cairo time").

Design:
- After rule-based extraction, pass the event text to Claude with a structured prompt
- Ask for: attribute name, value, confidence (high/medium/low), reasoning
- Store LLM-derived facts with `confidence: "low"` and a `source: "llm"` tag
- Never let LLM-derived facts overwrite high-reliability rule-based facts
- Gate behind a feature flag — deterministic extraction always runs first

### 9. Semantic deduplication for identity overlap
Current identity overlap detection is fuzzy string matching on actor names.
Better approach:
- Embed contact names and email footers using a small embedding model
- Store embeddings in a `contact_embeddings` table (pgvector in Postgres)
- Flag pairs with cosine similarity > 0.92 for human review
- Much lower false-negative rate than string matching

### 10. Policy enforcement layer
Nova Clinic's DPA (evt-1011) says their data cannot be used for demos or cross-account
analytics. Today this is scoped by entity ID in the memory layer.

A real enforcement layer would:
- Tag `DerivedFact` records with applicable policy IDs
- Intercept context requests and redact policy-restricted facts from non-policy-holder accounts
- Log every access to policy-restricted facts for audit purposes
- Expose `GET /policies/:accountId` listing active data restrictions

---

## Tier 4 — Platform (Medium Impact, High Effort)

### 11. Multi-tenancy
Add `tenantId` to all tables. Add JWT middleware that extracts tenant from token.
All queries filter by `tenantId`. Context responses never cross tenant boundaries.

### 12. Webhook notifications
When a high-reliability fact contradicts an existing active fact, notify account owners:

```
POST https://customer.webhook.url/memory-events
{ "type": "fact_contradicted", "entityId": "acct_helios_779", "attribute": "plan", "old": "Starter", "new": "Enterprise" }
```

### 13. Admin dashboard
A minimal read-only UI showing:
- All open `AmbiguityFlag` records grouped by type
- Entity memory state for any account
- Idempotency conflict log
- Fact timeline for any `(entityId, attribute)` pair

Built as a thin React app that calls the existing REST API — no new backend needed.

---

## What Would Not Change

- **Raw events stay immutable.** No matter how the rest of the system evolves, `RawEvent`
  is never updated after insert. This is the single most important constraint to preserve.
- **Conflicts are never silently flattened.** Any system that hides contradictions from
  reps is worse than no system at all.
- **Ambiguous identities require human sign-off.** Auto-merge is a data integrity risk
  in a support context where account policies and SLAs are at stake.