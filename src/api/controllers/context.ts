import { Request, Response } from 'express';
import { getEntityFacts, getRelatedEntityFacts } from '../../memory/entityMemory';

const ENTITY_TYPES = ['account', 'contact', 'ticket', 'policy'] as const;

type EntityType = (typeof ENTITY_TYPES)[number];

function inferEntityType(entityId: string): EntityType | undefined {
  return undefined;
}

export async function getContext(req: Request, res: Response) {
  const entityId = req.params.entityId;
  const typeQuery = req.query.type?.toString();

  if (!entityId) {
    return res.status(400).json({ error: 'Missing entityId' });
  }

  let entityType: EntityType | undefined;

  if (typeQuery) {
    if (!ENTITY_TYPES.includes(typeQuery as EntityType)) {
      return res.status(400).json({ error: 'Invalid entity type' });
    }
    entityType = typeQuery as EntityType;
  }

  let snapshot = null;

  if (entityType) {
    snapshot = await getEntityFacts(entityType, entityId);
  } else {
    for (const type of ENTITY_TYPES) {
      const result = await getEntityFacts(type, entityId);
      if (result.facts.length > 0) {
        snapshot = result;
        entityType = type;
        break;
      }
    }
  }

  if (!snapshot) {
    return res.status(404).json({ error: 'Entity not found' });
  }

  const related = await getRelatedEntityFacts(entityId);
  const warnings = snapshot.facts
    .filter((fact) => fact.status !== 'active')
    .map((fact) => ({
      attribute: fact.attribute,
      status: fact.status,
      reason: `Fact is ${fact.status}`,
      sourceEventIds: JSON.parse(fact.sourceEventIds)
    }));

  const activeTickets = related.relatedFacts.filter(
    (fact) => fact.entityType === 'ticket' && fact.status === 'active'
  );

  const evidenceIds = Array.from(
    new Set(snapshot.facts.flatMap((fact) => JSON.parse(fact.sourceEventIds)))
  );

  return res.json({
    entityId,
    entityType,
    activeFacts: snapshot.activeFacts,
    relatedFacts: related.relatedFacts,
    activeTickets,
    warnings,
    evidenceIds
  });
}
