export type MemoryEventInput = {
  event_id: string;
  idempotency_key: string;
  occurred_at: string;
  source: string;
  actor: string;
  entity_type: string;
  entity_id: string;
  related_entity_ids?: string[];
  reliability: string;
  text: string;
  payload?: unknown;
};

export type RawEventCreateInput = {
  id: string;
  idempotencyKey: string;
  bodyHash: string;
  occurredAt: Date;
  source: string;
  actor: string;
  entityType: string;
  entityId: string;
  relatedEntityIds: string;
  reliability: string;
  text: string;
  payload: string;
};

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export type IngestAcceptedResult = {
  status: 'accepted';
  eventId: string;
};

export type IngestDuplicateResult = {
  status: 'duplicate';
  existingEventId: string;
  eventId: string;
  message: string;
};

export type IngestConflictResult = {
  status: 'conflict';
  message: string;
};

export type IngestResult = IngestAcceptedResult | IngestDuplicateResult | IngestConflictResult;
