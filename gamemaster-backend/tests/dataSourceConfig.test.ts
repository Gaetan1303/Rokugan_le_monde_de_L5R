import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

/** Charge src/data-source.ts dans un processus à part avec un environnement donné (sans se connecter). */
function load(env: Record<string, string>) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', '-e', "await import('./src/data-source.ts'); process.exit(0)"], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { PATH: process.env.PATH ?? '', DATABASE_URL: 'postgresql://u:p@localhost:5432/x', JWT_SECRET: 'x'.repeat(40), ...env },
    encoding: 'utf8', timeout: 30_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('par défaut : migrations automatiques, pas de synchronize', () => {
  const r = load({});
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /schéma : migrations automatiques/);
});

test('DB_MIGRATIONS_RUN=false : migrations manuelles', () => {
  const r = load({ DB_MIGRATIONS_RUN: 'false' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /migrations manuelles/);
});

test('DB_SYNCHRONIZE=true en développement : autorisé, migrations non exécutées', () => {
  const r = load({ DB_SYNCHRONIZE: 'true' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /synchronize \(développement\)/);
});

test('DB_SYNCHRONIZE=true en PRODUCTION : refusé au chargement', () => {
  const r = load({ DB_SYNCHRONIZE: 'true', NODE_ENV: 'production' });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /DB_SYNCHRONIZE=true est interdit en production/);
});

test('production sans synchronize : démarre en migrations automatiques', () => {
  const r = load({ NODE_ENV: 'production' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /production.*migrations automatiques/);
});
