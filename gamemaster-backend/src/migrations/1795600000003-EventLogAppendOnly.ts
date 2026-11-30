import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Verrou « ajout seul » du journal : UPDATE et DELETE sur event_log sont refusés par la base elle-même. Une
 * correction passe par un nouvel événement compensatoire. (TypeORM ne sait pas déclarer de trigger : migration SQL.)
 *
 * Pour l'anonymisation RGPD (ticket S8-3), passer par une fonction SECURITY DEFINER dédiée plutôt que de lever ce
 * verrou. Idempotente : peut être rejouée sans effet.
 */
export class EventLogAppendOnly1795600000003 implements MigrationInterface {
  name = 'EventLogAppendOnly1795600000003';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE OR REPLACE FUNCTION forbid_event_log_mutation() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'event_log est en ajout seul : % interdit', TG_OP;
      END;
      $$ LANGUAGE plpgsql`);
    await q.query('DROP TRIGGER IF EXISTS event_log_append_only ON event_log');
    await q.query(`CREATE TRIGGER event_log_append_only
      BEFORE UPDATE OR DELETE ON event_log
      FOR EACH ROW EXECUTE FUNCTION forbid_event_log_mutation()`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TRIGGER IF EXISTS event_log_append_only ON event_log');
    await q.query('DROP FUNCTION IF EXISTS forbid_event_log_mutation()');
  }
}
