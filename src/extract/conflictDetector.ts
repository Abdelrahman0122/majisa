import prisma from '../prisma';
import { RawEventCreateInput } from '../ingest/types';

const RELIABILITY_RANK: Record<string, number> = {
  high: 3,
  medium: 2,
  low: 1
};

function normalizeReliability(value: string): string {
  const normalized = value.toLowerCase();
  return normalized in RELIABILITY_RANK ? normalized : 'low';
}

function getConfidence(reliability: string): string {
  return normalizeReliability(reliability);
}

function getReliabilityRank(reliability: string): number {
  return RELIABILITY_RANK[normalizeReliability(reliability)] ?? 1;
}

function serializeValue(value: unknown): string {
  return JSON.stringify(value);
}

export async function resolveFact(rawEvent: RawEventCreateInput, attribute: string, value: unknown): Promise<void> {
  const serializedValue = serializeValue(value);

  const existingFacts = await prisma.derivedFact.findMany({
    where: {
      entityId: rawEvent.entityId,
      attribute
    },
    orderBy: [{ status: 'asc' }, { validFrom: 'desc' }]
  });

  const activeFact = existingFacts.find((fact) => fact.status === 'active');
  const newReliability = normalizeReliability(rawEvent.reliability);
  const newRank = getReliabilityRank(newReliability);

  if (activeFact && activeFact.value === serializedValue) {
    return;
  }

  const status = activeFact
    ? getReliabilityRank(activeFact.reliability) > newRank ||
      (getReliabilityRank(activeFact.reliability) === newRank && rawEvent.occurredAt < activeFact.validFrom)
      ? 'ambiguous'
      : 'active'
    : 'active';

  const newFact = await prisma.derivedFact.create({
    data: {
      entityType: rawEvent.entityType,
      entityId: rawEvent.entityId,
      attribute,
      value: serializedValue,
      reliability: newReliability,
      validFrom: rawEvent.occurredAt,
      status,
      confidence: getConfidence(newReliability),
      sourceEventIds: JSON.stringify([rawEvent.id]),
      sourceEvents: {
        connect: [{ id: rawEvent.id }]
      }
    }
  });

  if (!activeFact) {
    return;
  }

  const existingRank = getReliabilityRank(activeFact.reliability);

  if (status === 'active') {
    await prisma.derivedFact.update({
      where: { id: activeFact.id },
      data: {
        status: 'contradicted',
        contradictedById: newFact.id
      }
    });
  }

  const ageDelta = rawEvent.occurredAt.getTime() - activeFact.validFrom.getTime();
  if (ageDelta > 30 * 24 * 60 * 60 * 1000 && activeFact.status === 'active') {
    await prisma.derivedFact.update({
      where: { id: activeFact.id },
      data: {
        status: 'stale'
      }
    });
  }

  if (status === 'ambiguous') {
    await prisma.ambiguityFlag.create({
      data: {
        flagType: 'possible_duplicate',
        entityIds: JSON.stringify([rawEvent.entityId]),
        sourceEventIds: JSON.stringify([rawEvent.id, ...(JSON.parse(activeFact.sourceEventIds) as string[])]),
        note: `Lower-reliability ${attribute} fact from event ${rawEvent.id} differs from existing active fact ${activeFact.id}.`,
        status: 'open'
      }
    });
  }
}
