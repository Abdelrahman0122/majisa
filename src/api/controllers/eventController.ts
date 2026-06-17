import { Request, Response } from 'express';
import { ingestEvent } from '../../ingest/ingestEvents';
import { ValidationError } from '../../ingest/types';

export async function handleEventIngest(req: Request, res: Response) {
  try {
    const result = await ingestEvent(req.body);

    if (result.status === 'accepted') {
      return res.status(201).json(result);
    }

    if (result.status === 'duplicate') {
      return res.status(200).json(result);
    }

    return res.status(409).json(result);
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(400).json({ status: 'error', message: error.message });
    }

    console.error(error);
    return res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
}
