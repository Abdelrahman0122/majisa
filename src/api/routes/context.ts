import express from 'express';
import { getContext } from '../controllers/context';

const router = express.Router();
router.get('/:entityId', getContext);

export default router;
