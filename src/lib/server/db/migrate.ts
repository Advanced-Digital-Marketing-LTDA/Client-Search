import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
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

/** The advisory lock a process holds while it migrates. The web server and the worker start together on each new version, and each applies its migrations first. */
export const MIGRATION_LOCK = 7_426_113;
const LOCK_WAIT = { waitMs: 60_000, retryMs: 250 };

/** Takes the migration lock on the pool's one connection, which holds it until it closes, or fails when another process keeps it for too long. */
async function lockMigrations(pool: pg.Pool, logger: Logger, { waitMs, retryMs }: typeof LOCK_WAIT): Promise<void> {
  const giveUpAt = Date.now() + waitMs;
  for (let attempt = 0; ; attempt++) {
    const { rows } = await pool.query<{ locked: boolean }>('select pg_try_advisory_lock($1) as locked', [MIGRATION_LOCK]);
    if (rows[0]?.locked) return;
    if (Date.now() >= giveUpAt) throw new Error(`Another process has been migrating this database for ${waitMs} ms`);
    if (attempt === 0) logger.info('Another process is migrating; waiting for it');
    await sleep(retryMs);
  }
}

/** Applies every pending migration in the folder as the owner role, in order, all in one transaction, and proves the database matches the folder. One process migrates at a time. */
export async function runMigrations(url: string, logger: Logger, migrationsFolder: string, lockWait = LOCK_WAIT): Promise<void> {
  const { pool, db } = connect(url, logger, { applicationName: 'clientsearch-migrate', max: 1 });
  await closingAfter(
    url,
    logger,
    async () => {
      await lockMigrations(pool, logger, lockWait);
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
