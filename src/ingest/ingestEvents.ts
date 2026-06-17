import { createHash } from "crypto";
import { processIdempotency } from "./idempotency";
import { extractFactsFromRawEvent } from "../extract/factExtractor";
import {
  IngestResult,
  MemoryEventInput,
  RawEventCreateInput,
  ValidationError,
} from "./types";

const REQUIRED_FIELDS: Array<keyof MemoryEventInput> = [
  "event_id",
  "idempotency_key",
  "occurred_at",
  "source",
  "actor",
  "entity_type",
  "entity_id",
  "reliability",
  "text",
];

function assertMemoryEvent(input: unknown): asserts input is MemoryEventInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError("Event payload must be a JSON object");
  }

  const event = input as Record<string, unknown>;

  for (const field of REQUIRED_FIELDS) {
    const value = event[field];
    if (typeof value !== "string" || value.trim() === "") {
      throw new ValidationError(`Missing or invalid required field: ${field}`);
    }
  }

  if (Number.isNaN(Date.parse(event.occurred_at as string))) {
    throw new ValidationError(
      "occurred_at must be a valid ISO 8601 date string",
    );
  }

  if ("related_entity_ids" in event && event.related_entity_ids != null) {
    if (!Array.isArray(event.related_entity_ids)) {
      throw new ValidationError(
        "related_entity_ids must be an array of strings",
      );
    }
    for (const item of event.related_entity_ids) {
      if (typeof item !== "string") {
        throw new ValidationError(
          "related_entity_ids must be an array of strings",
        );
      }
    }
  }

  if ("payload" in event && event.payload != null) {
    if (typeof event.payload !== "object" || Array.isArray(event.payload)) {
      throw new ValidationError("payload must be a JSON object");
    }
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{
${keys
  .map(
    (key) =>
      `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`,
  )
  .join(",")}
}`;
}

function calculateBodyHash(text: string, payload: unknown): string {
  const raw = `${text}:${stableStringify(payload)}`;
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export async function ingestEvent(input: unknown): Promise<IngestResult> {
  assertMemoryEvent(input);

  const event = input as MemoryEventInput;
  const payload = event.payload ?? {};
  const bodyHash = calculateBodyHash(event.text, payload);

  const rawEvent: RawEventCreateInput = {
    id: event.event_id,
    idempotencyKey: event.idempotency_key,
    bodyHash,
    occurredAt: new Date(event.occurred_at),
    source: event.source,
    actor: event.actor,
    entityType: event.entity_type,
    entityId: event.entity_id,
    relatedEntityIds: JSON.stringify(event.related_entity_ids ?? []),
    reliability: event.reliability,
    text: event.text,
    payload: JSON.stringify(payload),
  };

  const result = await processIdempotency(rawEvent);

  if (result.status === "accepted") {
    await extractFactsFromRawEvent(rawEvent);
  }

  return result;
}
