import type { DataSource } from 'typeorm';

/**
 * Requêtes SQL qui rendraient le schéma de la base conforme aux entités (ce que ferait `synchronize`).
 * Liste vide = la base est conforme. Ne modifie rien.
 */
export async function schemaDrift(ds: DataSource): Promise<string[]> {
  const log = await ds.driver.createSchemaBuilder().log();
  return log.upQueries.map((q) => q.query);
}

/** Noms des migrations déjà exécutées (liste vide si la table `migrations` n'existe pas encore). */
export async function executedMigrations(ds: DataSource): Promise<string[]> {
  const [{ t }] = await ds.query(`SELECT to_regclass('public.migrations') AS t`);
  if (!t) return [];
  const rows: Array<{ name: string }> = await ds.query('SELECT name FROM migrations ORDER BY id');
  return rows.map((r) => r.name);
}
