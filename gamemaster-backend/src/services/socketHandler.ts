/**
 * [DEV SENIOR] Handler Socket.io - gestion des connexions, événements et stats WebSocket.
 * - Centralise la logique temps réel, sécurité et monitoring des sessions.
 * - Adapter la configuration selon les besoins métier et la charge attendue.
 */

// [IMPORTS] Import des modules nécessaires pour la gestion des sockets et des services
import { Server, Socket } from 'socket.io';
import { RoomService } from './roomService.js';
import { ScenarioService } from './scenarioService.js';
import { RoomError } from './roomErrors.js';
import { InvalidRoomPasswordError } from './roomPassword.js';
import { toPlayerDto } from '../dto/room.js';

const roomService = new RoomService();

/**
 * Message d'erreur à renvoyer au client. En production : uniquement les erreurs métier (RoomError...), jamais le
 * détail d'une erreur interne (SQL, chemins). Hors production : le détail, utile au développement.
 */
function safeMessage(error: unknown): string {
  if (error instanceof RoomError || error instanceof InvalidRoomPasswordError) return error.message;
  return process.env.NODE_ENV === 'production' ? 'Erreur serveur' : String((error as Error)?.message ?? error);
}

/** Taille maximale d'une fiche de personnage reçue du client (octets, JSON). */
const MAX_CHARACTER_BYTES = 200_000;
const scenarioService = new ScenarioService();

// Gestion des connexions WebSocket pour GameMaster L5R
type UserInfo = {
  userId: string;
  roomId: string;
  userType: 'gm' | 'player';
  userName: string;
  connectedAt: Date;
};

function toClientRoom(room: any) {
  return {
    id: room.id,
    name: room.name,
    gmId: room.gm?.id ?? '',
    gmName: room.gm?.name ?? '',
    maxPlayers: room.maxPlayers ?? 6,
    isPublic: !room.isPrivate,
    players: Array.isArray(room.players)
      ? room.players.map((player: any) => ({
          id: player.user?.id ?? player.id,
          name: player.user?.name ?? 'Joueur',
          characterName: player.character?.name ?? player.character?.nom ?? undefined
        }))
      : [],
    createdAt: room.createdAt instanceof Date ? room.createdAt.toISOString() : String(room.createdAt ?? '')
  };
}

function socketHandler(io: Server, wsAuth: any) {
  // Map pour associer les socket IDs aux users
  const connectedUsers = new Map<string, UserInfo>();

  io.on('connection', (socket) => {
  // Utilisation de socket.data pour stocker les infos utilisateur (Socket.IO v4+)
  const userData = (socket as any).data?.userData || { userId: socket.id, userName: 'Guest', authenticated: false };
    const ip = socket.handshake.address;
    
    console.log(`Nouvelle connexion WebSocket: ${socket.id} (${userData.userName}) - IP: ${ip}`);
    
    // Rejoindre une room
    // =============================
    // Compatibilité JDR-test (front GitHub Pages)
    // Implémente les événements utilisés par le front:
    // - create-room (ack)
    // - list-rooms (ack)
    // - find-room (ack)
    // - join-room (ack)
    // - chat (broadcast)
    // - dice (broadcast)
    // Ces événements cohabitent avec les événements natifs existants.
    // =============================

    // Créer une room (ack via callback). L'identité du GM vient du JWT, jamais du payload client.
    socket.on('create-room', async (data, callback) => {
      try {
        const { name, maxPlayers = 6, isPublic = true, scenarioId, generateScenario, generateOptions, password } = data || {};
        if (!name || !userData?.authenticated || !userData.userId) {
          return callback && callback({ ok: false, error: 'Authentification requise' });
        }
        if (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > 100) {
          return callback && callback({ ok: false, error: 'Nom de table invalide (1 à 100 caractères)' });
        }

        let scenarioEntityId: string | undefined = undefined;
        if (scenarioId) {
          scenarioEntityId = scenarioId;
        } else if (generateScenario || generateOptions) {
          scenarioService.generate(generateOptions || {});
        }

        const room = await roomService.createRoom({
          name: String(name).trim(),
          gmId: userData.userId,
          scenarioId: scenarioEntityId,
          isPrivate: !isPublic,
          password: password ?? null,
          maxPlayers: Math.max(1, Math.min(12, Number(maxPlayers) || 6))
        });

        const clientRoom = toClientRoom(room);
        // Une salle privée n'est annoncée qu'à son créateur : pas de diffusion à tous les clients connectés.
        if (room.isPrivate) socket.emit('room-created', clientRoom);
        else io.emit('room-created', clientRoom);
        callback && callback({ ok: true, room: clientRoom });
      } catch (error) {
        console.error('Erreur create-room:', error);
        callback && callback({ ok: false, error: safeMessage(error) });
      }
    });

    // Lister les rooms publiques (ack)
    socket.on('list-rooms', async (callback) => {
      try {
        const rooms = await roomService.getPublicRooms();
        callback && callback({ ok: true, rooms: rooms.map(toClientRoom) });
      } catch (error) {
        console.error('Erreur list-rooms:', error);
        callback && callback({ ok: false, error: safeMessage(error) });
      }
    });

    // Chercher une room par ID (ack)
    socket.on('find-room', async (roomId, callback) => {
      try {
        const room = await roomService.getRoomById(roomId);
        if (!room) return callback && callback({ ok: false, error: 'Session introuvable' });
        callback && callback({ ok: true, room: toClientRoom(room) });
      } catch (error) {
        console.error('Erreur find-room:', error);
        callback && callback({ ok: false, error: safeMessage(error) });
      }
    });
    socket.on('join-room', async (data, callback) => {
      try {
        const { roomId, character, characterName, password } = data || {};
        if (!userData?.authenticated || !userData.userId) {
          return callback && callback({ ok: false, error: 'Authentification requise' });
        }

        const userId = userData.userId as string;
        const userName = userData.userName as string;
        const room = await roomService.getRoomById(roomId);
        if (!room) {
          const errPayload = { type: 'ROOM_NOT_FOUND', message: 'Room non trouvée' };
          if (typeof callback === 'function') return callback({ ok: false, error: errPayload.message });
          socket.emit('error', errPayload);
          return;
        }

        // Vérifier si l'utilisateur est GM
        const isGM = room.gm && room.gm.id === userId;

  // Vérifier si l'utilisateur est déjà joueur dans la room
  let isPlayer = false;
  const playerRecord = await roomService.getPlayerInRoom(roomId, userId);
  isPlayer = !!playerRecord;

        // Si le joueur n'existe pas encore et que c'est un player, tenter l'ajout auto
        if (!isGM && !isPlayer) {
          try {
            // Mot de passe de la salle (s'il y en a un) : vérifié avant toute inscription.
            if (!(await roomService.checkJoinPassword(roomId, password))) {
              const message = 'Mot de passe incorrect';
              if (typeof callback === 'function') return callback({ ok: false, error: message });
              socket.emit('error', { type: 'BAD_PASSWORD', message });
              return;
            }
            await roomService.addPlayerToRoom(roomId, userId, character || (characterName ? { name: characterName } : null));
            isPlayer = true;
          } catch (e) {
            const errPayload = { type: 'JOIN_ERROR', message: safeMessage(e) };
            if (typeof callback === 'function') return callback({ ok: false, error: safeMessage(e) });
            socket.emit('error', errPayload);
            return;
          }
        }

        if (!isGM && !isPlayer) {
          const errPayload = { type: 'ACCESS_DENIED', message: 'Vous n\'êtes pas autorisé à rejoindre cette room' };
          if (typeof callback === 'function') return callback({ ok: false, error: errPayload.message });
          socket.emit('error', errPayload);
          return;
        }

        // Rejoindre la room Socket.IO
        socket.join(roomId);

        // Enregistrer la connexion
        connectedUsers.set(socket.id, {
          userId,
          roomId,
          userType: isGM ? 'gm' : 'player',
          userName,
          connectedAt: new Date()
        });

        console.log(`${userName} (${isGM ? 'GM' : 'Joueur'}) a rejoint la room ${room.name} (${roomId})`);

        // Recharger la room pour inclure les relations mises à jour après un éventuel ajout de joueur.
        const updatedRoom = await roomService.getRoomById(roomId);
        const clientRoom = toClientRoom(updatedRoom || room);

        socket.to(roomId).emit('user-joined', {
          userId,
          userName,
          userType: isGM ? 'gm' : 'player',
          room: clientRoom,
          timestamp: new Date()
        });

        const joinPayload = {
          success: true,
          room: clientRoom,
          userType: isGM ? 'gm' : 'player',
          timestamp: new Date()
        };

        if (typeof callback === 'function') {
          callback({ ok: true, room: clientRoom });
        } else {
          socket.emit('room-joined', joinPayload);
        }

      } catch (error) {
        console.error('Erreur lors de la connexion à la room:', error);
        if (typeof callback === 'function') return callback({ ok: false, error: safeMessage(error) });
        socket.emit('error', { type: 'JOIN_ERROR', message: safeMessage(error) });
      }
    });

    // Mettre à jour le personnage du joueur (compat sessions utilisateur)
    // Attendu: { roomId, userId, character }
    socket.on('update-character', async (data, callback) => {
      try {
        const { roomId, userId, character } = data || {};
        if (!roomId || !userId || !character) {
          return callback && callback({ ok: false, error: 'Paramètres manquants (roomId, userId, character)' });
        }

        const userInfo = connectedUsers.get(socket.id);
        // Autoriser GM à mettre à jour n'importe quel joueur, un joueur seulement lui-même
        const isAllowed = userInfo && userInfo.roomId === roomId && (userInfo.userType === 'gm' || userInfo.userId === userId);
        if (!isAllowed) {
          if (typeof callback === 'function') return callback({ ok: false, error: 'Accès refusé' });
          return socket.emit('error', { type: 'ACCESS_DENIED', message: 'Accès refusé' });
        }

        if (Buffer.byteLength(JSON.stringify(character)) > MAX_CHARACTER_BYTES) {
          return callback && callback({ ok: false, error: 'Fiche de personnage trop volumineuse' });
        }

        // Met à jour le personnage via PlayerInRoom
        const player = await roomService.getPlayerInRoom(roomId, userId);
        if (!player) {
          return callback && callback({ ok: false, error: 'Joueur introuvable dans la room' });
        }
  player.character = character;
  // Utilise le repository pour sauvegarder
  await roomService['playerRepo'].save(player);
  // L'entité `player` embarque `user` (hash du mot de passe) et `room` (mot de passe de la salle) : on ne diffuse
  // jamais l'entité, uniquement un DTO.
  const safePlayer = toPlayerDto(player, { includeCharacter: true });
  io.to(roomId).emit('character-updated', { roomId, player: safePlayer });
  callback && callback({ ok: true, player: safePlayer });

      } catch (error) {
        console.error('Erreur update-character:', error);
        if (typeof callback === 'function') return callback({ ok: false, error: safeMessage(error) });
        socket.emit('error', { type: 'CHARACTER_UPDATE_ERROR', message: safeMessage(error) });
      }
    });

    // Quitter une room
    socket.on('leave-room', (data) => {
      (async () => {
        try {
          const userInfo = connectedUsers.get(socket.id);
          if (!userInfo) return;

          const { roomId, userId } = userInfo;
          const room = await roomService.getRoomById(roomId);

          if (room) {
            // (updatePlayerConnection supprimé)
            // Notifier les autres utilisateurs
            socket.to(roomId).emit('user-left', {
              userId,
              userName: userInfo.userName,
              userType: userInfo.userType,
              room,
              timestamp: new Date()
            });
          }

          socket.leave(roomId);
          connectedUsers.delete(socket.id);

          console.log(`${userInfo.userName} a quitté la room ${roomId}`);

        } catch (error) {
          console.error('Erreur lors de la déconnexion de la room:', error);
        }
      })();
    });

    // Envoyer un message de chat
    socket.on('chat-message', async (data) => {
      try {
        const { roomId, message } = data;
        const userInfo = connectedUsers.get(socket.id);
        
        if (!userInfo) {
          socket.emit('error', { 
            type: 'NOT_CONNECTED',
            message: 'Vous devez être connecté à une room' 
          });
          return;
        }

        if (!message || message.trim().length === 0) {
          socket.emit('error', { 
            type: 'EMPTY_MESSAGE',
            message: 'Le message ne peut pas être vide' 
          });
          return;
        }

        if (message.length > 500) {
          socket.emit('error', { 
            type: 'MESSAGE_TOO_LONG',
            message: 'Le message est trop long (max 500 caractères)' 
          });
          return;
        }

        // Ici, tu peux stocker le message dans une table dédiée si tu veux la persistance
        const chatMessage = {
          roomId,
          userId: userInfo.userId,
          userName: userInfo.userName,
          text: message.trim(),
          timestamp: new Date()
        };

        // Diffuser le message à tous les utilisateurs de la room
        io.to(roomId).emit('chat-message', chatMessage);

      } catch (error) {
        console.error('Erreur lors de l\'envoi du message:', error);
        socket.emit('error', { 
          type: 'CHAT_ERROR',
          message: safeMessage(error)
        });
      }
    });

    // Compatibilité: événement 'chat' (JDR-test), avec identité imposée côté serveur.
    socket.on('chat', (data) => {
      try {
        const { roomId, message } = data || {};
        const userInfo = connectedUsers.get(socket.id);
        if (!userInfo || userInfo.roomId !== roomId || !message?.text) return;

        const safeMessage = {
          ...message,
          roomId,
          userId: userInfo.userId,
          userName: userInfo.userName,
          text: String(message.text).trim().slice(0, 500),
          timestamp: new Date().toISOString()
        };

        if (!safeMessage.text) return;
        io.to(roomId).emit('chat', safeMessage);
      } catch (error) {
        console.error('Erreur chat (compatibilité):', error);
      }
    });

    // Changer le statut de la room (GM seulement)
    socket.on('change-room-status', (data) => {
      try {
        const { roomId, status } = data;
        const userInfo = connectedUsers.get(socket.id);
        
        if (!userInfo || userInfo.userType !== 'gm') {
          socket.emit('error', { 
            type: 'GM_ONLY',
            message: 'Seul le GM peut changer le statut de la room' 
          });
          return;
        }

        const validStatuses = ['waiting', 'active', 'paused', 'completed'];
        if (!validStatuses.includes(status)) {
          socket.emit('error', { 
            type: 'INVALID_STATUS',
            message: 'Statut invalide' 
          });
          return;
        }

        // TODO: Implémenter updateRoomStatus avec TypeORM si besoin
        // Suppression de l'appel à toJSON obsolète
        io.to(roomId).emit('room-status-changed', {
          status,
          room: null,
          changedBy: userInfo.userName,
          timestamp: new Date()
        });

      } catch (error) {
        console.error('Erreur lors du changement de statut:', error);
        socket.emit('error', { 
          type: 'STATUS_ERROR',
          message: safeMessage(error)
        });
      }
    });

    // Actions spécifiques au GM
    socket.on('gm-action', (data) => {
      try {
        const userInfo = connectedUsers.get(socket.id);
        
        if (!userInfo || userInfo.userType !== 'gm') {
          socket.emit('error', { 
            type: 'GM_ONLY',
            message: 'Action réservée au GM' 
          });
          return;
        }

        const { roomId, action, payload } = data;

        // Valider l'action
        const validActions = [
          'scene-change', 'npc-action', 'initiative-update', 
          'condition-add', 'condition-remove', 'game-update'
        ];
        
        if (!validActions.includes(action)) {
          socket.emit('error', { 
            type: 'INVALID_ACTION',
            message: 'Action GM invalide' 
          });
          return;
        }

        // Diffuser l'action du GM à tous les joueurs
        socket.to(roomId).emit('gm-action', {
          action,
          payload,
          gmName: userInfo.userName,
          timestamp: new Date()
        });

        console.log(`Action GM ${action} dans la room ${roomId} par ${userInfo.userName}`);

      } catch (error) {
        console.error('Erreur lors de l\'action GM:', error);
        socket.emit('error', { 
          type: 'GM_ACTION_ERROR',
          message: safeMessage(error)
        });
      }
    });

    // Définir la scène courante du scénario (GM seulement)
    // Attendu: { roomId, sceneIndex?: number, title?: string }
    socket.on('set-current-scene', (data, callback) => {
      try {
        const userInfo = connectedUsers.get(socket.id);
        if (!userInfo || userInfo.userType !== 'gm') {
          if (typeof callback === 'function') return callback({ ok: false, error: 'Action réservée au GM' });
          return socket.emit('error', { type: 'GM_ONLY', message: 'Action réservée au GM' });
        }

        const { roomId, sceneIndex, title } = data || {};
        // TODO: Refaire la logique de scène avec TypeORM (stub temporaire)
        io.to(roomId).emit('scene-changed', {
          roomId,
          currentScene: null,
          history: []
        });

  if (typeof callback === 'function') return callback({ ok: true });

      } catch (error) {
        console.error('Erreur set-current-scene:', error);
  if (typeof callback === 'function') return callback({ ok: false, error: safeMessage(error) });
  socket.emit('error', { type: 'SCENE_SET_ERROR', message: safeMessage(error) });
      }
    });

    // Actions des joueurs
    socket.on('player-action', (data) => {
      try {
        const userInfo = connectedUsers.get(socket.id);
        
        if (!userInfo || userInfo.userType !== 'player') {
          socket.emit('error', { 
            type: 'PLAYER_ONLY',
            message: 'Action réservée aux joueurs' 
          });
          return;
        }

        const { roomId, action, payload } = data;

        // Valider l'action
        const validActions = [
          'roll-dice', 'use-skill', 'cast-spell', 'attack', 
          'defend', 'move', 'interact', 'initiative'
        ];
        
        if (!validActions.includes(action)) {
          socket.emit('error', { 
            type: 'INVALID_ACTION',
            message: 'Action joueur invalide' 
          });
          return;
        }

        // Diffuser l'action du joueur au GM et aux autres joueurs
        socket.to(roomId).emit('player-action', {
          playerId: userInfo.userId,
          playerName: userInfo.userName,
          action,
          payload,
          timestamp: new Date()
        });

        console.log(`Action joueur ${action} de ${userInfo.userName} dans la room ${roomId}`);

      } catch (error) {
        console.error('Erreur lors de l\'action joueur:', error);
        socket.emit('error', { 
          type: 'PLAYER_ACTION_ERROR',
          message: safeMessage(error)
        });
      }
    });

    // Lancer des dés
    socket.on('roll-dice', (data) => {
      try {
        const userInfo = connectedUsers.get(socket.id);
        if (!userInfo) return;

        const { roomId, diceType, numberOfDice, modifier = 0, description = '', isPrivate = false } = data;

        // Validation
        if (!diceType || ![2, 4, 6, 8, 10, 12, 20, 100].includes(diceType)) {
          socket.emit('error', { 
            type: 'INVALID_DICE',
            message: 'Type de dé invalide' 
          });
          return;
        }

        if (!numberOfDice || numberOfDice < 1 || numberOfDice > 100) {
          socket.emit('error', { 
            type: 'INVALID_DICE_COUNT',
            message: 'Nombre de dés invalide (1-100)' 
          });
          return;
        }

        if (modifier < -100 || modifier > 100) {
          socket.emit('error', { 
            type: 'INVALID_MODIFIER',
            message: 'Modificateur invalide (-100 à +100)' 
          });
          return;
        }

        // Simuler le lancer de dés
        const results = [];
        let total = 0;

        for (let i = 0; i < numberOfDice; i++) {
          const roll = Math.floor(Math.random() * diceType) + 1;
          results.push(roll);
          total += roll;
        }

        total += modifier;

        const rollResult = {
          rollerId: userInfo.userId,
          rollerName: userInfo.userName,
          rollerType: userInfo.userType,
          diceType,
          numberOfDice,
          modifier,
          results,
          total,
          description: description.trim(),
          isPrivate,
          timestamp: new Date()
        };

        // Diffuser le résultat
        if (isPrivate && userInfo.userType === 'player') {
          // Jet privé : seulement au joueur et au GM
          socket.emit('dice-rolled', rollResult);
          // Trouver le socket du GM et lui envoyer
          for (const [socketId, user] of connectedUsers.entries()) {
            if (user.roomId === roomId && user.userType === 'gm') {
              io.to(socketId).emit('dice-rolled', rollResult);
              break;
            }
          }
        } else {
          // Jet public : à tous les utilisateurs de la room
          io.to(roomId).emit('dice-rolled', rollResult);
        }

        console.log(`${userInfo.userName} a lancé ${numberOfDice}d${diceType}${modifier >= 0 ? '+' : ''}${modifier}: ${total}${isPrivate ? ' (privé)' : ''}`);

      } catch (error) {
        console.error('Erreur lors du lancer de dés:', error);
        socket.emit('error', { 
          type: 'DICE_ERROR',
          message: safeMessage(error)
        });
      }
    });

    // Compatibilité: événement 'dice' (JDR-test), limité à la room réellement rejointe.
    socket.on('dice', (data) => {
      try {
        const { roomId, roll } = data || {};
        const userInfo = connectedUsers.get(socket.id);
        if (!userInfo || userInfo.roomId !== roomId || !roll) return;

        io.to(roomId).emit('dice', {
          ...roll,
          roomId,
          userId: userInfo.userId,
          userName: userInfo.userName,
          timestamp: new Date().toISOString()
        });
      } catch (error) {
        console.error('Erreur dice (compatibilité):', error);
      }
    });

    // Ping/Pong pour maintenir la connexion
    socket.on('ping', () => {
      socket.emit('pong', { timestamp: new Date() });
    });

    // Obtenir les utilisateurs connectés dans une room
    socket.on('get-room-users', (data) => {
      try {
        const { roomId } = data;
        const userInfo = connectedUsers.get(socket.id);
        
        if (!userInfo || userInfo.roomId !== roomId) {
          socket.emit('error', { 
            type: 'ACCESS_DENIED',
            message: 'Vous n\'êtes pas dans cette room' 
          });
          return;
        }

        const roomUsers = Array.from(connectedUsers.values())
          .filter(user => user.roomId === roomId)
          .map(user => ({
            userId: user.userId,
            userName: user.userName,
            userType: user.userType,
            connectedAt: user.connectedAt
          }));

        socket.emit('room-users', {
          roomId,
          users: roomUsers,
          timestamp: new Date()
        });

      } catch (error) {
        console.error('Erreur récupération utilisateurs room:', error);
        socket.emit('error', { 
          type: 'USERS_ERROR',
          message: safeMessage(error)
        });
      }
    });

    // Déconnexion : notification métier + nettoyage du compteur de sécurité.
    socket.on('disconnect', (reason) => {
      try {
        if (wsAuth) {
          wsAuth.onDisconnect(socket);
        }
        const userInfo = connectedUsers.get(socket.id);
        
        if (userInfo) {
          const { roomId, userId, userName } = userInfo;
          // TODO: Mettre à jour le statut de connexion dans la BDD si besoin
          // Suppression de l'appel à toJSON et updatePlayerConnection
          socket.to(roomId).emit('user-disconnected', {
            userId,
            userName,
            userType: userInfo.userType,
            room: null,
            reason: reason,
            timestamp: new Date()
          });

          connectedUsers.delete(socket.id);
          console.log(`${userName} s'est déconnecté de la room ${roomId} (raison: ${reason})`);
        }

        console.log(`Connexion fermée: ${socket.id} (raison: ${reason})`);

      } catch (error) {
        console.error('Erreur lors de la déconnexion:', error);
      }
    });
  });

  // Fonction utilitaire pour obtenir les statistiques des connexions
  // Fonction utilitaire pour obtenir les statistiques des connexions
  function getConnectionStats() {
    const stats = {
      totalConnections: connectedUsers.size,
      connectionsByRoom: {} as { [roomId: string]: number },
      connectionsByType: { gm: 0, player: 0 },
      connectionsDetails: [] as Array<{
        socketId: string;
        userId: string;
        userName: string;
        userType: 'gm' | 'player';
        roomId: string;
        connectedAt: Date;
        connectedDuration: number;
      }>
    };

    for (const [socketId, userInfo] of connectedUsers.entries()) {
      // Par room
      if (userInfo.roomId) {
        const roomId = userInfo.roomId as string;
        if (typeof stats.connectionsByRoom[roomId] !== 'number') {
          stats.connectionsByRoom[roomId] = 0;
        }
        stats.connectionsByRoom[roomId]!++;
      }

      // Par type
      stats.connectionsByType[userInfo.userType]++;

      // Détails
      stats.connectionsDetails.push({
        socketId,
        userId: userInfo.userId,
        userName: userInfo.userName,
        userType: userInfo.userType,
        roomId: userInfo.roomId,
        connectedAt: userInfo.connectedAt,
        connectedDuration: new Date().getTime() - userInfo.connectedAt.getTime()
      });
    }

    return stats;
  }

  // Heartbeat pour nettoyer les connexions fantômes
  setInterval(() => {
    const now = new Date();
    for (const [socketId, userInfo] of connectedUsers.entries()) {
      const socket = io.sockets.sockets.get(socketId);
      if (!socket || !socket.connected) {
        console.log(`Nettoyage connexion fantôme: ${userInfo.userName} (${socketId})`);
        connectedUsers.delete(socketId);
        
        // Mettre à jour le statut dans la room
        // TODO: Nettoyage du statut de connexion dans la BDD si besoin
      }
    }
  }, 60000); // Toutes les 60 secondes

  console.log('Gestionnaire WebSocket GameMaster L5R initialisé');
// Fin du fichier

}
// Fin de socketHandler

export default socketHandler;