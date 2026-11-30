import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toRoomSummaryDto, toRoomDetailDto, toPlayerDto, isRoomMember } from '../src/dto/room.js';

// Entités « polluées » comme celles que TypeORM peut renvoyer : hash de mot de passe, mot de passe de salle, etc.
const hash = '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ012345';
const user = (id: string, name: string) => ({ id, name, email: `${name}@x.fr`, password: hash, role: 'joueur' });
const room = () => ({
  id: 'r1', name: 'Table', status: 'waiting', isPrivate: true, password: 'secret-en-clair', maxPlayers: 4, currentScene: 2,
  scenesHistory: [0, 1], createdAt: new Date('2026-11-01T10:00:00Z'),
  gm: user('gm1', 'MJ'),
  scenario: { id: 's1', title: 'Le Lotus', synopsis: 'Une intrigue', plot: 'SECRET : le daimyo est coupable', pnj: [{ name: 'Traître' }] },
  players: [
    { id: 'p1', role: 'player', joinedAt: new Date(), user: user('u1', 'Alice'), character: { name: 'Doji Alice', notes: 'fiche privée' }, room: { password: 'x' } },
    { id: 'p2', role: 'player', joinedAt: new Date(), user: user('u2', 'Bob'), character: { name: 'Bayushi Bob' } },
  ],
});

test('le DTO ne contient jamais hash, mot de passe, email ni secrets du scénario', () => {
  const json = JSON.stringify(toRoomDetailDto(room(), 'u1', { requiresPassword: true }));
  for (const forbidden of ['password', '$2b$', 'secret-en-clair', '@x.fr', 'SECRET', 'Traître', 'plot', 'pnj', '"email"']) {
    assert.ok(!json.includes(forbidden), `fuite : « ${forbidden} » présent dans le DTO`);
  }
});

test('le résumé n’expose que des champs listés explicitement', () => {
  const dto = toRoomSummaryDto(room(), { requiresPassword: true });
  assert.deepEqual(Object.keys(dto).sort(), ['createdAt', 'currentScene', 'gm', 'id', 'isPrivate', 'maxPlayers', 'name', 'playerCount', 'requiresPassword', 'scenario', 'status']);
  assert.deepEqual(dto.gm, { id: 'gm1', name: 'MJ' });
  assert.deepEqual(dto.scenario, { id: 's1', title: 'Le Lotus', synopsis: 'Une intrigue' });
  assert.equal(dto.requiresPassword, true);
  assert.equal(dto.playerCount, 2);
});

test('un champ ajouté plus tard à l’entité n’est jamais exposé par accident', () => {
  const r: any = room(); r.nouveauChampSensible = 'x'; r.gm.apiKey = 'k';
  const json = JSON.stringify(toRoomDetailDto(r, 'u1', { requiresPassword: false }));
  assert.ok(!json.includes('nouveauChampSensible') && !json.includes('apiKey'));
});

test('les fiches de personnage ne sont montrées qu’aux membres de la table', () => {
  const asMember = toRoomDetailDto(room(), 'u2', { requiresPassword: false });
  assert.equal(asMember.players.find((p) => p.user.id === 'u1')?.character !== undefined, true);
  const asOutsider = toRoomDetailDto(room(), 'intrus', { requiresPassword: false });
  assert.ok(asOutsider.players.every((p) => p.character === undefined));
  assert.ok(!JSON.stringify(asOutsider).includes('fiche privée'));
});

test('le MJ est membre même sans ligne PlayerInRoom', () => {
  assert.equal(isRoomMember(room(), 'gm1'), true);
  assert.equal(isRoomMember(room(), 'u1'), true);
  assert.equal(isRoomMember(room(), 'intrus'), false);
});

test('toPlayerDto : ni entité room ni hash', () => {
  const json = JSON.stringify(toPlayerDto(room().players[0], { includeCharacter: true }));
  assert.ok(!json.includes('password') && !json.includes('$2b$') && !json.includes('"room"'));
  assert.match(json, /Doji Alice/);
});

test('valeurs absentes ou invalides : pas d’exception', () => {
  assert.doesNotThrow(() => toRoomDetailDto({ id: 'x', name: 'n', status: 'waiting' }, 'u', { requiresPassword: false }));
  assert.doesNotThrow(() => toPlayerDto(undefined, { includeCharacter: false }));
});
