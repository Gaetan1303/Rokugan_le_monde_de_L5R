import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Schéma initial : user, scenario, scene, room, player_in_room.
 *
 * Une base créée auparavant par `synchronize: true` contient déjà ces tables : la migration les ADOPTE sans rien
 * modifier (aucune donnée n'est touchée). La conformité du schéma adopté se vérifie avec `npm run db:status`.
 */
export class InitialSchema1795600000001 implements MigrationInterface {
  name = 'InitialSchema1795600000001';

  public async up(q: QueryRunner): Promise<void> {
    // Nécessaire aux colonnes `uuid DEFAULT uuid_generate_v4()`.
    await q.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
    if (await q.hasTable('user')) return; // base existante : adoptée telle quelle
    for (const sql of STATEMENTS) await q.query(sql);
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const table of ['player_in_room', 'room', 'scene', 'scenario', 'user']) {
      await q.query(`DROP TABLE IF EXISTS "${table}" CASCADE`);
    }
  }
}

const STATEMENTS: string[] = [
  "CREATE TABLE \"user\" (\"id\" uuid NOT NULL DEFAULT uuid_generate_v4(), \"email\" character varying NOT NULL, \"password\" character varying(255) NOT NULL, \"name\" character varying(50) NOT NULL, \"role\" character varying NOT NULL DEFAULT 'joueur', \"createdAt\" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT \"UQ_e12875dfb3b1d92d7d7c5377e22\" UNIQUE (\"email\"), CONSTRAINT \"PK_cace4a159ff9f2512dd42373760\" PRIMARY KEY (\"id\"))",
  "CREATE TABLE \"scenario\" (\"id\" uuid NOT NULL DEFAULT uuid_generate_v4(), \"title\" character varying NOT NULL, \"synopsis\" character varying, \"hooks\" text, \"npcs\" jsonb, \"factions\" jsonb, \"locations\" jsonb, \"rewards\" jsonb, \"difficulty\" character varying NOT NULL DEFAULT 'standard', \"tags\" text, \"createdAt\" TIMESTAMP NOT NULL DEFAULT now(), \"updatedAt\" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT \"PK_ec7b57ee913fb77bb70ed3bc708\" PRIMARY KEY (\"id\"))",
  "CREATE TABLE \"scene\" (\"id\" uuid NOT NULL DEFAULT uuid_generate_v4(), \"title\" character varying NOT NULL, \"description\" text NOT NULL, \"objectives\" text, \"challenges\" text, \"scenarioId\" uuid, CONSTRAINT \"PK_680b182e0d3bd68553f944295f4\" PRIMARY KEY (\"id\"))",
  "CREATE TABLE \"player_in_room\" (\"id\" uuid NOT NULL DEFAULT uuid_generate_v4(), \"role\" character varying NOT NULL DEFAULT 'player', \"character\" jsonb, \"joinedAt\" TIMESTAMP NOT NULL DEFAULT now(), \"lastSeen\" TIMESTAMP, \"roomId\" uuid, \"userId\" uuid, CONSTRAINT \"PK_45a49b4e4c6cc71f861ed879616\" PRIMARY KEY (\"id\"))",
  "CREATE TABLE \"room\" (\"id\" uuid NOT NULL DEFAULT uuid_generate_v4(), \"name\" character varying NOT NULL, \"status\" character varying NOT NULL DEFAULT 'waiting', \"currentScene\" integer NOT NULL DEFAULT '0', \"scenesHistory\" text NOT NULL DEFAULT '', \"maxPlayers\" integer NOT NULL DEFAULT '6', \"isPrivate\" boolean NOT NULL DEFAULT false, \"password\" character varying, \"createdAt\" TIMESTAMP NOT NULL DEFAULT now(), \"updatedAt\" TIMESTAMP NOT NULL DEFAULT now(), \"gmId\" uuid NOT NULL, \"scenarioId\" uuid, CONSTRAINT \"PK_c6d46db005d623e691b2fbcba23\" PRIMARY KEY (\"id\"))",
  "ALTER TABLE \"scene\" ADD CONSTRAINT \"FK_02ed139a8f4f1081f47ad0806d8\" FOREIGN KEY (\"scenarioId\") REFERENCES \"scenario\"(\"id\") ON DELETE CASCADE ON UPDATE NO ACTION",
  "ALTER TABLE \"player_in_room\" ADD CONSTRAINT \"FK_696ca90495320dcb63d93951464\" FOREIGN KEY (\"roomId\") REFERENCES \"room\"(\"id\") ON DELETE CASCADE ON UPDATE NO ACTION",
  "ALTER TABLE \"player_in_room\" ADD CONSTRAINT \"FK_c882160ae1d1075dc7059f0e0c7\" FOREIGN KEY (\"userId\") REFERENCES \"user\"(\"id\") ON DELETE CASCADE ON UPDATE NO ACTION",
  "ALTER TABLE \"room\" ADD CONSTRAINT \"FK_a800d9fa03591fc41cdd22360c5\" FOREIGN KEY (\"gmId\") REFERENCES \"user\"(\"id\") ON DELETE NO ACTION ON UPDATE NO ACTION",
  "ALTER TABLE \"room\" ADD CONSTRAINT \"FK_47b38d8a73cfc805e54b9d7ed62\" FOREIGN KEY (\"scenarioId\") REFERENCES \"scenario\"(\"id\") ON DELETE NO ACTION ON UPDATE NO ACTION",
];
