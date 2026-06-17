import express from 'express';
import { handleEventIngest } from '../controllers/eventController';

const router = express.Router();
router.post('/', handleEventIngest);

export default router;
