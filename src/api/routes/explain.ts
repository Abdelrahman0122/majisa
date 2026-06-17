import express from 'express';
import { getFactExplanation } from '../controllers/explain';

const router = express.Router();
router.get('/:factId', getFactExplanation);

export default router;
