import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { migrations } from '../src/migrations/index.js';

const dir = fileURLToPath(new URL('../src/migrations/', import.meta.url));
const files = readdirSync(dir).filter((f) => /^\d+-[A-Za-z0-9]+\.ts$/.test(f)).sort();
const nameOf = (m: new () => unknown) => (new m() as { name: string }).name;

test('chaque fichier de migration est listé dans index.ts (sinon il ne s’exécuterait jamais)', () => {
  const expected = files.map((f) => { const [, ts, name] = f.match(/^(\d+)-(.+)\.ts$/)!; return `${name}${ts}`; });
  assert.deepEqual(migrations.map(nameOf), expected);
});

test('l’ordre est strictement chronologique, sans doublon d’horodatage', () => {
  const stamps = migrations.map((m) => Number(nameOf(m).match(/(\d+)$/)![1]));
  assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b));
  assert.equal(new Set(stamps).size, stamps.length);
});

test('chaque migration a un nom cohérent, un up() et un down()', () => {
  for (const M of migrations) {
    const m = new M() as any;
    assert.equal(m.name, M.name, `le champ name de ${M.name} doit égaler le nom de la classe`);
    assert.equal(typeof m.up, 'function'); assert.equal(typeof m.down, 'function');
  }
});

test('index.ts contient les marqueurs utilisés par db:generate', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(dir + 'index.ts', 'utf8');
  for (const marker of ['// <migrations:imports>', '// </migrations:imports>', '// <migrations:list>', '// </migrations:list>']) assert.ok(src.includes(marker), marker);
});
