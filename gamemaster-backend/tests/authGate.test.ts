import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPublicApiRoute, createAuthGate, requireRole } from '../src/middleware/requireAuthCore.js';

test('routes publiques : uniquement health, ping, auth et le pré-vol CORS', () => {
  assert.equal(isPublicApiRoute('GET', '/health'), true);
  assert.equal(isPublicApiRoute('GET', '/ping'), true);
  assert.equal(isPublicApiRoute('POST', '/auth/login'), true);
  assert.equal(isPublicApiRoute('POST', '/auth/register'), true);
  assert.equal(isPublicApiRoute('OPTIONS', '/rooms'), true);
});

test('tout le reste est protégé par défaut, y compris les futures routes', () => {
  for (const [m, p] of [['GET', '/rooms'], ['GET', '/rooms/stats'], ['DELETE', '/scenarios/1'], ['GET', '/reference/x'], ['GET', '/frontend/x'], ['GET', '/pnj'],
    ['GET', '/stats'], ['GET', '/une-route-future'], ['POST', '/health'], ['GET', '/authentic'], ['GET', '/auth-bypass'], ['GET', '/']]) {
    assert.equal(isPublicApiRoute(m, p), false, `${m} ${p} devrait être protégée`);
  }
});

test('le portail appelle requireAuth sauf sur les routes publiques', () => {
  let guarded = 0;
  const gate = createAuthGate((_req, _res, next) => { guarded++; next(); });
  let nexts = 0;
  gate({ method: 'GET', path: '/health' } as any, {} as any, () => nexts++);
  gate({ method: 'GET', path: '/rooms' } as any, {} as any, () => nexts++);
  assert.equal(guarded, 1);
  assert.equal(nexts, 2);
});

function runRole(roles: string[], user?: { role?: string }) {
  let status = 200; let nexted = false;
  const res: any = { status(c: number) { status = c; return this; }, json() { return this; } };
  requireRole(...roles)({ user } as any, res, () => { nexted = true; });
  return { status, nexted };
}

test('requireRole : sans utilisateur 401, mauvais rôle 403, bon rôle (sans casse) passe', () => {
  assert.equal(runRole(['GM']).status, 401);
  assert.deepEqual(runRole(['GM'], { role: 'joueur' }), { status: 403, nexted: false });
  assert.deepEqual(runRole(['GM'], { role: 'gm' }), { status: 200, nexted: true });
  assert.deepEqual(runRole(['GM'], { role: 'GM' }), { status: 200, nexted: true });
  assert.equal(runRole(['GM'], {}).status, 403);
});
