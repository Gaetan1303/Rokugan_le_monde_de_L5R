import { AuthService } from '../services/authService.js';
import { createAuthGate, createRequireAuth } from './requireAuthCore.js';

export { requireRole } from './requireAuthCore.js';

const authService = new AuthService();

/** Exige un JWT valide (en-tête `Authorization: Bearer <token>`) et renseigne `req.user`. */
export const requireAuth = createRequireAuth((token) => authService.verifyToken(token));

/** Portail à monter sur /api : exige un JWT partout sauf routes publiques (voir isPublicApiRoute). */
export const apiAuthGate = createAuthGate(requireAuth);
