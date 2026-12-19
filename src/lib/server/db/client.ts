import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Logger } from 'pino';
import { connectionConfig, describeTarget } from './config.js';
import * as schema from './schema.js';

export type Database = NodePgDatabase<typeof schema>;

export interface Connection {
  pool: pg.Pool;
  db: Database;
}

export interface PoolOptions {
  /** Shown in pg_stat_activity, so a database admin can tell the web server, worker and migrations apart. */
  applicationName: string;
  max?: number;
}

/**
 * A connection pool for a URL the env module has already validated. Queries that run longer than 15 seconds are
 * cancelled, and a broken idle connection is logged instead of crashing the process.
 */
export function connect(url: string, logger: Logger, { applicationName, max = 10 }: PoolOptions): Connection {
  const pool = new pg.Pool({
    ...connectionConfig(url),
    application_name: applicationName,
    max,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000
  });
  pool.on('connect', () => logger.debug({ applicationName }, 'Database connection opened'));
  pool.on('error', err => logger.error({ err, applicationName }, 'Idle database connection failed and was discarded'));
  return { pool, db: drizzle(pool, { schema }) };
}

/**
 * Runs work, then closes its connection. If the work failed, a failure to close is logged and the work's own error is
 * the one thrown, so it is never hidden.
 */
export async function closingAfter<T>(url: string, logger: Logger, work: () => Promise<T>, close: () => Promise<void>): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (err) {
    await close().catch((closeError: unknown) => logger.warn({ err: closeError, ...describeTarget(url) }, 'Closing the database connection failed after an earlier error'));
    throw err;
  }
  await close();
  return result;
}

/** Runs work on a single connection and always closes it. */
export async function withClient<T>(url: string, logger: Logger, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(connectionConfig(url));
  await client.connect();
  return closingAfter(url, logger, () => work(client), () => client.end());
}
