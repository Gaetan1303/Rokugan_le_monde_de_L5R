import 'dotenv/config';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { decideDbSsl, withoutSslParams } from './dbSsl.js';

import { User } from './models/User.js';
import { Scene } from './models/Scene.js';
import { Scenario } from './models/Scenario.js';
import { Room } from './models/Room.js';
import { PlayerInRoom } from './models/PlayerInRoom.js';
import { EventLog } from './models/EventLog.js';
import { EventSequence } from './models/EventSequence.js';
import { Outbox } from './models/Outbox.js';
import { migrations } from './migrations/index.js';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error(
    "DATABASE_URL n'est pas défini dans les variables d'environnement."
  );
}

const isProduction = process.env.NODE_ENV === 'production';

const dbSsl = decideDbSsl(databaseUrl, process.env);

/**
 * Évolution du schéma. Par défaut : MIGRATIONS (src/migrations), exécutées automatiquement au démarrage.
 *  - DB_MIGRATIONS_RUN=false : ne pas les exécuter au démarrage (à lancer à la main : npm run db:migrate) ;
 *  - DB_SYNCHRONIZE=true : ancien comportement (TypeORM modifie le schéma tout seul), pour expérimenter en
 *    développement SEULEMENT. Interdit en production : il peut supprimer des colonnes et leurs données.
 */
const synchronize = process.env.DB_SYNCHRONIZE === 'true';
if (synchronize && isProduction) {
  throw new Error(
    'DB_SYNCHRONIZE=true est interdit en production : le schéma ne doit évoluer que par migrations (npm run db:generate).'
  );
}
const runMigrations = process.env.DB_MIGRATIONS_RUN !== 'false' && !synchronize;
const schemaMode = synchronize ? 'synchronize (développement)' : runMigrations ? 'migrations automatiques' : 'migrations manuelles';

console.log(
  `PostgreSQL: ${isProduction ? 'production' : 'development'} / TLS ${dbSsl.enabled ? `activé (${dbSsl.reason})` : 'désactivé'} / schéma : ${schemaMode}`
);

export const ENTITIES = [User, Scene, Scenario, Room, PlayerInRoom, EventLog, EventSequence, Outbox];

/** Fabrique une connexion. `overrides` sert aux outils (tools/db.ts) et aux tests. */
export function createDataSource(overrides: Partial<DataSourceOptions> = {}): DataSource {
  return new DataSource({
    type: 'postgres',

    // Les paramètres TLS de l'URL sont retirés : seule la décision de decideDbSsl s'applique (voir dbSsl.ts).
    url: withoutSslParams(databaseUrl as string),

    // Liste explicite (et non un motif de fichiers) : indépendante du dossier de lancement, identique en
    // développement (tsx) et en production (dist/).
    entities: ENTITIES,
    migrations,
    migrationsTableName: 'migrations',
    migrationsRun: runMigrations,
    synchronize,

    logging: false,

    connectTimeoutMS: 15000,

    ssl: dbSsl.enabled ? { rejectUnauthorized: dbSsl.rejectUnauthorized } : false,
    ...overrides,
  } as DataSourceOptions);
}

export const AppDataSource = createDataSource();
export const schemaIsManagedByMigrations = !synchronize;
