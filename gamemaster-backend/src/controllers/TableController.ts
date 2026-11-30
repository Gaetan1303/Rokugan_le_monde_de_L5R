import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { AppDataSource } from '../data-source.js';
import { Room } from '../models/Room.js';
import { roomService } from '../services/roomService.js';
import { appendEvent } from '../services/eventService.js';
import { rollAndKeep, toDiceRolledData } from '../rules/dice.js';
import { cryptoRng } from '../rules/rng.js';
import { defaultRealmId } from '../realtime/config.js';
import { rowsOf } from '../db/rows.js';
import { topics, scopeOf } from '../contract/index.js';
import type { EventEnvelope } from '../contract/index.js';
import { routeParam } from '../utils/httpParams.js';

/**
 * Actions d'une table. PRINCIPE : le client demande, le SERVEUR décide. Les jets sont tirés ici (jamais envoyés
 * par le client), le rôle est vérifié ici, et chaque action est écrite dans le journal d'événements dans la même
 * transaction que son effet, puis publiée sur Mercure par l'outbox.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const MAX_CHAT_LENGTH = 500;

const bad = (res: Response, error: string) => res.status(400).json({ ok: false, error });
const isInt = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

function serverError(res: Response, err: unknown) {
  console.error('[TABLES]', err);
  return res.status(500).json({ ok: false, error: 'Erreur serveur' });
}

/** Vérifie l'identifiant et l'appartenance. Répond lui-même en cas d'échec et renvoie null. */
async function requireMember(req: Request, res: Response): Promise<{ tableId: string; role: 'gm' | 'player' } | null> {
  const tableId = routeParam(req.params.tableId);
  if (!UUID_RE.test(tableId)) { bad(res, 'tableId invalide'); return null; }
  const { exists, role } = await roomService.getTableRole(tableId, req.user!.id);
  if (!exists) { res.status(404).json({ ok: false, error: 'Table introuvable' }); return null; }
  if (!role) { res.status(403).json({ ok: false, error: 'Vous ne faites pas partie de cette table' }); return null; }
  return { tableId, role };
}

export const TableController = {
  /** POST /api/tables/:tableId/chat  { text, channel? } */
  async chat(req: Request, res: Response) {
    try {
      const { text, channel } = req.body ?? {};
      if (typeof text !== 'string') return bad(res, 'text doit être une chaîne');
      const clean = text.replace(CONTROL_CHARS, '').trim();
      if (!clean || clean.length > MAX_CHAT_LENGTH) return bad(res, `Message vide ou trop long (max ${MAX_CHAT_LENGTH} caractères)`);
      if (channel !== undefined && channel !== 'in_character' && channel !== 'out_of_character') return bad(res, 'channel invalide');

      const member = await requireMember(req, res);
      if (!member) return;

      const event = await AppDataSource.transaction((m) =>
        appendEvent(m, {
          realmId: defaultRealmId(),
          type: 'chat.message',
          actorId: req.user!.id,
          data: {
            messageId: randomUUID(),
            authorId: req.user!.id,
            authorName: req.user!.name,
            channel: channel ?? 'out_of_character',
            text: clean,
          },
          targets: [{ kind: 'table', tableId: member.tableId }],
        }),
      );
      return res.status(201).json({ ok: true, event });
    } catch (err) {
      return serverError(res, err);
    }
  },

  /**
   * POST /api/tables/:tableId/rolls  { rolled, kept, modifier?, tn?, explode?, emphasis?, label?, hidden? }
   * Le résultat est tiré par le serveur : tout champ de résultat envoyé par le client est ignoré.
   * Un jet `hidden` (réservé au MJ) n'est publié que sur le canal /gm.
   */
  async roll(req: Request, res: Response) {
    try {
      const { rolled, kept, modifier, tn, explode, emphasis, label, hidden, characterId } = req.body ?? {};
      if (!isInt(rolled, 1, 100) || !isInt(kept, 1, 100)) return bad(res, 'rolled et kept doivent être des entiers de 1 à 100');
      if (modifier !== undefined && !isInt(modifier, -1000, 1000)) return bad(res, 'modifier invalide');
      if (tn !== undefined && !isInt(tn, 0, 1000)) return bad(res, 'tn invalide');
      if ((explode !== undefined && typeof explode !== 'boolean') || (emphasis !== undefined && typeof emphasis !== 'boolean') || (hidden !== undefined && typeof hidden !== 'boolean')) {
        return bad(res, 'explode, emphasis et hidden doivent être des booléens');
      }
      if (label !== undefined && (typeof label !== 'string' || label.length > 60)) return bad(res, 'label invalide (60 caractères max)');
      if (characterId !== undefined && (typeof characterId !== 'string' || characterId.length > 64)) return bad(res, 'characterId invalide');

      const member = await requireMember(req, res);
      if (!member) return;
      if (hidden && member.role !== 'gm') return res.status(403).json({ ok: false, error: 'Seul le MJ peut faire un jet caché' });

      const result = rollAndKeep({ rolled, kept, modifier, tn, explode, emphasis }, cryptoRng);
      const data = toDiceRolledData(result, {
        rollId: randomUUID(),
        hidden: !!hidden,
        characterId,
        label: typeof label === 'string' ? label.replace(CONTROL_CHARS, '').trim() || undefined : undefined,
      });

      const event = await AppDataSource.transaction((m) =>
        appendEvent(m, {
          realmId: defaultRealmId(),
          type: 'dice.rolled',
          actorId: req.user!.id,
          data,
          targets: [hidden ? { kind: 'tableGm', tableId: member.tableId } : { kind: 'table', tableId: member.tableId }],
        }),
      );
      return res.status(201).json({ ok: true, event });
    } catch (err) {
      if (err instanceof RangeError) return bad(res, err.message);
      return serverError(res, err);
    }
  },

  /** POST /api/tables/:tableId/scene  { sceneIndex, title? } : réservé au MJ. */
  async changeScene(req: Request, res: Response) {
    try {
      const { sceneIndex, title } = req.body ?? {};
      if (!isInt(sceneIndex, 0, 9999)) return bad(res, 'sceneIndex doit être un entier de 0 à 9999');
      if (title !== undefined && (typeof title !== 'string' || title.length > 100)) return bad(res, 'title invalide (100 caractères max)');

      const member = await requireMember(req, res);
      if (!member) return;
      if (member.role !== 'gm') return res.status(403).json({ ok: false, error: 'Seul le MJ peut changer de scène' });

      const event = await AppDataSource.transaction(async (m) => {
        const room = await m.findOneOrFail(Room, { where: { id: member.tableId } });
        const history = (room.scenesHistory ?? []).map(Number).filter(Number.isFinite);
        await m.update(Room, { id: member.tableId }, { currentScene: sceneIndex, scenesHistory: [...history, sceneIndex] });
        return appendEvent(m, {
          realmId: defaultRealmId(),
          type: 'scene.changed',
          actorId: req.user!.id,
          data: { sceneIndex, ...(title ? { title: title.replace(CONTROL_CHARS, '').trim() } : {}) },
          targets: [{ kind: 'table', tableId: member.tableId }],
        });
      });
      return res.status(201).json({ ok: true, event });
    } catch (err) {
      return serverError(res, err);
    }
  },

  /**
   * GET /api/tables/:tableId/events?afterSeq=0&limit=100&scope=table|gm
   * Resynchronisation : événements d'une séquence au-delà de `afterSeq`, dans l'ordre. `scope=table` (défaut) : les
   * événements visibles de toute la table. `scope=gm` : le canal MJ (jets cachés), réservé au MJ, avec sa propre
   * séquence. À appeler à l'ouverture de la table et quand le client détecte un trou (EventOrderer.onGap).
   */
  async events(req: Request, res: Response) {
    try {
      const afterSeq = req.query.afterSeq === undefined ? 0 : Number(req.query.afterSeq);
      const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
      if (!isInt(afterSeq, 0, Number.MAX_SAFE_INTEGER) || !isInt(limit, 1, 200)) return bad(res, 'afterSeq (≥ 0) ou limit (1 à 200) invalide');

      const channel = req.query.scope === undefined ? 'table' : String(req.query.scope);
      if (channel !== 'table' && channel !== 'gm') return bad(res, 'scope doit valoir table ou gm');

      const member = await requireMember(req, res);
      if (!member) return;
      if (channel === 'gm' && member.role !== 'gm') return res.status(403).json({ ok: false, error: 'Canal réservé au MJ' });

      const realmId = defaultRealmId();
      const target = channel === 'gm' ? ({ kind: 'tableGm', tableId: member.tableId } as const) : ({ kind: 'table', tableId: member.tableId } as const);
      const scope = scopeOf(target);
      const allowedTopics = [channel === 'gm' ? topics.tableGm(realmId, member.tableId) : topics.table(realmId, member.tableId)];

      const rows = rowsOf<{ eventId: string; type: string; v: number; seq: string; realmId: string; scope: string; actorId: string | null; data: Record<string, unknown>; createdAt: Date }>(
        await AppDataSource.query(
          `SELECT e."eventId", e."type", e."v", e."seq", e."realmId", e."scope", e."actorId", e."data", e."createdAt"
             FROM event_log e
            WHERE e."realmId" = $1 AND e."scope" = $2 AND e."seq" > $3
              AND EXISTS (SELECT 1 FROM outbox o WHERE o."eventId" = e."eventId" AND o."topic" = ANY($4::text[]))
            ORDER BY e."seq" ASC
            LIMIT $5`,
          [realmId, scope, afterSeq, allowedTopics, limit],
        ),
      );

      const events: EventEnvelope[] = rows.map((e) => ({
        eventId: e.eventId, type: e.type, v: e.v, seq: Number(e.seq), realmId: e.realmId, scope: e.scope,
        ...(e.actorId ? { actorId: e.actorId } : {}), ts: new Date(e.createdAt).toISOString(), data: e.data,
      }));
      return res.json({ ok: true, events, lastSeq: events.length ? events[events.length - 1].seq : afterSeq, hasMore: events.length === limit });
    } catch (err) {
      return serverError(res, err);
    }
  },
};
