import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { AuthTokenPayload } from '../services/authService.js';

declare module 'express-serve-static-core' {
  interface Request {
    /** Renseigné par `requireAuth` : identité tirée du JWT, jamais du body. */
    user?: AuthTokenPayload;
  }
}

export type TokenVerifier = (token: string) => AuthTokenPayload;

/**
 * Fabrique le middleware à partir d'une fonction de vérification de token.
 * Séparé de `requireAuth.ts` pour pouvoir être testé sans charger TypeORM.
 */
export function createRequireAuth(verify: TokenVerifier) {
  return function requireAuth(req: Request, res: Response, next: NextFunction): void {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentification requise' });
      return;
    }
    try {
      req.user = verify(header.slice('Bearer '.length).trim());
      next();
    } catch {
      res.status(401).json({ error: 'Token invalide ou expiré' });
    }
  };
}

/**
 * Routes de /api accessibles sans jeton. Tout le reste exige une authentification (liste blanche :
 * une route ajoutée plus tard est protégée par défaut).
 * `path` est relatif au montage de /api (ex. `/auth/login`).
 */
export function isPublicApiRoute(method: string, path: string): boolean {
  if (method === 'OPTIONS') return true; // pré-vol CORS
  if (method === 'GET' && (path === '/health' || path === '/ping')) return true;
  return path === '/auth' || path.startsWith('/auth/'); // register, login, ws-token, verify-token (ont leurs propres contrôles)
}

/** Portail d'authentification pour tout /api, hors routes publiques. */
export function createAuthGate(requireAuth: RequestHandler): RequestHandler {
  return (req, res, next) => (isPublicApiRoute(req.method, req.path) ? next() : requireAuth(req, res, next));
}

/** Exige l'un des rôles (comparaison sans casse). À placer APRÈS requireAuth. */
export function requireRole(...roles: string[]): RequestHandler {
  const allowed = new Set(roles.map((r) => r.toLowerCase()));
  return (req, res, next) => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentification requise' });
      return;
    }
    if (!allowed.has(String(req.user.role ?? '').toLowerCase())) {
      res.status(403).json({ error: 'Accès refusé' });
      return;
    }
    next();
  };
}
