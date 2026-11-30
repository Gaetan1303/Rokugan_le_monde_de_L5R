/**
 * Test de sécurité en boîte noire contre un serveur Rokugan lancé (REST + Socket.IO).
 *   API_URL=http://127.0.0.1:3999 npm run test:security
 * Le serveur doit tourner avec : AUTH_RATE_LIMIT_LOGIN=5 AUTH_RATE_LIMIT_REGISTER=1000
 * RATE_LIMIT_MAX_REQUESTS=10000 STRICT_RATE_LIMIT_MAX=10000.
 * EXPECT_PRODUCTION=1 si le serveur tourne avec NODE_ENV=production (vérifie aussi les messages d'erreur sûrs).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { io, type Socket } from 'socket.io-client';

const API = process.env.API_URL!;
const PROD = process.env.EXPECT_PRODUCTION === '1';
const UUID0 = '00000000-0000-4000-8000-000000000000';
const sockets: Socket[] = [];
after(() => sockets.forEach((s) => s.disconnect()));

async function api(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, text, json };
}
const noLeak = (text: string, where: string) => {
  for (const bad of ['password', '$2b$', '$2a$', '@test.local']) assert.ok(!text.includes(bad), `FUITE dans ${where} : « ${bad} »`);
};
const decodeRole = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).role;

const stamp = Date.now();
async function signup(name: string, extra: object = {}) {
  const email = `${name}-${stamp}@test.local`;
  const reg = await api('POST', '/api/auth/register', { name, email, password: 'motdepasse-solide', ...extra });
  assert.equal(reg.status, 201, `inscription ${name}: ${reg.text}`);
  const login = await api('POST', '/api/auth/login', { email, password: 'motdepasse-solide' });
  assert.equal(login.status, 200);
  return { id: login.json.user.id as string, token: login.json.token as string, email, regBody: reg.text, loginBody: login.text };
}

const A = await signup('mj'); const B = await signup('alice'); const C = await signup('bob'); const D = await signup('eve');

// ------------------------------------------------------------------ portail d'authentification
test('routes publiques : health et ping', async () => {
  assert.equal((await api('GET', '/api/health')).status, 200);
  assert.equal((await api('GET', '/api/ping')).status, 200);
});

test('sans jeton : 401 sur toutes les routes protégées (y compris une route inconnue)', async () => {
  const routes: Array<[string, string]> = [
    ['GET', '/api/rooms'], ['GET', '/api/rooms/stats'], ['GET', '/api/rooms/mine'], ['POST', '/api/rooms'],
    ['GET', `/api/rooms/${UUID0}`], ['POST', `/api/rooms/${UUID0}/players`], ['GET', `/api/rooms/gm/${A.id}`],
    ['GET', '/api/scenarios'], ['POST', '/api/scenarios'], ['DELETE', `/api/scenarios/${UUID0}`],
    ['GET', '/api/pnj'], ['GET', '/api/reference/scenario-guide'], ['GET', '/api/frontend/lore'], ['GET', '/api/stats'],
    ['GET', '/api/route-future-inconnue'], ['GET', '/api/realtime/session'],
    ['POST', `/api/tables/${UUID0}/chat`], ['POST', `/api/tables/${UUID0}/rolls`], ['POST', `/api/tables/${UUID0}/scene`], ['GET', `/api/tables/${UUID0}/events`],
  ];
  for (const [m, p] of routes) assert.equal((await api(m, p)).status, 401, `${m} ${p} devrait renvoyer 401`);
});

test('jeton invalide ou falsifié : 401', async () => {
  for (const t of ['garbage', 'a.b.c', A.token.slice(0, -3) + 'xxx']) assert.equal((await api('GET', '/api/rooms', undefined, t)).status, 401);
});

// ------------------------------------------------------------------ authentification
test('inscription et connexion ne renvoient jamais de mot de passe ni de hash', () => {
  noLeak(A.regBody.replace(A.email, ''), 'réponse d’inscription');
  noLeak(A.loginBody.replace(A.email, ''), 'réponse de connexion');
});

test('le rôle ne peut pas être choisi à l’inscription (escalade de privilèges)', async () => {
  const evil = await signup('pirate', { role: 'GM', isAdmin: true });
  assert.equal(decodeRole(evil.token), 'joueur');
});

test('connexion : « email inconnu » et « mauvais mot de passe » sont indiscernables', async () => {
  const unknown = await api('POST', '/api/auth/login', { email: `inconnu-${stamp}@test.local`, password: 'nimportequoi' });
  const wrong = await api('POST', '/api/auth/login', { email: B.email, password: 'mauvais-mot-de-passe' });
  assert.equal(unknown.status, 401); assert.equal(wrong.status, 401);
  assert.equal(unknown.json.error, wrong.json.error);
  assert.ok(!/non trouv|incorrect/i.test(unknown.json.error + wrong.json.error));
});

test('entrées invalides : 400 propre, jamais 500', async () => {
  const bad = [
    { name: 'x', email: 'pas-un-email', password: 'motdepasse-solide' },
    { name: 'x', email: `ok-${stamp}@test.local`, password: 'court' },
    { name: 'x', email: `ok2-${stamp}@test.local`, password: 'é'.repeat(40) },     // > 72 octets
    { name: 'n'.repeat(51), email: `ok3-${stamp}@test.local`, password: 'motdepasse-solide' },
    { name: { $ne: 1 }, email: `ok4-${stamp}@test.local`, password: 'motdepasse-solide' },
    { name: 'x', email: ['a@b.fr'], password: 'motdepasse-solide' },
    { name: 'x', email: `ok5-${stamp}@test.local`, password: { $gt: '' } },
  ];
  for (const b of bad) assert.equal((await api('POST', '/api/auth/register', b)).status, 400, JSON.stringify(b));
  for (const b of [{ email: { $ne: null }, password: 'x' }, { email: 'a@b.fr', password: { $ne: null } }, {}, { email: 'a@b.fr' }]) {
    assert.equal((await api('POST', '/api/auth/login', b)).status, 400, JSON.stringify(b));
  }
});

test('anti-force-brute : le 6e essai raté sur un compte est bloqué (429), les autres comptes restent libres', async () => {
  const target = D.email;
  const codes: number[] = [];
  for (let i = 0; i < 6; i++) codes.push((await api('POST', '/api/auth/login', { email: target, password: `faux-${i}-motdepasse` })).status);
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429]);
  assert.equal((await api('POST', '/api/auth/login', { email: A.email, password: 'motdepasse-solide' })).status, 200, 'un autre compte n’est pas pénalisé');
});

test('alias historique POST /login : même logique', async () => {
  const ok = await api('POST', '/login', { email: A.email, password: 'motdepasse-solide' });
  assert.equal(ok.status, 200);
  const ko = await api('POST', '/login', { email: `inconnu-${stamp}@test.local`, password: 'x'.repeat(10) });
  assert.equal(ko.status, 401);
  assert.equal(ko.json.error, 'Identifiants invalides');
});

// ------------------------------------------------------------------ rôles
test('scénarios et statistiques : réservés au rôle GM', async () => {
  for (const [m, p] of [['GET', '/api/scenarios'], ['POST', '/api/scenarios'], ['DELETE', `/api/scenarios/${UUID0}`], ['GET', '/api/stats']] as const) {
    assert.equal((await api(m, p, m === 'POST' ? {} : undefined, B.token)).status, 403, `${m} ${p}`);
  }
});

// ------------------------------------------------------------------ tables (REST)
let privateRoomId = ''; let publicRoomId = '';

test('création : le MJ est l’utilisateur authentifié, jamais celui du body ; aucune fuite', async () => {
  const r = await api('POST', '/api/rooms', { name: 'Table privée', isPrivate: true, password: 'lotus-2026', maxPlayers: 2, gmId: D.id }, A.token);
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.room.gm.id, A.id, 'gmId du body doit être ignoré');
  assert.equal(r.json.room.requiresPassword, true);
  noLeak(r.text.replace(A.email, ''), 'création de table');
  assert.ok(!r.text.includes('lotus-2026'), 'mot de passe de salle en clair dans la réponse');
  privateRoomId = r.json.room.id;
  const pub = await api('POST', '/api/rooms', { name: 'Table publique' }, A.token);
  assert.equal(pub.status, 201); publicRoomId = pub.json.room.id;
});

test('validation de création : 400 propre', async () => {
  for (const b of [{ name: '' }, { name: 'x'.repeat(101) }, { name: 'ok', maxPlayers: 99 }, { name: 'ok', maxPlayers: 1.5 }, { name: 'ok', isPrivate: 'oui' },
    { name: 'ok', password: 'abc' }, { name: 'ok', password: 12345 }, { name: 'ok', scenarioId: 'pas-un-uuid' }, { name: ['a'] }]) {
    assert.equal((await api('POST', '/api/rooms', b, A.token)).status, 400, JSON.stringify(b));
  }
});

test('liste publique : la table privée n’y figure pas, aucune fuite', async () => {
  const r = await api('GET', '/api/rooms', undefined, D.token);
  assert.equal(r.status, 200);
  const ids = r.json.rooms.map((x: any) => x.id);
  assert.ok(ids.includes(publicRoomId)); assert.ok(!ids.includes(privateRoomId));
  noLeak(r.text.replace(new RegExp(A.email, 'g'), ''), 'liste publique');
});

test('statistiques : compteurs agrégés uniquement, sans détail de tables', async () => {
  const r = await api('GET', '/api/rooms/stats', undefined, D.token);
  assert.equal(r.status, 200);
  assert.equal(typeof r.json.stats.totalRooms, 'number');
  assert.ok(!('rooms' in r.json) && !('rooms' in r.json.stats));
  assert.ok(!r.text.includes('Table privée'));
});

test('une table privée n’existe que pour ses membres (404 sinon)', async () => {
  assert.equal((await api('GET', `/api/rooms/${privateRoomId}`, undefined, D.token)).status, 404);
  const mine = await api('GET', `/api/rooms/${privateRoomId}`, undefined, A.token);
  assert.equal(mine.status, 200);
  assert.equal((await api('GET', '/api/rooms/pas-un-uuid', undefined, A.token)).status, 400);
});

test('rejoindre : mot de passe exigé, doublon et table pleine refusés', async () => {
  const join = (who: { token: string }, password?: string) => api('POST', `/api/rooms/${privateRoomId}/players`, password === undefined ? {} : { password }, who.token);
  assert.equal((await join(B)).status, 403, 'sans mot de passe');
  assert.equal((await join(B, 'mauvais-mdp')).status, 403, 'mauvais mot de passe');
  const ok = await join(B, 'lotus-2026');
  assert.equal(ok.status, 201); assert.equal(ok.json.player.role, 'player');
  noLeak(ok.text.replace(B.email, ''), 'ajout de joueur');
  assert.equal((await join(B, 'lotus-2026')).status, 409, 'doublon');
  assert.equal((await join(C, 'lotus-2026')).status, 201);
  assert.equal((await join(D, 'lotus-2026')).status, 409, 'table pleine (maxPlayers = 2)');
});

test('un joueur ne peut ni ajouter quelqu’un d’autre ni se donner le rôle gm', async () => {
  assert.equal((await api('POST', `/api/rooms/${privateRoomId}/players`, { userId: D.id }, B.token)).status, 403);
  assert.equal((await api('POST', `/api/rooms/${privateRoomId}/players`, { role: 'gm' }, B.token)).status, 403);
  assert.equal((await api('POST', `/api/rooms/${privateRoomId}/players`, { role: 'superadmin' }, A.token)).status, 400);
  assert.equal((await api('POST', `/api/rooms/${privateRoomId}/players`, { userId: 'pas-un-uuid' }, A.token)).status, 400);
});

test('le MJ peut ajouter un co-MJ (hors limite de joueurs), mais pas dépasser maxPlayers', async () => {
  assert.equal((await api('POST', `/api/rooms/${privateRoomId}/players`, { userId: D.id }, A.token)).status, 409, 'joueur en trop');
  const co = await api('POST', `/api/rooms/${privateRoomId}/players`, { userId: D.id, role: 'gm' }, A.token);
  assert.equal(co.status, 201); assert.equal(co.json.player.role, 'gm');
});

test('les listes « par MJ / par joueur » ne montrent que ses propres tables', async () => {
  assert.equal((await api('GET', `/api/rooms/gm/${A.id}`, undefined, B.token)).status, 403);
  assert.equal((await api('GET', `/api/rooms/player/${B.id}`, undefined, C.token)).status, 403);
  const mine = await api('GET', `/api/rooms/gm/${A.id}`, undefined, A.token);
  assert.equal(mine.status, 200); assert.ok(mine.json.rooms.some((r: any) => r.id === privateRoomId));
  assert.ok((await api('GET', '/api/rooms/mine', undefined, B.token)).json.rooms.some((r: any) => r.id === privateRoomId));
});

test('les fiches de personnage restent invisibles pour un non-membre', async () => {
  const sneaky = await signup('curieux');
  const r = await api('GET', `/api/rooms/${publicRoomId}`, undefined, sneaky.token);
  assert.equal(r.status, 200);
  assert.ok(r.json.room.players.every((p: any) => p.character === undefined));
});

// ------------------------------------------------------------------ Socket.IO
function connect(token?: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = io(API, { auth: token ? { token } : {}, transports: ['websocket'], reconnection: false, timeout: 5000 });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', (e) => reject(e));
  });
}
const ack = (s: Socket, event: string, payload: unknown) => new Promise<any>((resolve) => {
  const t = setTimeout(() => resolve({ ok: false, error: 'TIMEOUT' }), 5000);
  s.emit(event, payload, (r: any) => { clearTimeout(t); resolve(r); });
});
const waitFor = (s: Socket, event: string, ms = 1500) => new Promise<any>((resolve) => {
  const t = setTimeout(() => resolve(null), ms);
  s.once(event, (p: unknown) => { clearTimeout(t); resolve(p); });
});

test('Socket.IO : une salle privée n’est pas annoncée à tous, une salle publique si', async () => {
  const [sa, sd] = await Promise.all([connect(A.token), connect(D.token)]);
  const seenPrivate = waitFor(sd, 'room-created', 1500);
  const created = await ack(sa, 'create-room', { name: 'Socket privée', isPublic: false, password: 'lotus-2026' });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(await seenPrivate, null, 'une salle privée a été diffusée à tout le monde');
  const seenPublic = waitFor(sd, 'room-created', 3000);
  assert.equal((await ack(sa, 'create-room', { name: 'Socket publique', isPublic: true })).ok, true);
  assert.ok(await seenPublic, 'une salle publique doit être annoncée');
  assert.equal((await ack(sa, 'create-room', { name: 'x'.repeat(101) })).ok, false, 'nom trop long');
  noLeak(JSON.stringify(created), 'ack create-room');
});

test('Socket.IO : mot de passe vérifié à l’entrée ; update-character ne fuit ni hash ni mot de passe', async () => {
  const sa = await connect(A.token); const sb = await connect(B.token); const sc = await connect(C.token);
  const created = await ack(sa, 'create-room', { name: 'Socket fuite', isPublic: false, password: 'lotus-2026', maxPlayers: 4 });
  const roomId = created.room.id as string;
  assert.equal((await ack(sa, 'join-room', { roomId })).ok, true, 'le MJ rejoint sa salle');

  const bad = await ack(sb, 'join-room', { roomId });
  assert.equal(bad.ok, false); assert.match(bad.error, /Mot de passe incorrect/);
  assert.equal((await ack(sb, 'join-room', { roomId, password: 'faux' })).ok, false);
  assert.equal((await ack(sb, 'join-room', { roomId, password: 'lotus-2026' })).ok, true);
  assert.equal((await ack(sc, 'join-room', { roomId, password: 'lotus-2026' })).ok, true);

  const broadcast = waitFor(sa, 'character-updated', 3000);
  const res = await ack(sb, 'update-character', { roomId, userId: B.id, character: { name: 'Doji Alice', clan: 'Grue' } });
  assert.equal(res.ok, true, JSON.stringify(res));
  const evt = await broadcast;
  assert.ok(evt, 'le MJ doit recevoir character-updated');
  noLeak(JSON.stringify(res).replace(B.email, ''), 'ack update-character');
  noLeak(JSON.stringify(evt).replace(B.email, ''), 'événement character-updated');
  assert.ok(!JSON.stringify(evt).includes('lotus-2026'), 'mot de passe de salle diffusé');
  assert.equal(evt.player.user.id, B.id); assert.equal(evt.player.character.name, 'Doji Alice');

  const other = await ack(sb, 'update-character', { roomId, userId: C.id, character: { name: 'Usurpation' } });
  assert.equal(other.ok, false, 'un joueur ne peut pas modifier la fiche d’un autre');
  const huge = await ack(sb, 'update-character', { roomId, userId: B.id, character: { blob: 'x'.repeat(250_000) } });
  assert.equal(huge.ok, false); assert.match(huge.error, /volumineuse/);
});

test('Socket.IO : une salle pleine refuse l’entrée', async () => {
  const [sa, sb, sc] = await Promise.all([connect(A.token), connect(B.token), connect(C.token)]);
  const roomId = (await ack(sa, 'create-room', { name: 'Petite salle', isPublic: true, maxPlayers: 1 })).room.id;
  assert.equal((await ack(sb, 'join-room', { roomId })).ok, true);
  const full = await ack(sc, 'join-room', { roomId });
  assert.equal(full.ok, false); assert.match(full.error, /pleine/);
});

test('Socket.IO : une erreur interne ne révèle pas ses détails en production', { skip: !PROD }, async () => {
  const sb = await connect(B.token);
  const r = await ack(sb, 'join-room', { roomId: 'pas-un-uuid' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Erreur serveur');
  assert.ok(!/uuid|syntax|postgres|query|column/i.test(JSON.stringify(r)));
});

test('Socket.IO : sans jeton, la connexion est refusée en production', { skip: !PROD }, async () => {
  await assert.rejects(connect(undefined));
});
