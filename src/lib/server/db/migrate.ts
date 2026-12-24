import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Logger } from 'pino';
import { closingAfter, connect } from './client.js';

/** A row Drizzle writes for each migration it applies: the hash of its SQL, and its date in the journal, which pg reads as text. */
interface AppliedMigration {
  hash: string;
  created_at: string;
}

/**
 * Names the migrations in the folder that the database has not applied exactly as they are written now. Drizzle skips a
 * migration older than the newest applied one, and ignores edits to an applied one, both without saying so.
 * The date is compared too, so that a skipped migration is not taken for an applied one with the same SQL.
 */
function notApplied(migrationsFolder: string, applied: AppliedMigration[]): string[] {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string }[] };
  const isApplied = readMigrationFiles({ migrationsFolder }).map(({ hash, folderMillis }) => applied.some(row => row.hash === hash && Number(row.created_at) === folderMillis));
  return journal.entries.map(entry => entry.tag).filter((_, index) => !isApplied[index]);
}

/** Applies every pending migration in the folder as the owner role, in order, all in one transaction, and proves the database matches the folder. */
export async function runMigrations(url: string, logger: Logger, migrationsFolder: string): Promise<void> {
  const { pool, db } = connect(url, logger, { applicationName: 'clientsearch-migrate', max: 1 });
  await closingAfter(
    url,
    logger,
    async () => {
      logger.info({ migrationsFolder }, 'Applying migrations');
      await migrate(db, { migrationsFolder });
      const { rows } = await pool.query<AppliedMigration>('select hash, created_at from drizzle.__drizzle_migrations');
      const missing = notApplied(migrationsFolder, rows);
      if (missing.length > 0) throw new Error(`The database does not match the migrations folder; not applied as written: ${missing.join(', ')}`);
      logger.info({ applied: rows.length }, 'Migrations up to date');
    },
    () => pool.end()
  );
}
