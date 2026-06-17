import prisma from "../prisma";
import {
  RawEventCreateInput,
  IngestResult,
} from "./types";

export async function processIdempotency(
  rawEvent: RawEventCreateInput,
): Promise<IngestResult> {
  const existingLog = await prisma.idempotencyLog.findUnique({
    where: { key: rawEvent.idempotencyKey },
  });

  // Case A — key not seen before
  if (!existingLog) {
    const existingRawEvent = await prisma.rawEvent.findUnique({
      where: { id: rawEvent.id },
    });

    if (existingRawEvent) {
      // RawEvent exists but log is missing (e.g. crash mid-transaction) — treat as duplicate
      return {
        status: "duplicate",
        existingEventId: rawEvent.id,
        eventId: rawEvent.id,
        message: "Event already processed (log recovered)",
      };
    }

    await prisma.$transaction([
      prisma.idempotencyLog.create({
        data: {
          key: rawEvent.idempotencyKey,
          firstEventId: rawEvent.id,
          bodyHash: rawEvent.bodyHash,
        },
      }),
      prisma.rawEvent.create({ data: rawEvent }),
    ]);

    return { status: "accepted", eventId: rawEvent.id };
  }

  // Case B — key seen, same body hash — safe retry
  if (existingLog.bodyHash === rawEvent.bodyHash) {
    return {
      status: "duplicate",
      existingEventId: existingLog.firstEventId,
      eventId: existingLog.firstEventId,
      message: "Event already processed",
    };
  }

  // Case C — key seen, different body hash — conflict
  const existingEvent = await prisma.rawEvent.findUnique({
    where: { id: existingLog.firstEventId },
  });

  const entityIds = Array.from(
    new Set([
      rawEvent.entityId,
      existingEvent?.entityId ?? rawEvent.entityId,
    ]),
  );

  await prisma.$transaction([
    prisma.ambiguityFlag.create({
      data: {
        flagType: "idempotency_conflict",
        entityIds: JSON.stringify(entityIds),
        sourceEventIds: JSON.stringify([existingLog.firstEventId, rawEvent.id]),
        note: `Idempotency key ${rawEvent.idempotencyKey} was reused with a different body. Original event ${existingLog.firstEventId}, new event ${rawEvent.id}.`,
        status: "open",
      },
    }),
    prisma.idempotencyLog.update({
      where: { key: rawEvent.idempotencyKey },
      data: {
        conflictFlag: true,
        conflictNote: `Idempotency key reused with different body hash. Original=${existingLog.bodyHash}`,
      },
    }),
  ]);

  return {
    status: "conflict",
    message: "Idempotency key reused with different payload",
  };
}