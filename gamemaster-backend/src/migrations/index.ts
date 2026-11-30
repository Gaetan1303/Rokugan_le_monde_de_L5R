import type { MigrationInterface } from 'typeorm';
// <migrations:imports>
import { InitialSchema1795600000001 } from './1795600000001-InitialSchema.js';
import { EventLogAndOutbox1795600000002 } from './1795600000002-EventLogAndOutbox.js';
import { EventLogAppendOnly1795600000003 } from './1795600000003-EventLogAppendOnly.js';
// </migrations:imports>

/**
 * Liste ORDONNÉE des migrations. Une migration absente d'ici n'est jamais exécutée : un test vérifie que chaque
 * fichier du dossier est bien listé. `npm run db:generate` ajoute lui-même les nouvelles migrations.
 */
export const migrations: Array<new () => MigrationInterface> = [
  // <migrations:list>
  InitialSchema1795600000001,
  EventLogAndOutbox1795600000002,
  EventLogAppendOnly1795600000003,
  // </migrations:list>
];
