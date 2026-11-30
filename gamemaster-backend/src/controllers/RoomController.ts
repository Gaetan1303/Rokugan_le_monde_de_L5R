import type { Request, Response } from 'express';
import { roomService } from '../services/roomService.js';
import { routeParam } from '../utils/httpParams.js';
import { isRoomMember, toPlayerDto, toRoomDetailDto, toRoomSummaryDto } from '../dto/room.js';
import { RoomError, ROOM_ERROR_HTTP_STATUS } from '../services/roomErrors.js';
import { InvalidRoomPasswordError } from '../services/roomPassword.js';
import { AppDataSource } from '../data-source.js';
import { appendEvent } from '../services/eventService.js';
import { defaultRealmId } from '../realtime/config.js';

/**
 * Tables (rooms). Règles de sécurité :
 *  - l'identité vient TOUJOURS du JWT (`req.user`), jamais du body ;
 *  - aucune entité TypeORM n'est renvoyée : uniquement des DTO (voir dto/room.ts) ;
 *  - les erreurs internes ne sont jamais détaillées au client.
 * Ces routes sont protégées par le portail d'authentification de server.ts (apiAuthGate).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_CHARACTER_BYTES = 200_000;

function fail(res: Response, err: unknown) {
  if (err instanceof RoomError) return res.status(ROOM_ERROR_HTTP_STATUS[err.code]).json({ ok: false, error: err.message });
  if (err instanceof InvalidRoomPasswordError) return res.status(400).json({ ok: false, error: err.message });
  console.error('[ROOMS]', err);
  return res.status(500).json({ ok: false, error: 'Erreur serveur' });
}

const bad = (res: Response, error: string) => res.status(400).json({ ok: false, error });

async function summaries(rooms: any[]) {
  const protectedIds = await roomService.passwordProtectedIds(rooms.map((r) => r.id));
  return rooms.map((r) => toRoomSummaryDto(r, { requiresPassword: protectedIds.has(r.id) }));
}

export const RoomController = {
  /** POST /api/rooms : le MJ est l'utilisateur authentifié. */
  async createRoom(req: Request, res: Response) {
    try {
      const { name, isPrivate, password, maxPlayers, scenarioId } = req.body ?? {};
      if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) return bad(res, 'Nom de table invalide (1 à 100 caractères)');
      if (isPrivate !== undefined && typeof isPrivate !== 'boolean') return bad(res, 'isPrivate doit être un booléen');
      if (password !== undefined && password !== null && typeof password !== 'string') return bad(res, 'Mot de passe invalide');
      if (maxPlayers !== undefined && (!Number.isInteger(maxPlayers) || maxPlayers < 1 || maxPlayers > 12)) return bad(res, 'maxPlayers doit être un entier de 1 à 12');
      if (scenarioId !== undefined && (typeof scenarioId !== 'string' || !UUID_RE.test(scenarioId))) return bad(res, 'scenarioId invalide');

      const created = await roomService.createRoom({
        name: name.trim(),
        gmId: req.user!.id,
        scenarioId,
        isPrivate,
        password: typeof password === 'string' ? password : null,
        maxPlayers,
      });
      const room = await roomService.getRoomById(created.id);
      return res.status(201).json({ ok: true, room: toRoomDetailDto(room, req.user!.id, { requiresPassword: !!password }) });
    } catch (err) {
      return fail(res, err);
    }
  },

  /** GET /api/rooms : tables publiques (résumés, sans fiches de personnage). */
  async listPublic(_req: Request, res: Response) {
    try {
      return res.json({ ok: true, rooms: await summaries(await roomService.getPublicRooms()) });
    } catch (err) {
      return fail(res, err);
    }
  },

  /** GET /api/rooms/stats : compteurs agrégés uniquement. */
  async stats(_req: Request, res: Response) {
    try {
      return res.json({ ok: true, stats: await roomService.getStats() });
    } catch (err) {
      return fail(res, err);
    }
  },

  /** GET /api/rooms/mine : mes tables (comme MJ ou comme joueur). */
  async listMine(req: Request, res: Response) {
    try {
      const me = req.user!.id;
      const [asGm, asPlayer] = await Promise.all([roomService.getRoomsByGM(me), roomService.getRoomsByPlayer(me)]);
      const unique = [...new Map([...asGm, ...asPlayer].map((r) => [r.id, r])).values()];
      return res.json({ ok: true, rooms: await summaries(unique) });
    } catch (err) {
      return fail(res, err);
    }
  },

  /** GET /api/rooms/gm/:gmId et /player/:playerId : uniquement pour soi-même. */
  async listOwn(req: Request, res: Response) {
    const target = routeParam(req.params.gmId ?? req.params.playerId);
    if (target !== req.user!.id) return res.status(403).json({ ok: false, error: 'Accès refusé' });
    return RoomController.listMine(req, res);
  },

  /** GET /api/rooms/:roomId : une table privée n'existe que pour ses membres (404 sinon). */
  async getById(req: Request, res: Response) {
    try {
      const roomId = routeParam(req.params.roomId);
      if (!UUID_RE.test(roomId)) return bad(res, 'roomId invalide');
      const room = await roomService.getRoomById(roomId);
      const me = req.user!.id;
      if (!room || (room.isPrivate && !isRoomMember(room, me))) {
        return res.status(404).json({ ok: false, error: 'Room non trouvée' });
      }
      const protectedIds = await roomService.passwordProtectedIds([room.id]);
      return res.json({ ok: true, room: toRoomDetailDto(room, me, { requiresPassword: protectedIds.has(room.id) }) });
    } catch (err) {
      return fail(res, err);
    }
  },

  /**
   * POST /api/rooms/:roomId/players
   *  - soi-même : rejoindre (mot de passe exigé s'il y en a un), toujours en tant que `player` ;
   *  - un autre utilisateur, ou le rôle `gm` : réservé au MJ de la table.
   */
  async addPlayer(req: Request, res: Response) {
    try {
      const roomId = routeParam(req.params.roomId);
      if (!UUID_RE.test(roomId)) return bad(res, 'roomId invalide');
      const { userId, role = 'player', password, character } = req.body ?? {};
      if (role !== 'player' && role !== 'gm') return bad(res, 'role invalide');
      if (userId !== undefined && (typeof userId !== 'string' || !UUID_RE.test(userId))) return bad(res, 'userId invalide');
      if (character !== undefined && (typeof character !== 'object' || character === null || Buffer.byteLength(JSON.stringify(character)) > MAX_CHARACTER_BYTES)) {
        return bad(res, 'Fiche de personnage invalide ou trop volumineuse');
      }

      const room = await roomService.getRoomById(roomId);
      if (!room) return res.status(404).json({ ok: false, error: 'Room non trouvée' });

      const me = req.user!.id;
      const iAmGm = room.gm?.id === me || room.players.some((p) => p.user?.id === me && p.role === 'gm');
      const target = userId ?? me;

      if ((target !== me || role === 'gm') && !iAmGm) {
        return res.status(403).json({ ok: false, error: 'Seul le MJ peut ajouter un autre joueur ou un co-MJ' });
      }
      if (!iAmGm && !(await roomService.checkJoinPassword(roomId, password))) {
        return res.status(403).json({ ok: false, error: 'Mot de passe incorrect' });
      }

      const player = await roomService.addPlayerToRoom(roomId, target, character, role);

      // Annonce aux abonnés de la table. Au mieux : l'inscription est déjà enregistrée, un échec ici ne l'annule pas.
      try {
        await AppDataSource.transaction((m) =>
          appendEvent(m, {
            realmId: defaultRealmId(),
            type: 'table.joined',
            actorId: target,
            data: { userId: target, userName: player.user?.name ?? 'Joueur' },
            targets: [{ kind: 'table', tableId: roomId }],
          }),
        );
      } catch (eventError) {
        console.error('[ROOMS] table.joined non enregistré :', eventError);
      }

      return res.status(201).json({ ok: true, player: toPlayerDto(player, { includeCharacter: true }) });
    } catch (err) {
      return fail(res, err);
    }
  },
};
