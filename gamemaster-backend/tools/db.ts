/**
 * Outil de migrations. Usage (depuis gamemaster-backend) :
 *   npm run db:status                 migrations exécutées / en attente + conformité du schéma aux entités
 *   npm run db:migrate                exécute les migrations en attente
 *   npm run db:revert                 annule la dernière migration
 *   npm run db:generate -- NomDuChangement   génère une migration à partir de la différence entités ↔ base
 *
 * Workflow : tu modifies une entité (src/models) → `db:generate` → tu RELIS le fichier produit → `db:migrate`.
 * La base visée est DATABASE_URL.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDataSource } from '../src/data-source.js';
import { executedMigrations, schemaDrift } from '../src/dbMigrations.js';
import { migrations } from '../src/migrations/index.js';

const [, , command, nameArg] = process.argv;
const ds = createDataSource({ migrationsRun: false, synchronize: false });
const migrationsDir = fileURLToPath(new URL('../src/migrations/', import.meta.url));

const nameOf = (m: new () => unknown) => (new m() as { name?: string }).name ?? m.name;

async function pendingMigrations(): Promise<string[]> {
  const done = new Set(await executedMigrations(ds));
  return migrations.map(nameOf).filter((n) => !done.has(n));
}

async function status(): Promise<number> {
  const done = new Set(await executedMigrations(ds));
  console.log('Migrations :');
  for (const n of migrations.map(nameOf)) console.log(`  [${done.has(n) ? 'x' : ' '}] ${n}${done.has(n) ? '' : '   (en attente)'}`);
  const pending = await pendingMigrations();
  const diff = await schemaDrift(ds);
  console.log('');
  if (diff.length === 0) console.log('✔ Le schéma de la base est conforme aux entités.');
  else {
    console.log(`✘ Le schéma diffère des entités (${diff.length} requête(s)) :`);
    diff.slice(0, 15).forEach((q) => console.log('   ' + q.slice(0, 160)));
    if (pending.length === 0) console.log('\n→ Une migration manque : npm run db:generate -- NomDuChangement');
    else console.log('\n→ Des migrations sont en attente : npm run db:migrate');
  }
  return pending.length === 0 && diff.length === 0 ? 0 : 1;
}

async function generate(name: string | undefined): Promise<number> {
  if (!name || !/^[A-Z][A-Za-z0-9]{2,60}$/.test(name)) {
    console.error('Donne un nom en PascalCase : npm run db:generate -- AjoutTablePersonnage');
    return 2;
  }
  const pending = await pendingMigrations();
  if (pending.length > 0) {
    console.error(`Des migrations sont en attente (${pending.join(', ')}). Lance d'abord : npm run db:migrate`);
    return 1;
  }
  const log = await ds.driver.createSchemaBuilder().log();
  if (log.upQueries.length === 0) {
    console.log('Aucune différence entre les entités et la base : rien à générer.');
    return 0;
  }
  const ts = Date.now();
  const className = `${name}${ts}`;
  const fileBase = `${ts}-${name}`;
  const list = (qs: string[]) => '[\n' + qs.map((q) => '      ' + JSON.stringify(q)).join(',\n') + ',\n    ]';
  const up = log.upQueries.map((q) => q.query);
  const down = [...log.downQueries].reverse().map((q) => q.query);
  writeFileSync(
    `${migrationsDir}${fileBase}.ts`,
    `import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ${name} : généré par \`npm run db:generate\`. RELIS ce fichier avant de l'exécuter : une colonne renommée apparaît
 * comme « supprimée puis ajoutée » (perte de données) et doit être réécrite à la main avec RENAME COLUMN.
 */
export class ${className} implements MigrationInterface {
  name = '${className}';

  public async up(q: QueryRunner): Promise<void> {
    for (const sql of ${list(up)}) await q.query(sql);
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const sql of ${list(down)}) await q.query(sql);
  }
}
`,
  );
  const indexPath = `${migrationsDir}index.ts`;
  let index = readFileSync(indexPath, 'utf8');
  index = index.replace('// </migrations:imports>', `import { ${className} } from './${fileBase}.js';\n// </migrations:imports>`);
  index = index.replace('  // </migrations:list>', `  ${className},\n  // </migrations:list>`);
  writeFileSync(indexPath, index);
  console.log(`✔ Migration générée : src/migrations/${fileBase}.ts (${up.length} requête(s)) et ajoutée à src/migrations/index.ts`);
  console.log('  Relis-la, puis : npm run db:migrate');
  return 0;
}

let code = 0;
await ds.initialize();
try {
  if (command === 'status') code = await status();
  else if (command === 'migrate') {
    const done = await ds.runMigrations({ transaction: 'each' });
    console.log(done.length ? `✔ Exécutées : ${done.map((m) => m.name).join(', ')}` : 'Rien à exécuter : la base est à jour.');
  } else if (command === 'revert') {
    await ds.undoLastMigration({ transaction: 'each' });
    console.log('✔ Dernière migration annulée.');
  } else if (command === 'generate') code = await generate(nameArg);
  else {
    console.error('Commandes : status | migrate | revert | generate <Nom>');
    code = 2;
  }
} catch (error) {
  console.error('✘', (error as Error).message);
  code = 1;
} finally {
  await ds.destroy();
}
process.exit(code);
