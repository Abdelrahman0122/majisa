import express from 'express';
import { getFlags } from '../controllers/flags';

const router = express.Router();
router.get('/:entityId', getFlags);

export default router;
