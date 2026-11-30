import bcrypt from 'bcrypt';
import { createHash, timingSafeEqual } from 'node:crypto';

/** bcrypt ne lit que les 72 premiers octets : on refuse plus long plutôt que de tronquer en silence. */
export const ROOM_PASSWORD_MIN = 4;
export const ROOM_PASSWORD_MAX = 72;

const BCRYPT_RE = /^\$2[aby]\$\d{2}\$.{53}$/;
export const isBcryptHash = (value: string): boolean => BCRYPT_RE.test(value);

export class InvalidRoomPasswordError extends Error {
  constructor() {
    super(`Le mot de passe de la salle doit faire entre ${ROOM_PASSWORD_MIN} et ${ROOM_PASSWORD_MAX} caractères`);
    this.name = 'InvalidRoomPasswordError';
  }
}

/** Hache un mot de passe de salle. Vide ou absent → `null` (pas de mot de passe). */
export async function hashRoomPassword(plain: unknown): Promise<string | null> {
  if (plain === undefined || plain === null || plain === '') return null;
  if (typeof plain !== 'string' || plain.length < ROOM_PASSWORD_MIN || Buffer.byteLength(plain) > ROOM_PASSWORD_MAX) {
    throw new InvalidRoomPasswordError();
  }
  return bcrypt.hash(plain, 10);
}

export interface PasswordCheck {
  ok: boolean;
  /** Vrai si le mot de passe stocké était en clair (ancien format) : à remplacer par un hash. */
  needsUpgrade: boolean;
}

/** Compare en temps constant. Gère les anciens mots de passe en clair d'avant ce correctif. */
export async function verifyRoomPassword(stored: string | null | undefined, provided: unknown): Promise<PasswordCheck> {
  if (stored === null || stored === undefined || stored === '') return { ok: true, needsUpgrade: false };
  if (typeof provided !== 'string' || provided.length === 0 || provided.length > 1024) return { ok: false, needsUpgrade: false };
  if (isBcryptHash(stored)) return { ok: await bcrypt.compare(provided, stored), needsUpgrade: false };
  // Ancien format : comparaison en temps constant via empreintes de même longueur.
  const a = createHash('sha256').update(stored).digest();
  const b = createHash('sha256').update(provided).digest();
  const ok = timingSafeEqual(a, b);
  return { ok, needsUpgrade: ok };
}
