import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventOrderer } from '../src/contract/feed.js';

interface Ev { eventId: string; scope: string; seq: number }
const ev = (seq: number, scope = 'table:t1'): Ev => ({ eventId: `${scope}#${seq}`, scope, seq });

/** Planificateur manuel : tick() déclenche les minuteurs en attente. */
function harness(opts: { gapTimeoutMs?: number; maxBuffered?: number } = {}) {
  const delivered: string[] = []; const gaps: Array<[string, number, number]> = [];
  const timers = new Map<number, () => void>(); let nextId = 1;
  const feed = new EventOrderer<Ev>({
    ...opts,
    onEvent: (e) => delivered.push(e.eventId),
    onGap: (scope, a, u) => gaps.push([scope, a, u]),
    schedule: (fn) => { const id = nextId++; timers.set(id, fn); return () => timers.delete(id); },
  });
  const tick = () => { const fns = [...timers.values()]; timers.clear(); fns.forEach((f) => f()); };
  return { feed, delivered, gaps, tick, timers };
}
const seqs = (d: string[]) => d.map((x) => Number(x.split('#')[1]));

test('événements dans l’ordre : livrés tels quels', () => {
  const h = harness();
  [1, 2, 3].forEach((n) => assert.equal(h.feed.push(ev(n)), 'delivered'));
  assert.deepEqual(seqs(h.delivered), [1, 2, 3]);
  assert.equal(h.feed.lastSeq('table:t1'), 3);
});

test('doublons ignorés (Mercure livre au moins une fois)', () => {
  const h = harness();
  h.feed.push(ev(1)); h.feed.push(ev(2));
  assert.equal(h.feed.push(ev(2)), 'duplicate');
  assert.equal(h.feed.push(ev(1)), 'duplicate');
  assert.deepEqual(seqs(h.delivered), [1, 2]);
});

test('désordre : l’événement en avance attend, puis tout est livré dans l’ordre', () => {
  const h = harness();
  h.feed.push(ev(1));
  assert.equal(h.feed.push(ev(3)), 'buffered');
  assert.deepEqual(seqs(h.delivered), [1]);
  assert.equal(h.feed.push(ev(2)), 'delivered');
  assert.deepEqual(seqs(h.delivered), [1, 2, 3]);
  assert.equal(h.timers.size, 0, 'le minuteur de trou est annulé');
  h.tick(); assert.deepEqual(h.gaps, []);
});

test('trou persistant : déclaré après le délai, avec la bonne plage', () => {
  const h = harness();
  h.feed.push(ev(1)); h.feed.push(ev(5)); h.feed.push(ev(6));
  assert.deepEqual(h.gaps, []);
  h.tick();
  assert.deepEqual(h.gaps, [['table:t1', 1, 4]]);
});

test('le trou est redéclaré tant qu’il n’est pas comblé, puis cesse', () => {
  const h = harness();
  h.feed.push(ev(1)); h.feed.push(ev(4));
  h.tick(); h.tick();
  assert.equal(h.gaps.length, 2);
  [2, 3].forEach((n) => h.feed.push(ev(n)));
  assert.deepEqual(seqs(h.delivered), [1, 2, 3, 4]);
  h.tick();
  assert.equal(h.gaps.length, 2, 'plus de rappel une fois comblé');
});

test('rechargement partiel : le trou restant est signalé avec la nouvelle plage', () => {
  const h = harness();
  h.feed.push(ev(1)); h.feed.push(ev(6));
  h.tick();
  h.feed.push(ev(2)); h.feed.push(ev(3));
  h.tick();
  assert.deepEqual(h.gaps[h.gaps.length - 1], ['table:t1', 3, 5]);
});

test('portées indépendantes', () => {
  const h = harness();
  h.feed.push(ev(1, 'table:a')); h.feed.push(ev(1, 'table:b')); h.feed.push(ev(2, 'table:b'));
  h.feed.push(ev(3, 'table:a'));
  assert.deepEqual(h.delivered, ['table:a#1', 'table:b#1', 'table:b#2']);
  h.feed.push(ev(2, 'table:a'));
  assert.deepEqual(h.delivered.slice(-2), ['table:a#2', 'table:a#3']);
});

test('seed : tout jusqu’à lastSeq est connu, le suivant est livré directement', () => {
  const h = harness();
  h.feed.seed('table:t1', 10);
  assert.equal(h.feed.push(ev(8)), 'duplicate');
  assert.equal(h.feed.push(ev(11)), 'delivered');
  assert.deepEqual(seqs(h.delivered), [11]);
});

test('seed purge les événements en attente devenus inutiles et libère la suite', () => {
  const h = harness();
  h.feed.push(ev(1)); h.feed.push(ev(4)); h.feed.push(ev(5));
  h.feed.seed('table:t1', 3);
  assert.deepEqual(seqs(h.delivered), [1, 4, 5]);
  assert.equal(h.timers.size, 0);
});

test('trop d’événements en attente : trou déclaré immédiatement', () => {
  const h = harness({ maxBuffered: 3 });
  h.feed.push(ev(1));
  [3, 4, 5].forEach((n) => h.feed.push(ev(n)));
  assert.deepEqual(h.gaps, []);
  h.feed.push(ev(6));
  assert.deepEqual(h.gaps, [['table:t1', 1, 2]]);
});

test('un événement en attente reçu deux fois n’est pas dupliqué', () => {
  const h = harness();
  h.feed.push(ev(1)); h.feed.push(ev(3));
  assert.equal(h.feed.push(ev(3)), 'duplicate');
  h.feed.push(ev(2));
  assert.deepEqual(seqs(h.delivered), [1, 2, 3]);
});

test('reset et dispose : minuteurs annulés, état oublié', () => {
  const h = harness();
  h.feed.push(ev(1)); h.feed.push(ev(5));
  h.feed.reset('table:t1');
  assert.equal(h.timers.size, 0);
  assert.equal(h.feed.lastSeq('table:t1'), undefined);
  h.feed.push(ev(7, 'table:b')); h.feed.push(ev(9, 'table:b'));
  h.feed.dispose();
  assert.equal(h.timers.size, 0);
  h.tick(); assert.deepEqual(h.gaps, []);
});

test('flux mélangé aléatoire : livraison exacte et ordonnée de 1 à N', () => {
  const N = 200;
  let rnd = 12345; const rand = () => (rnd = (rnd * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const all = Array.from({ length: N }, (_, i) => ev(i + 1));
  const shuffled = [...all, ...all.slice(0, 50)].sort(() => rand() - 0.5);   // doublons + désordre
  const h = harness({ maxBuffered: 1000 });
  h.feed.seed('table:t1', 0);
  shuffled.forEach((e) => h.feed.push(e));
  assert.deepEqual(seqs(h.delivered), all.map((e) => e.seq));
});

test('portée jamais vue : un premier événement tardif ne fait PAS perdre les précédents', () => {
  const h = harness();
  assert.equal(h.feed.push(ev(57)), 'buffered');
  h.tick();
  assert.deepEqual(h.gaps, [['table:t1', 0, 56]], 'rechargement demandé depuis le début');
  for (let n = 1; n <= 56; n++) h.feed.push(ev(n));
  assert.deepEqual(seqs(h.delivered), Array.from({ length: 57 }, (_, i) => i + 1));
});

test('événements reçus à l’envers avant tout rechargement : rien de perdu', () => {
  const h = harness();
  [5, 4, 3, 2, 1].forEach((n) => h.feed.push(ev(n)));
  assert.deepEqual(seqs(h.delivered), [1, 2, 3, 4, 5]);
  h.tick(); assert.deepEqual(h.gaps, []);
});

test('seed explicite : on ne demande pas l’historique', () => {
  const h = harness();
  h.feed.seed('table:t1', 56);
  assert.equal(h.feed.push(ev(57)), 'delivered');
  h.tick(); assert.deepEqual(h.gaps, []);
});
