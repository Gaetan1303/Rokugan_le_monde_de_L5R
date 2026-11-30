import { Router } from 'express';
import { TableController } from '../controllers/TableController.js';
import { tableChatLimiter, tableRollLimiter } from '../middleware/tableLimiters.js';

/** Actions de table. JWT exigé (portail apiAuthGate dans server.ts). */
const router = Router();

router.post('/:tableId/chat', tableChatLimiter, TableController.chat);
router.post('/:tableId/rolls', tableRollLimiter, TableController.roll);
router.post('/:tableId/scene', TableController.changeScene);
router.get('/:tableId/events', TableController.events);

export default router;
