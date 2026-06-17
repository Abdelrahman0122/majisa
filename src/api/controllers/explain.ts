import { Request, Response } from 'express';
import prisma from '../../prisma';

export async function getFactExplanation(req: Request, res: Response) {
  const factId = req.params.factId;

  if (!factId) {
    return res.status(400).json({ error: 'Missing factId' });
  }

  const fact = await prisma.derivedFact.findUnique({
    where: { id: factId },
    include: { sourceEvents: true }
  });

  if (!fact) {
    return res.status(404).json({ error: 'Fact not found' });
  }

  const sourceEventIds = JSON.parse(fact.sourceEventIds) as string[];
  const explanation = `Derived ${fact.attribute} for ${fact.entityType}/${fact.entityId} with confidence ${fact.confidence}.`;

  return res.json({
    fact,
    sourceEvents: fact.sourceEvents,
    sourceEventIds,
    confidence: fact.confidence,
    explanation
  });
}
