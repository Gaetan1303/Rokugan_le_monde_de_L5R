import { Router } from 'express';
import { RoomController } from '../controllers/RoomController.js';

/**
 * Toutes ces routes exigent un JWT (portail apiAuthGate dans server.ts).
 * Les routes statiques sont déclarées AVANT `/:roomId`, sinon `stats` serait lu comme un identifiant.
 */
const router = Router();

router.get('/', RoomController.listPublic);
router.get('/stats', RoomController.stats);
router.get('/mine', RoomController.listMine);
router.get('/gm/:gmId', RoomController.listOwn);
router.get('/player/:playerId', RoomController.listOwn);
router.get('/:roomId', RoomController.getById);
router.post('/', RoomController.createRoom);
router.post('/:roomId/players', RoomController.addPlayer);

export default router;
