import express from 'express';
import eventsRouter from './api/routes/events';
import contextRouter from './api/routes/context';
import explainRouter from './api/routes/explain';
import flagsRouter from './api/routes/flag';

const router = express.Router();
router.use('/events', eventsRouter);
router.use('/context', contextRouter);
router.use('/explain', explainRouter);
router.use('/flags', flagsRouter);

export default router;
