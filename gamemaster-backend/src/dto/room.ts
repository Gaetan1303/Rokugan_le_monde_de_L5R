/**
 * Objets de sortie (DTO) pour les tables. RÈGLE : aucune entité TypeORM ne quitte le serveur
 * (res.json, io.emit) sans passer par une de ces fonctions. Elles ne copient QUE des champs
 * explicitement listés : un champ ajouté plus tard à l'entité n'est donc jamais exposé par accident.
 */

export interface UserPublicDto {
  id: string;
  name: string;
}

export interface PlayerDto {
  id: string;
  role: 'player' | 'gm';
  joinedAt?: string;
  user: UserPublicDto;
  /** Fiche du personnage : réservée aux membres de la table. */
  character?: unknown;
}

export interface RoomSummaryDto {
  id: string;
  name: string;
  status: string;
  isPrivate: boolean;
  /** Vrai si un mot de passe est exigé pour rejoindre. Le mot de passe lui-même n'est jamais exposé. */
  requiresPassword: boolean;
  maxPlayers: number;
  playerCount: number;
  currentScene: number;
  gm: UserPublicDto;
  /** Résumé seulement : le scénario complet (PNJ, intrigues) est réservé au MJ. */
  scenario: { id: string; title: string; synopsis?: string } | null;
  createdAt?: string;
}

export interface RoomDetailDto extends RoomSummaryDto {
  scenesHistory: number[];
  players: PlayerDto[];
}

const iso = (d: unknown): string | undefined =>
  d instanceof Date ? d.toISOString() : typeof d === 'string' ? d : undefined;

export const toUserPublicDto = (u: any): UserPublicDto => ({ id: String(u?.id ?? ''), name: String(u?.name ?? 'Joueur') });

export function toPlayerDto(p: any, opts: { includeCharacter: boolean }): PlayerDto {
  return {
    id: String(p?.id ?? ''),
    role: p?.role === 'gm' ? 'gm' : 'player',
    joinedAt: iso(p?.joinedAt),
    user: toUserPublicDto(p?.user),
    ...(opts.includeCharacter && p?.character !== undefined ? { character: p.character } : {}),
  };
}

export function toRoomSummaryDto(room: any, opts: { requiresPassword: boolean }): RoomSummaryDto {
  const players: any[] = Array.isArray(room?.players) ? room.players : [];
  return {
    id: String(room.id),
    name: String(room.name),
    status: String(room.status),
    isPrivate: !!room.isPrivate,
    requiresPassword: opts.requiresPassword,
    maxPlayers: Number(room.maxPlayers ?? 6),
    playerCount: players.filter((p) => p?.role !== 'gm').length,
    currentScene: Number(room.currentScene ?? 0),
    gm: toUserPublicDto(room.gm),
    scenario: room.scenario
      ? {
          id: String(room.scenario.id),
          title: String(room.scenario.title),
          ...(room.scenario.synopsis ? { synopsis: String(room.scenario.synopsis) } : {}),
        }
      : null,
    createdAt: iso(room.createdAt),
  };
}

/** Un utilisateur est « membre » s'il est le MJ ou a une ligne PlayerInRoom. */
export function isRoomMember(room: any, userId: string): boolean {
  if (room?.gm?.id === userId) return true;
  return Array.isArray(room?.players) && room.players.some((p: any) => p?.user?.id === userId);
}

export function toRoomDetailDto(room: any, viewerId: string, opts: { requiresPassword: boolean }): RoomDetailDto {
  const member = isRoomMember(room, viewerId);
  const players: any[] = Array.isArray(room?.players) ? room.players : [];
  return {
    ...toRoomSummaryDto(room, opts),
    scenesHistory: Array.isArray(room?.scenesHistory) ? room.scenesHistory.map(Number) : [],
    // Les fiches de personnage ne sont montrées qu'aux membres de la table.
    players: players.map((p) => toPlayerDto(p, { includeCharacter: member })),
  };
}
