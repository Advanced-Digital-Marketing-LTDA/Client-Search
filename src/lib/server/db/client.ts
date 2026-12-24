import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Logger } from 'pino';
import { connectionConfig, describeTarget } from './config.js';
import * as schema from './schema.js';

export type Database = NodePgDatabase<typeof schema>;
/** The database or an open transaction on it, for functions that run inside either. */
export type Queryable = Database | Parameters<Parameters<Database['transaction']>[0]>[0];

export interface Connection {
  pool: pg.Pool;
  db: Database;
}

/** Bounds on every connection. Postgres cancels a statement after 15 seconds; the longer query timeout covers a server that never answers. */
const timeouts = { connectionTimeoutMillis: 5_000, statement_timeout: 15_000, query_timeout: 20_000 };

export interface PoolOptions {
  /** Shown in pg_stat_activity, so a database admin can tell the web server, worker and migrations apart. */
  applicationName: string;
  max?: number;
}

/**
 * A connection pool for a URL the env module has already validated. Postgres cancels statements that run longer than
 * 15 seconds; a query that gets no answer at all, such as on a dead network link, fails here after 20 seconds and its
 * connection is discarded. A connection that breaks, idle or in use, is logged instead of crashing the process.
 */
export function connect(url: string, logger: Logger, { applicationName, max = 10 }: PoolOptions): Connection {
  const pool = new pg.Pool({
    ...connectionConfig(url),
    ...timeouts,
    application_name: applicationName,
    max,
    idleTimeoutMillis: 30_000
  });
  pool.on('connect', () => logger.debug({ applicationName }, 'Database connection opened'));
  pool.on('error', err => logger.error({ err, applicationName }, 'Idle database connection failed and was discarded'));
  // The pool listens for a broken connection only while it is idle. One that breaks in use between two queries, such as in an open transaction, has no other listener.
  const failedInUse = (err: Error) => logger.error({ err, applicationName }, 'Database connection failed while in use');
  pool.on('acquire', client => client.on('error', failedInUse));
  pool.on('release', (_err, client) => client.removeListener('error', failedInUse));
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
    await closeAfterFailure(url, logger, close);
    throw err;
  }
  await close();
  return result;
}

/** Closes a connection after other work failed. A failure to close is logged, so the caller can throw the first error. */
export async function closeAfterFailure(url: string, logger: Logger, close: () => Promise<void>): Promise<void> {
  await close().catch((closeError: unknown) => logger.warn({ err: closeError, ...describeTarget(url) }, 'Closing the database connection failed after an earlier error'));
}

/** Runs work on a single connection and always closes it. */
export async function withClient<T>(url: string, logger: Logger, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ ...connectionConfig(url), ...timeouts });
  await client.connect();
  return closingAfter(url, logger, () => work(client), () => client.end());
}
