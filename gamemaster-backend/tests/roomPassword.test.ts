import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashRoomPassword, verifyRoomPassword, isBcryptHash, InvalidRoomPasswordError } from '../src/services/roomPassword.js';

test('hash : jamais le texte clair, vide → null', async () => {
  const h = await hashRoomPassword('lotus-2026');
  assert.ok(h && isBcryptHash(h) && !h.includes('lotus'));
  assert.equal(await hashRoomPassword(''), null);
  assert.equal(await hashRoomPassword(null), null);
  assert.equal(await hashRoomPassword(undefined), null);
});

test('mot de passe invalide refusé', async () => {
  for (const bad of ['abc', 'x'.repeat(73), 12345, {}, ['a']]) {
    await assert.rejects(hashRoomPassword(bad as unknown), InvalidRoomPasswordError);
  }
  assert.ok(await hashRoomPassword('x'.repeat(72)));
});

test('vérification d’un hash bcrypt', async () => {
  const h = await hashRoomPassword('lotus-2026');
  assert.deepEqual(await verifyRoomPassword(h, 'lotus-2026'), { ok: true, needsUpgrade: false });
  assert.deepEqual(await verifyRoomPassword(h, 'mauvais'), { ok: false, needsUpgrade: false });
});

test('salle sans mot de passe : entrée libre', async () => {
  for (const stored of [null, undefined, '']) assert.equal((await verifyRoomPassword(stored, undefined)).ok, true);
});

test('entrées inattendues refusées sans exception', async () => {
  const h = await hashRoomPassword('lotus-2026');
  for (const provided of [undefined, null, '', 123, {}, [], 'x'.repeat(2000)]) {
    assert.equal((await verifyRoomPassword(h, provided)).ok, false);
  }
});

test('ancien mot de passe en clair : accepté puis à migrer', async () => {
  assert.deepEqual(await verifyRoomPassword('ancien-clair', 'ancien-clair'), { ok: true, needsUpgrade: true });
  assert.deepEqual(await verifyRoomPassword('ancien-clair', 'faux'), { ok: false, needsUpgrade: false });
  assert.deepEqual(await verifyRoomPassword('ancien-clair', 'ancien-clai'), { ok: false, needsUpgrade: false }, 'préfixe seul refusé');
});
