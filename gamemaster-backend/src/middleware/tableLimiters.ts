import rateLimit from 'express-rate-limit';
import type { Request } from 'express';

const positive = (value: string | undefined, fallback: number) => (Number(value) > 0 ? Number(value) : fallback);
const perUserAndTable = (req: Request) => `${req.user?.id ?? 'anonyme'}|${String(req.params.tableId ?? '')}`;

/** Chat : 20 messages / 10 s par joueur et par table (TABLE_CHAT_RATE_LIMIT). Anti-spam. */
export const tableChatLimiter = rateLimit({
  windowMs: 10_000,
  limit: positive(process.env.TABLE_CHAT_RATE_LIMIT, 20),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: perUserAndTable,
  handler: (_req, res) => { res.status(429).json({ ok: false, error: 'Trop de messages, ralentissez.' }); },
});

/** Jets de dés : 30 / minute par joueur et par table (TABLE_ROLL_RATE_LIMIT). */
export const tableRollLimiter = rateLimit({
  windowMs: 60_000,
  limit: positive(process.env.TABLE_ROLL_RATE_LIMIT, 30),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: perUserAndTable,
  handler: (_req, res) => { res.status(429).json({ ok: false, error: 'Trop de jets, ralentissez.' }); },
});
