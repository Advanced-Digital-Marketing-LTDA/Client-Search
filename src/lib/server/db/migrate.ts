import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Logger } from 'pino';
import { closingAfter, connect } from './client.js';

/** Applies every pending migration in the folder as the owner role. Each migration runs once, in order, in a transaction. */
export async function runMigrations(url: string, logger: Logger, migrationsFolder: string): Promise<void> {
  const { pool, db } = connect(url, logger, { applicationName: 'clientsearch-migrate', max: 1 });
  await closingAfter(
    url,
    logger,
    async () => {
      logger.info({ migrationsFolder }, 'Applying migrations');
      await migrate(db, { migrationsFolder });
      const { rows } = await pool.query<{ count: number }>('select count(*)::int as count from drizzle.__drizzle_migrations');
      logger.info({ applied: rows[0]?.count }, 'Migrations up to date');
    },
    () => pool.end()
  );
}
