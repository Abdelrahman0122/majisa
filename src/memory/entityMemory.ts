import { DerivedFact, RawEvent } from '@prisma/client';
import prisma from '../prisma';

export type EntityMemorySnapshot = {
  facts: DerivedFact[];
  activeFacts: DerivedFact[];
};

export async function getEntityFacts(entityType: string, entityId: string): Promise<EntityMemorySnapshot> {
  const facts = await prisma.derivedFact.findMany({
    where: { entityType, entityId },
    orderBy: [{ attribute: 'asc' }, { validFrom: 'desc' }]
  });

  const activeFacts = facts.filter((fact) => fact.status === 'active');
  return { facts, activeFacts };
}

export async function getRelatedEntityFacts(entityId: string): Promise<{ relatedFacts: DerivedFact[] }> {
  const rawEvents = await prisma.rawEvent.findMany({
    where: {
      OR: [
        { entityId },
        { relatedEntityIds: { contains: `"${entityId}"` } }
      ]
    }
  });

  const relatedIds = new Set<string>();

  for (const rawEvent of rawEvents) {
    if (rawEvent.entityId !== entityId) {
      relatedIds.add(rawEvent.entityId);
    }

    try {
      const parsed = JSON.parse(rawEvent.relatedEntityIds) as string[];
      for (const relatedId of parsed) {
        if (relatedId !== entityId) {
          relatedIds.add(relatedId);
        }
      }
    } catch {
      // ignore invalid payloads in stored raw events
    }
  }

  if (relatedIds.size === 0) {
    return { relatedFacts: [] };
  }

  const relatedFacts = await prisma.derivedFact.findMany({
    where: { entityId: { in: Array.from(relatedIds) } },
    orderBy: [{ entityId: 'asc' }, { attribute: 'asc' }, { validFrom: 'desc' }]
  });

  return { relatedFacts };
}
