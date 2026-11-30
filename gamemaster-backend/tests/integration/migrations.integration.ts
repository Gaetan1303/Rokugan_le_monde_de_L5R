/**
 * Tests d'intégration des MIGRATIONS sur une VRAIE base PostgreSQL.
 *   INTEGRATION_DATABASE_URL=postgresql://... npm run test:integration
 * ⚠️ La base ciblée est VIDÉE (DROP SCHEMA public) à chaque test.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { DataSource, Entity, PrimaryColumn } from 'typeorm';
import { User } from '../../src/models/User.js';
import { Scene } from '../../src/models/Scene.js';
import { Scenario } from '../../src/models/Scenario.js';
import { Room } from '../../src/models/Room.js';
import { PlayerInRoom } from '../../src/models/PlayerInRoom.js';
import { EventLog } from '../../src/models/EventLog.js';
import { EventSequence } from '../../src/models/EventSequence.js';
import { Outbox } from '../../src/models/Outbox.js';
import { migrations } from '../../src/migrations/index.js';
import { executedMigrations, schemaDrift } from '../../src/dbMigrations.js';

const url = process.env.INTEGRATION_DATABASE_URL;
const skip = !url;
const ORIGINAL = [User, Scene, Scenario, Room, PlayerInRoom];             // schéma d'avant le journal d'événements
const ALL = [...ORIGINAL, EventLog, EventSequence, Outbox];
const NAMES = migrations.map((m) => (new m() as { name: string }).name);

const make = (over: Record<string, unknown> = {}) =>
  new DataSource({ type: 'postgres', url, entities: ALL, migrations, migrationsTableName: 'migrations', synchronize: false, migrationsRun: false, ...over } as never);

async function resetSchema() {
  const ds = make();
  await ds.initialize();
  await ds.query('DROP SCHEMA public CASCADE');
  await ds.query('CREATE SCHEMA public');
  await ds.destroy();
}

/** Empreinte du schéma : colonnes, index et contraintes (hors table `migrations`). */
async function signature(ds: DataSource) {
  const columns = await ds.query(`SELECT table_name, column_name, data_type, character_maximum_length, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> 'migrations' ORDER BY 1, 2`);
  const indexes = await ds.query(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename <> 'migrations' ORDER BY 1, 2`);
  const constraints = await ds.query(`SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conrelid::regclass::text <> 'migrations' ORDER BY 1, 2`);
  return { columns, indexes, constraints };
}
const hasTrigger = async (ds: DataSource) => (await ds.query(`SELECT 1 FROM pg_trigger WHERE tgname = 'event_log_append_only'`)).length === 1;
const tables = async (ds: DataSource) => (await ds.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`)).map((r: any) => r.table_name);

test('base vide : les migrations produisent EXACTEMENT le même schéma que les entités', { skip }, async () => {
  await resetSchema();
  let ds = make();
  await ds.initialize();
  await ds.runMigrations({ transaction: 'each' });
  const viaMigrations = await signature(ds);
  assert.deepEqual(await schemaDrift(ds), [], 'le schéma doit être conforme aux entités');
  assert.deepEqual(await executedMigrations(ds), NAMES);
  await ds.destroy();

  await resetSchema();
  ds = make({ synchronize: true });
  await ds.initialize();
  const viaSync = await signature(ds);
  await ds.destroy();

  assert.deepEqual(viaMigrations.columns, viaSync.columns, 'colonnes');
  assert.deepEqual(viaMigrations.indexes, viaSync.indexes, 'index');
  assert.deepEqual(viaMigrations.constraints, viaSync.constraints, 'contraintes');
  assert.ok(viaMigrations.columns.length > 40, 'le schéma n’est pas vide');
});

test('ancienne base (créée par synchronize, avant le journal d’événements) : adoptée, données intactes', { skip }, async () => {
  await resetSchema();
  const old = make({ synchronize: true, entities: ORIGINAL });
  await old.initialize();
  await old.query(`INSERT INTO "user"(email, password, name) VALUES ('mj@x.fr', '$2b$10$hash', 'MJ'), ('al@x.fr', '$2b$10$hash', 'Alice')`);
  await old.query(`INSERT INTO room(name, "gmId") SELECT 'Ma table', id FROM "user" WHERE email = 'mj@x.fr'`);
  assert.deepEqual(await tables(old), ['player_in_room', 'room', 'scenario', 'scene', 'user']);
  await old.destroy();

  const ds = make();
  await ds.initialize();
  const done = await ds.runMigrations({ transaction: 'each' });
  assert.equal(done.length, 3, 'les trois migrations sont enregistrées');
  assert.equal((await ds.query(`SELECT count(*)::int AS n FROM "user"`))[0].n, 2, 'utilisateurs conservés');
  assert.equal((await ds.query(`SELECT name FROM room`))[0].name, 'Ma table', 'table de jeu conservée');
  assert.deepEqual(await tables(ds), ['event_log', 'event_sequence', 'migrations', 'outbox', 'player_in_room', 'room', 'scenario', 'scene', 'user']);
  assert.deepEqual(await schemaDrift(ds), [], 'conforme après adoption');
  assert.equal(await hasTrigger(ds), true);
  await ds.destroy();
});

test('base de développement actuelle (toutes les tables créées par synchronize) : adoptée', { skip }, async () => {
  await resetSchema();
  const dev = make({ synchronize: true });
  await dev.initialize();
  await dev.query(`INSERT INTO "user"(email, password, name) VALUES ('mj@x.fr', '$2b$10$hash', 'MJ')`);
  await dev.query(`INSERT INTO event_log("eventId", "realmId", scope, seq, type, v, data) VALUES (uuid_generate_v4(), 'r', 'table:t', 1, 'chat.message', 1, '{}')`);
  await dev.destroy();

  const ds = make();
  await ds.initialize();
  assert.equal((await ds.runMigrations({ transaction: 'each' })).length, 3);
  assert.equal((await ds.query(`SELECT count(*)::int AS n FROM event_log`))[0].n, 1, 'événements conservés');
  assert.deepEqual(await schemaDrift(ds), []);
  assert.equal(await hasTrigger(ds), true, 'le verrou est posé même sur une base adoptée');
  await ds.destroy();
});

test('ré-exécution : rien à faire (idempotent)', { skip }, async () => {
  await resetSchema();
  const ds = make();
  await ds.initialize();
  assert.equal((await ds.runMigrations({ transaction: 'each' })).length, 3);
  assert.equal((await ds.runMigrations({ transaction: 'each' })).length, 0);
  assert.deepEqual(await executedMigrations(ds), NAMES);
  await ds.destroy();
});

test('migrationsRun : les migrations s’exécutent toutes seules au démarrage', { skip }, async () => {
  await resetSchema();
  const ds = make({ migrationsRun: true });
  await ds.initialize();
  assert.deepEqual(await executedMigrations(ds), NAMES);
  assert.deepEqual(await schemaDrift(ds), []);
  await ds.destroy();
});

test('annulation de la dernière migration puis rejeu', { skip }, async () => {
  await resetSchema();
  const ds = make();
  await ds.initialize();
  await ds.runMigrations({ transaction: 'each' });
  assert.equal(await hasTrigger(ds), true);
  await ds.undoLastMigration({ transaction: 'each' });
  assert.equal(await hasTrigger(ds), false, 'le verrou est retiré');
  assert.deepEqual(await executedMigrations(ds), NAMES.slice(0, 2));
  await ds.runMigrations({ transaction: 'each' });
  assert.equal(await hasTrigger(ds), true);
  await ds.destroy();
});

test('annuler toutes les migrations vide le schéma, les rejouer le recrée à l’identique', { skip }, async () => {
  await resetSchema();
  const ds = make();
  await ds.initialize();
  await ds.runMigrations({ transaction: 'each' });
  const before = await signature(ds);
  for (let i = 0; i < 3; i++) await ds.undoLastMigration({ transaction: 'each' });
  assert.deepEqual(await tables(ds), ['migrations']);
  await ds.runMigrations({ transaction: 'each' });
  assert.deepEqual(await signature(ds), before);
  await ds.destroy();
});

test('journal d’événements verrouillé : INSERT permis, UPDATE et DELETE refusés par la base', { skip }, async () => {
  await resetSchema();
  const ds = make();
  await ds.initialize();
  await ds.runMigrations({ transaction: 'each' });
  await ds.query(`INSERT INTO event_log("eventId", "realmId", scope, seq, type, v, data) VALUES (uuid_generate_v4(), 'r', 'table:t', 1, 'chat.message', 1, '{}')`);
  await assert.rejects(ds.query(`UPDATE event_log SET type = 'x'`), /ajout seul/);
  await assert.rejects(ds.query(`DELETE FROM event_log`), /ajout seul/);
  assert.equal((await ds.query(`SELECT count(*)::int AS n FROM event_log`))[0].n, 1);
  await ds.destroy();
});

test('une nouvelle entité ne modifie JAMAIS la base sans migration (contrairement à synchronize)', { skip }, async () => {
  await resetSchema();
  @Entity('sonde_test')
  class Sonde { @PrimaryColumn({ type: 'int' }) id!: number; }
  const ds = make({ entities: [...ALL, Sonde], migrationsRun: true });
  await ds.initialize();
  assert.ok(!(await tables(ds)).includes('sonde_test'), 'la table ne doit pas être créée toute seule');
  const diff = await schemaDrift(ds);
  assert.ok(diff.some((q) => q.includes('CREATE TABLE "sonde_test"')), 'la dérive doit être détectée et signalée');
  await ds.destroy();
});

test('une colonne ajoutée à la main est signalée comme dérive (sans rien supprimer toute seule)', { skip }, async () => {
  await resetSchema();
  const ds = make({ migrationsRun: true });
  await ds.initialize();
  await ds.query(`ALTER TABLE scene ADD COLUMN "colonne_en_trop" integer`);
  const diff = await schemaDrift(ds);
  assert.ok(diff.some((q) => q.includes('colonne_en_trop')));
  assert.ok((await ds.query(`SELECT 1 FROM information_schema.columns WHERE column_name = 'colonne_en_trop'`)).length === 1, 'la colonne n’a pas été supprimée');
  await ds.destroy();
});
after(() => {});
