import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Journal d'événements (event_log, ajout seul), compteurs de séquence (event_sequence) et boîte d'envoi
 * transactionnelle (outbox) : voir docs/REALTIME.md. Chaque table est créée seulement si elle n'existe pas déjà
 * (base antérieure créée par `synchronize: true`).
 */
export class EventLogAndOutbox1795600000002 implements MigrationInterface {
  name = 'EventLogAndOutbox1795600000002';

  public async up(q: QueryRunner): Promise<void> {
    for (const [table, statements] of Object.entries(TABLES)) {
      if (await q.hasTable(table)) continue;
      for (const sql of statements) await q.query(sql);
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const table of ['outbox', 'event_sequence', 'event_log']) await q.query(`DROP TABLE IF EXISTS "${table}" CASCADE`);
  }
}

const TABLES: Record<string, string[]> = {
  event_log: [
    "CREATE TABLE \"event_log\" (\"eventId\" uuid NOT NULL, \"realmId\" character varying(64) NOT NULL, \"scope\" character varying(128) NOT NULL, \"seq\" bigint NOT NULL, \"type\" character varying(64) NOT NULL, \"v\" integer NOT NULL, \"actorId\" character varying(64), \"data\" jsonb NOT NULL, \"createdAt\" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT \"PK_4bdffc73a2d72c7cde9626d4b6d\" PRIMARY KEY (\"eventId\"))",
    "CREATE INDEX \"IDX_64a793d76c6ff0a52f7d8e7591\" ON \"event_log\" (\"realmId\", \"createdAt\") ",
    "CREATE UNIQUE INDEX \"IDX_377461381ea4652a610fbd2730\" ON \"event_log\" (\"realmId\", \"scope\", \"seq\") ",
  ],
  event_sequence: [
    "CREATE TABLE \"event_sequence\" (\"realmId\" character varying(64) NOT NULL, \"scope\" character varying(128) NOT NULL, \"last\" bigint NOT NULL DEFAULT '0', CONSTRAINT \"PK_8ad2ef37e0b8e070fbd9b33d8c6\" PRIMARY KEY (\"realmId\", \"scope\"))",
  ],
  outbox: [
    "CREATE TABLE \"outbox\" (\"id\" BIGSERIAL NOT NULL, \"eventId\" uuid NOT NULL, \"topic\" character varying(255) NOT NULL, \"isPrivate\" boolean NOT NULL DEFAULT false, \"status\" character varying(16) NOT NULL DEFAULT 'pending', \"attempts\" integer NOT NULL DEFAULT '0', \"nextAttemptAt\" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), \"lockedUntil\" TIMESTAMP WITH TIME ZONE, \"publishedAt\" TIMESTAMP WITH TIME ZONE, \"lastError\" text, CONSTRAINT \"PK_340ab539f309f03bdaa14aa7649\" PRIMARY KEY (\"id\"))",
    "CREATE INDEX \"IDX_9c73258b2a06124401a84076b2\" ON \"outbox\" (\"status\", \"nextAttemptAt\") ",
  ],
};
