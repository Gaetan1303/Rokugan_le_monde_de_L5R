export type RoomErrorCode = 'NOT_FOUND' | 'ROOM_FULL' | 'ALREADY_MEMBER' | 'BAD_PASSWORD' | 'FORBIDDEN' | 'INVALID';

/** Erreur métier dont le message est sûr à montrer au client (contrairement aux erreurs internes). */
export class RoomError extends Error {
  constructor(public readonly code: RoomErrorCode, message: string) {
    super(message);
    this.name = 'RoomError';
  }
}

export const ROOM_ERROR_HTTP_STATUS: Record<RoomErrorCode, number> = {
  NOT_FOUND: 404,
  ROOM_FULL: 409,
  ALREADY_MEMBER: 409,
  BAD_PASSWORD: 403,
  FORBIDDEN: 403,
  INVALID: 400,
};
