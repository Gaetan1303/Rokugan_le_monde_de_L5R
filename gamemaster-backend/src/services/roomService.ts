

// Nouvelle version RoomService pour TypeORM
import { AppDataSource } from '../data-source.js';
import { Room } from '../models/Room.js';
import { PlayerInRoom } from '../models/PlayerInRoom.js';
import { User } from '../models/User.js';
import { Scenario } from '../models/Scenario.js';
import { Repository } from 'typeorm';
import { hashRoomPassword, verifyRoomPassword } from './roomPassword.js';
import { RoomError } from './roomErrors.js';

export class RoomService {
  // Récupère un joueur dans une room (PlayerInRoom) par roomId et userId
  async getPlayerInRoom(roomId: string, userId: string): Promise<PlayerInRoom | null> {
    return await this.playerRepo.findOne({ where: { room: { id: roomId }, user: { id: userId } }, relations: ['user', 'room'] });
  }
  private roomRepo: Repository<Room>;
  private playerRepo: Repository<PlayerInRoom>;
  private userRepo: Repository<User>;
  private scenarioRepo: Repository<Scenario>;

  constructor() {
    this.roomRepo = AppDataSource.getRepository(Room);
    this.playerRepo = AppDataSource.getRepository(PlayerInRoom);
    this.userRepo = AppDataSource.getRepository(User);
    this.scenarioRepo = AppDataSource.getRepository(Scenario);
  }

  async createRoom({ name, gmId, scenarioId, isPrivate = false, password = null, maxPlayers = 6 }: {
    name: string;
    gmId: string;
    scenarioId?: string;
    isPrivate?: boolean;
    password?: string | null;
    maxPlayers?: number;
  }): Promise<Room> {
    const gm = await this.userRepo.findOneBy({ id: gmId });
    if (!gm) throw new RoomError('NOT_FOUND', 'Utilisateur introuvable');
    let scenario: Scenario | undefined = undefined;
    if (scenarioId) {
      // findOneBy retourne Scenario | null, donc on convertit null en undefined
      const found = await this.scenarioRepo.findOneBy({ id: scenarioId });
      scenario = found === null ? undefined : found;
    }
    // Le mot de passe n'est JAMAIS stocké en clair (lève InvalidRoomPasswordError s'il est invalide).
    const passwordHash = await hashRoomPassword(password);
    const room = this.roomRepo.create({
      name,
      gm,
      scenario,
      isPrivate: !!isPrivate,
      password: passwordHash,
      status: 'waiting',
      currentScene: 0,
      scenesHistory: [],
      maxPlayers: Math.max(1, Math.min(12, Math.trunc(Number(maxPlayers)) || 6))
    });
    return await this.roomRepo.save(room);
  }

  /**
   * Rôle d'un utilisateur dans une table : `gm`, `player`, ou `null` s'il n'en est pas membre.
   * `exists` distingue « table inconnue » de « table existante dont je ne suis pas membre ».
   */
  async getTableRole(roomId: string, userId: string): Promise<{ exists: boolean; role: 'gm' | 'player' | null }> {
    const room = await this.roomRepo.findOne({ where: { id: roomId }, relations: ['gm'] });
    if (!room) return { exists: false, role: null };
    if (room.gm?.id === userId) return { exists: true, role: 'gm' };
    const membership = await this.getPlayerInRoom(roomId, userId);
    if (!membership) return { exists: true, role: null };
    return { exists: true, role: membership.role === 'gm' ? 'gm' : 'player' };
  }

  /** Identifiant du MJ d'une table (le créateur n'a pas forcément de ligne PlayerInRoom). */
  async getGmId(roomId: string): Promise<string | null> {
    const room = await this.roomRepo.findOne({ where: { id: roomId }, relations: ['gm'] });
    return room?.gm?.id ?? null;
  }

  async getRoomById(roomId: string): Promise<Room | null> {
    return await this.roomRepo.findOne({
      where: { id: roomId },
      relations: ['gm', 'scenario', 'players', 'players.user']
    });
  }

  async getAllRooms(): Promise<Room[]> {
    return await this.roomRepo.find({ relations: ['gm', 'scenario', 'players', 'players.user'] });
  }

  async getPublicRooms(): Promise<Room[]> {
    return await this.roomRepo.find({ where: { isPrivate: false }, relations: ['gm', 'scenario', 'players', 'players.user'] });
  }

  async getRoomsByGM(gmId: string): Promise<Room[]> {
    return await this.roomRepo.find({ where: { gm: { id: gmId } }, relations: ['gm', 'scenario', 'players', 'players.user'] });
  }

  async getRoomsByPlayer(playerId: string): Promise<Room[]> {
  const playerRooms = await this.playerRepo.find({ where: { user: { id: playerId } }, relations: ['room'] });
  // getRoomById peut retourner null, donc on filtre les nulls
  const rooms = await Promise.all(playerRooms.map(async pr => await this.getRoomById(pr.room.id)));
  return rooms.filter((r): r is Room => r !== null);
  }

  async deleteRoom(roomId: string): Promise<boolean> {
  const res = await this.roomRepo.delete(roomId);
  return (res.affected ?? 0) > 0;
  }

  async addPlayerToRoom(roomId: string, userId: string, character?: any, role: 'player' | 'gm' = 'player'): Promise<PlayerInRoom> {
    const room = await this.roomRepo.findOne({ where: { id: roomId }, relations: ['gm'] });
    if (!room) throw new RoomError('NOT_FOUND', 'Room non trouvée');
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new RoomError('NOT_FOUND', 'Utilisateur introuvable');

    if (room.gm?.id === userId || (await this.getPlayerInRoom(roomId, userId))) {
      throw new RoomError('ALREADY_MEMBER', 'Déjà présent dans cette salle');
    }
    if (role === 'player') {
      const current = await this.playerRepo.count({ where: { room: { id: roomId }, role: 'player' } });
      if (current >= room.maxPlayers) throw new RoomError('ROOM_FULL', 'La salle est pleine');
    }
    const player = this.playerRepo.create({ room, user, character, role, joinedAt: new Date() });
    return await this.playerRepo.save(player);
  }

  /**
   * Vérifie le mot de passe d'entrée d'une salle. Sans mot de passe défini : toujours autorisé.
   * Migre au passage un ancien mot de passe en clair vers un hash bcrypt.
   */
  async checkJoinPassword(roomId: string, provided: unknown): Promise<boolean> {
    const row = await this.roomRepo
      .createQueryBuilder('room')
      .select(['room.id'])
      .addSelect('room.password')
      .where('room.id = :id', { id: roomId })
      .getOne();
    if (!row) throw new RoomError('NOT_FOUND', 'Room non trouvée');
    const check = await verifyRoomPassword(row.password, provided);
    if (check.ok && check.needsUpgrade) {
      await this.roomRepo.update({ id: roomId }, { password: await hashRoomPassword(provided) });
    }
    return check.ok;
  }

  /** Parmi ces salles, lesquelles exigent un mot de passe (sans jamais le charger). */
  async passwordProtectedIds(roomIds: string[]): Promise<Set<string>> {
    if (roomIds.length === 0) return new Set();
    const rows = await this.roomRepo
      .createQueryBuilder('room')
      .select('room.id', 'id')
      .where('room.id IN (:...ids)', { ids: roomIds })
      .andWhere("room.password IS NOT NULL AND room.password <> ''")
      .getRawMany<{ id: string }>();
    return new Set(rows.map((r) => r.id));
  }

  async removePlayerFromRoom(roomId: string, userId: string): Promise<boolean> {
    const player = await this.playerRepo.findOne({ where: { room: { id: roomId }, user: { id: userId } } });
    if (!player) return false;
    await this.playerRepo.remove(player);
    return true;
  }

  async updateRoomStatus(roomId: string, status: 'waiting' | 'active' | 'paused' | 'completed'): Promise<Room | null> {
    const room = await this.getRoomById(roomId);
    if (!room) throw new Error('Room non trouvée');
    room.status = status;
    return await this.roomRepo.save(room);
  }

  async getStats() {
    const rooms = await this.getAllRooms();
    // On ne peut plus compter room.players car la propriété n'existe plus directement sur Room (relation via PlayerInRoom)
    // On compte les PlayerInRoom associés à chaque room
    const playerCounts = await Promise.all(
      rooms.map(async room => {
        const count = await this.playerRepo.count({ where: { room: { id: room.id } } });
        return count;
      })
    );
    return {
      totalRooms: rooms.length,
      publicRooms: rooms.filter(r => !r.isPrivate).length,
      privateRooms: rooms.filter(r => r.isPrivate).length,
      activeRooms: rooms.filter(r => r.status === 'active').length,
      waitingRooms: rooms.filter(r => r.status === 'waiting').length,
      pausedRooms: rooms.filter(r => r.status === 'paused').length,
      completedRooms: rooms.filter(r => r.status === 'completed').length,
      totalPlayers: playerCounts.reduce((sum, c) => sum + c, 0)
    };
  }
}

// Singleton
export const roomService = new RoomService();