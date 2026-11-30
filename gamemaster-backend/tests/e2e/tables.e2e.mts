/**
 * Test de bout en bout des actions de table (S2-4) sur TOUTE la pile : serveur + PostgreSQL + hub Mercure.
 *   API_URL=http://127.0.0.1:3999 MERCURE_URL=... MERCURE_*_JWT_KEY=... npm run test:tables
 * Serveur : MERCURE_AUTH_MODE=bearer TABLE_CHAT_RATE_LIMIT=8 TABLE_ROLL_RATE_LIMIT=1000 AUTH_RATE_LIMIT_REGISTER=1000
 *           RATE_LIMIT_MAX_REQUESTS=10000 STRICT_RATE_LIMIT_MAX=10000
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventOrderer } from '../../src/contract/feed.js';

const API = process.env.API_URL!;
const stamp = Date.now();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UUID0 = '00000000-0000-4000-8000-000000000000';

async function api(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text };
}
async function signup(name: string) {
  const email = `${name}-${stamp}@test.local`;
  assert.equal((await api('POST', '/api/auth/register', { name, email, password: 'motdepasse-solide' })).status, 201);
  const l = await api('POST', '/api/auth/login', { email, password: 'motdepasse-solide' });
  return { id: l.json.user.id as string, name, token: l.json.token as string };
}

/** Abonné SSE réel au hub, avec le jeton délivré par /api/realtime/session. */
class Subscriber {
  events: any[] = [];
  private ctrl = new AbortController();
  static async open(user: { token: string }, tableId: string): Promise<Subscriber> {
    const s = await api('GET', `/api/realtime/session?roomId=${tableId}`, undefined, user.token);
    assert.equal(s.status, 200, `session: ${s.text}`);
    const sub = new Subscriber();
    const u = new URL(s.json.hubUrl);
    s.json.topics.forEach((t: string) => u.searchParams.append(s.json.subscribeParam, t));
    const res = await fetch(u, { headers: { Accept: 'text/event-stream', Authorization: `Bearer ${s.json.token}` }, signal: sub.ctrl.signal });
    assert.equal(res.status, 200, 'le hub a refusé l’abonnement');
    sub.read(res.body!.getReader());
    await wait(600);
    return sub;
  }
  private async read(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const dec = new TextDecoder(); let buf = '';
    try { for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n\n')) >= 0) { const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
        if (data) { try { const e = JSON.parse(data); if (!this.events.some((x) => x.eventId === e.eventId)) this.events.push(e); } catch { /* */ } } } } } catch { /* abort */ }
  }
  async waitFor(pred: (e: any) => boolean, ms = 4000) { const t = Date.now(); while (Date.now() - t < ms) { const f = this.events.find(pred); if (f) return f; await wait(50); } return null; }
  of(type: string) { return this.events.filter((e) => e.type === type); }
  stop() { this.ctrl.abort(); }
}
const subs: Subscriber[] = []; after(() => subs.forEach((s) => s.stop()));

// ------------------------------------------------------------------ mise en place
const A = await signup('mj'); const B = await signup('alice'); const C = await signup('bob'); const D = await signup('eve');
const created = await api('POST', '/api/rooms', { name: 'Table temps réel' }, A.token);
assert.equal(created.status, 201, created.text);
const T = created.json.room.id as string;
const subA = await Subscriber.open(A, T); subs.push(subA);                       // le MJ écoute AVANT les arrivées
assert.equal((await api('POST', `/api/rooms/${T}/players`, {}, B.token)).status, 201);
assert.equal((await api('POST', `/api/rooms/${T}/players`, {}, C.token)).status, 201);
const subB = await Subscriber.open(B, T); subs.push(subB);
const subC = await Subscriber.open(C, T); subs.push(subC);

test('arrivées annoncées aux abonnés (table.joined) avec séquence 1, 2', async () => {
  const joinedB = await subA.waitFor((e) => e.type === 'table.joined' && e.data.userId === B.id);
  const joinedC = await subA.waitFor((e) => e.type === 'table.joined' && e.data.userId === C.id);
  assert.ok(joinedB && joinedC, 'le MJ doit recevoir les arrivées');
  assert.equal(joinedB.data.userName, 'alice');
  assert.deepEqual([joinedB.seq, joinedC.seq], [1, 2]);
  assert.equal(joinedB.scope, `table:${T}`);
});

test('chat : diffusé à toute la table, auteur imposé par le serveur, texte nettoyé', async () => {
  const r = await api('POST', `/api/tables/${T}/chat`, { text: '  Salut\u0000 tout le monde  ', channel: 'in_character', authorName: 'Usurpateur', authorId: D.id }, B.token);
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.event.data.authorId, B.id, 'authorId vient du jeton');
  assert.equal(r.json.event.data.authorName, 'alice');
  assert.equal(r.json.event.data.text, 'Salut tout le monde');
  for (const [who, sub] of [['MJ', subA], ['alice', subB], ['bob', subC]] as const) {
    const got = await sub.waitFor((e) => e.type === 'chat.message' && e.eventId === r.json.event.eventId);
    assert.ok(got, `${who} n’a pas reçu le message`);
    assert.equal(got.data.channel, 'in_character');
  }
});

test('chat : un non-membre ne peut ni écrire ni s’abonner', async () => {
  assert.equal((await api('POST', `/api/tables/${T}/chat`, { text: 'intrusion' }, D.token)).status, 403);
  assert.equal((await api('GET', `/api/realtime/session?roomId=${T}`, undefined, D.token)).status, 403);
  assert.equal((await api('POST', `/api/tables/${T}/chat`, { text: 'x' })).status, 401);
});

test('jets : tirés par le serveur ; les résultats envoyés par le client sont ignorés', async () => {
  const r = await api('POST', `/api/tables/${T}/rolls`, { rolled: 5, kept: 3, tn: 10, label: 'Kenjutsu',
    total: 999, success: false, rollId: 'triche', dice: [{ faces: [10], value: 999, kept: true }] }, B.token);
  assert.equal(r.status, 201, r.text);
  const d = r.json.event.data;
  assert.notEqual(d.total, 999); assert.notEqual(d.rollId, 'triche');
  assert.equal(d.dice.length, 5); assert.equal(d.dice.filter((x: any) => x.kept).length, 3);
  for (const die of d.dice) {
    assert.ok(die.faces.every((f: number) => f >= 1 && f <= 10));
    assert.equal(die.value, die.faces.reduce((a: number, b: number) => a + b, 0));
    assert.ok(die.faces.slice(0, -1).every((f: number) => f === 10), 'seul un 10 déclenche une explosion');
  }
  const keptValues = d.dice.filter((x: any) => x.kept).map((x: any) => x.value).sort((a: number, b: number) => b - a);
  const dropped = d.dice.filter((x: any) => !x.kept).map((x: any) => x.value);
  assert.ok(Math.min(...keptValues) >= Math.max(...dropped), 'les dés gardés sont les plus hauts');
  assert.equal(d.total, keptValues.reduce((a: number, b: number) => a + b, 0) + d.modifier);
  assert.equal(d.success, d.total >= 10);
  assert.equal(d.hidden, false); assert.equal(d.label, 'Kenjutsu');
  for (const sub of [subA, subB, subC]) assert.ok(await sub.waitFor((e) => e.eventId === r.json.event.eventId), 'jet non diffusé');
});

test('jets : distribution du d10 serveur grossièrement uniforme', async () => {
  const counts = new Array(10).fill(0);
  for (let i = 0; i < 80; i++) {
    const r = await api('POST', `/api/tables/${T}/rolls`, { rolled: 10, kept: 1 }, C.token);
    assert.equal(r.status, 201);
    r.json.event.data.dice.forEach((die: any) => counts[die.faces[0] - 1]++);
  }
  assert.equal(counts.reduce((a, b) => a + b, 0), 800);
  counts.forEach((c, i) => assert.ok(c >= 40 && c <= 125, `face ${i + 1} : ${c} occurrences sur 800`));
});

test('jets : entrées invalides refusées proprement', async () => {
  for (const b of [{}, { rolled: 0, kept: 1 }, { rolled: 101, kept: 1 }, { rolled: 3.5, kept: 1 }, { rolled: '3', kept: 1 }, { rolled: 3, kept: 1, tn: -1 },
    { rolled: 3, kept: 1, modifier: 5000 }, { rolled: 3, kept: 1, hidden: 'oui' }, { rolled: 3, kept: 1, label: 'x'.repeat(61) }, { rolled: 3, kept: 1, explode: 1 }]) {
    assert.equal((await api('POST', `/api/tables/${T}/rolls`, b, B.token)).status, 400, JSON.stringify(b));
  }
});

let hiddenEventId = '';
test('jet caché : réservé au MJ, publié uniquement sur le canal /gm', async () => {
  assert.equal((await api('POST', `/api/tables/${T}/rolls`, { rolled: 3, kept: 2, hidden: true }, B.token)).status, 403, 'un joueur ne peut pas');
  const r = await api('POST', `/api/tables/${T}/rolls`, { rolled: 4, kept: 2, hidden: true, label: 'Perception secrète' }, A.token);
  assert.equal(r.status, 201, r.text);
  hiddenEventId = r.json.event.eventId;
  assert.equal(r.json.event.scope, `tablegm:${T}`);
  assert.equal(r.json.event.seq, 1, 'séquence propre au canal MJ');
  assert.ok(await subA.waitFor((e) => e.eventId === hiddenEventId), 'le MJ doit recevoir son jet caché');
  await wait(1500);
  assert.ok(!subB.events.some((e) => e.eventId === hiddenEventId), 'FUITE : un joueur a reçu un jet caché');
  assert.ok(!subC.events.some((e) => e.eventId === hiddenEventId), 'FUITE : un joueur a reçu un jet caché');
});

test('scène : réservée au MJ, état mis à jour et diffusé', async () => {
  assert.equal((await api('POST', `/api/tables/${T}/scene`, { sceneIndex: 1 }, B.token)).status, 403);
  for (const b of [{}, { sceneIndex: -1 }, { sceneIndex: 1.5 }, { sceneIndex: 10000 }, { sceneIndex: 1, title: 'x'.repeat(101) }]) {
    assert.equal((await api('POST', `/api/tables/${T}/scene`, b, A.token)).status, 400, JSON.stringify(b));
  }
  const r = await api('POST', `/api/tables/${T}/scene`, { sceneIndex: 3, title: 'Le palais de Kyuden' }, A.token);
  assert.equal(r.status, 201, r.text);
  for (const sub of [subA, subB, subC]) {
    const got = await sub.waitFor((e) => e.type === 'scene.changed');
    assert.ok(got); assert.equal(got.data.sceneIndex, 3); assert.equal(got.data.title, 'Le palais de Kyuden');
  }
  const room = await api('GET', `/api/rooms/${T}`, undefined, B.token);
  assert.equal(room.json.room.currentScene, 3);
  assert.deepEqual(room.json.room.scenesHistory, [3]);
});

test('séquence publique contiguë pour les joueurs, malgré le jet caché ; canal MJ à part', async () => {
  const pub = await api('GET', `/api/tables/${T}/events?afterSeq=0&limit=200`, undefined, B.token);
  assert.equal(pub.status, 200);
  const seqs = pub.json.events.map((e: any) => e.seq);
  assert.deepEqual(seqs, seqs.map((_: number, i: number) => i + 1), 'aucun trou dans la séquence vue par un joueur');
  assert.ok(pub.json.events.every((e: any) => e.scope === `table:${T}`));
  assert.ok(!pub.text.includes(hiddenEventId), 'FUITE : le jet caché apparaît dans la resynchronisation publique');
  assert.deepEqual(pub.json.events.slice(0, 2).map((e: any) => e.type), ['table.joined', 'table.joined']);

  const gm = await api('GET', `/api/tables/${T}/events?scope=gm`, undefined, A.token);
  assert.equal(gm.status, 200);
  assert.deepEqual(gm.json.events.map((e: any) => [e.seq, e.eventId]), [[1, hiddenEventId]]);
  assert.equal((await api('GET', `/api/tables/${T}/events?scope=gm`, undefined, B.token)).status, 403);
});

test('resynchronisation : afterSeq, limit, hasMore, validation', async () => {
  const all = (await api('GET', `/api/tables/${T}/events?afterSeq=0&limit=200`, undefined, B.token)).json;
  const tail = await api('GET', `/api/tables/${T}/events?afterSeq=${all.events.length - 2}`, undefined, B.token);
  assert.equal(tail.json.events.length, 2);
  assert.equal(tail.json.lastSeq, all.events.length);
  assert.equal(tail.json.hasMore, false);
  const page = await api('GET', `/api/tables/${T}/events?afterSeq=0&limit=3`, undefined, B.token);
  assert.equal(page.json.events.length, 3); assert.equal(page.json.hasMore, true);
  for (const q of ['afterSeq=-1', 'afterSeq=abc', 'limit=0', 'limit=500', 'scope=autre']) assert.equal((await api('GET', `/api/tables/${T}/events?${q}`, undefined, B.token)).status, 400, q);
  assert.equal((await api('GET', `/api/tables/${T}/events`, undefined, D.token)).status, 403);
});

test('le contrat EventOrderer traite le flux réel et la resynchronisation sans trou ni doublon', async () => {
  const delivered: number[] = []; const gaps: number[][] = [];
  // Aucune initialisation : le flux commence par des événements « tardifs » et à l'envers.
  const feed = new EventOrderer<any>({
    onEvent: (e) => delivered.push(e.seq),
    onGap: (_s, a, u) => gaps.push([a, u]),
  });
  // Flux « mélangé » : événements vivants de alice à l'envers + doublons, puis rechargement par l'API.
  const live = [...subB.events.filter((e) => e.scope === `table:${T}`)].reverse();
  [...live, ...live].forEach((e) => feed.push(e));
  const snapshot = (await api('GET', `/api/tables/${T}/events?afterSeq=0&limit=200`, undefined, B.token)).json.events;
  snapshot.forEach((e: any) => feed.push(e));
  assert.deepEqual(delivered, snapshot.map((e: any) => e.seq), 'ordre strict, sans doublon, historique complet');
  assert.deepEqual(gaps, [], 'aucun trou déclaré une fois l’historique rechargé');
  feed.dispose();
});

test('isolation entre tables', async () => {
  const t2 = (await api('POST', '/api/rooms', { name: 'Autre table' }, A.token)).json.room.id;
  assert.equal((await api('POST', `/api/rooms/${t2}/players`, {}, B.token)).status, 201);
  const before = subA.events.length;
  const r = await api('POST', `/api/tables/${t2}/chat`, { text: 'message de la table 2' }, B.token);
  assert.equal(r.status, 201); assert.equal(r.json.event.seq, 2, 'séquence propre à chaque table (1 = arrivée de alice)');
  await wait(1200);
  assert.ok(!subA.events.slice(before).some((e) => e.eventId === r.json.event.eventId), 'un abonné de la table 1 a reçu un message de la table 2');
  assert.equal((await api('POST', `/api/tables/${t2}/chat`, { text: 'x' }, C.token)).status, 403, 'bob n’est pas dans la table 2');
});

test('identifiants invalides ou inconnus', async () => {
  assert.equal((await api('POST', '/api/tables/pas-un-uuid/chat', { text: 'x' }, B.token)).status, 400);
  assert.equal((await api('POST', `/api/tables/${UUID0}/chat`, { text: 'x' }, B.token)).status, 404);
  assert.equal((await api('GET', `/api/tables/${UUID0}/events`, undefined, B.token)).status, 404);
});

test('chat : validation du contenu', async () => {
  // Les requêtes invalides comptent aussi dans la limite anti-spam (8 / 10 s par joueur) : on répartit sur 3 joueurs.
  const invalid = [{}, { text: '' }, { text: '   ' }, { text: 'x'.repeat(501) }, { text: 123 }, { text: ['a'] }, { text: 'ok', channel: 'secret' }, { text: '\u0000\u0001' }];
  const senders = [B, C, A];
  for (const [i, b] of invalid.entries()) {
    assert.equal((await api('POST', `/api/tables/${T}/chat`, b, senders[i % 3].token)).status, 400, JSON.stringify(b));
  }
  await wait(10_500);   // la fenêtre anti-spam des essais précédents expire
  assert.equal((await api('POST', `/api/tables/${T}/chat`, { text: 'x'.repeat(500) }, B.token)).status, 201);
});

test('anti-spam : le chat est limité par joueur et par table (429)', async () => {
  const t3 = (await api('POST', '/api/rooms', { name: 'Table spam' }, A.token)).json.room.id;
  assert.equal((await api('POST', `/api/rooms/${t3}/players`, {}, B.token)).status, 201);
  const codes: number[] = [];
  for (let i = 0; i < 10; i++) codes.push((await api('POST', `/api/tables/${t3}/chat`, { text: `spam ${i}` }, B.token)).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 201, 201, 201, 429, 429]);
  assert.equal((await api('POST', `/api/tables/${t3}/chat`, { text: 'moi aussi' }, A.token)).status, 201, 'les autres joueurs ne sont pas pénalisés');
});
