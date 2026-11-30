import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request } from 'express';

const positive = (value: string | undefined, fallback: number) => (Number(value) > 0 ? Number(value) : fallback);

/**
 * Limiteur de connexion : par adresse IP ET par email (un attaquant qui vise un compte est bloqué sans
 * pénaliser les autres comptes de la même IP). Les connexions réussies ne comptent pas.
 * Réglable : AUTH_RATE_LIMIT_LOGIN (défaut 10 par 15 minutes).
 */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: positive(process.env.AUTH_RATE_LIMIT_LOGIN, 10),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req: Request) =>
    `${ipKeyGenerator(req.ip ?? '')}|${String(req.body?.email ?? '').trim().toLowerCase().slice(0, 254)}`,
  handler: (_req, res) => {
    res.status(429).json({ ok: false, error: 'Trop de tentatives. Réessayez plus tard.' });
  },
});

/** Limiteur d'inscription par IP. Réglable : AUTH_RATE_LIMIT_REGISTER (défaut 10 par heure). */
export const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: positive(process.env.AUTH_RATE_LIMIT_REGISTER, 10),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req: Request) => ipKeyGenerator(req.ip ?? ''),
  handler: (_req, res) => {
    res.status(429).json({ ok: false, error: 'Trop d’inscriptions depuis cette adresse. Réessayez plus tard.' });
  },
});
