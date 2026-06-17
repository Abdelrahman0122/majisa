import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../../prisma';

export async function getFlags(req: Request, res: Response) {
  const entityId = req.params.entityId;
  const status = req.query.status?.toString();

  if (!entityId) {
    return res.status(400).json({ error: 'Missing entityId' });
  }

  const where: Prisma.AmbiguityFlagWhereInput = {
    entityIds: { contains: `"${entityId}"` }
  };

  if (status) {
    where.status = status;
  }

  const flags = await prisma.ambiguityFlag.findMany({
    where,
    orderBy: { createdAt: 'desc' }
  });

  return res.json(
    flags.map((flag) => ({
      ...flag,
      entityIds: JSON.parse(flag.entityIds),
      sourceEventIds: JSON.parse(flag.sourceEventIds)
    }))
  );
}
