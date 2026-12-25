import type { Logger } from 'pino';
import { closeAfterFailure, connect, type Connection } from './client.js';
import { describeTarget } from './config.js';
import { checkDatabase } from './health.js';

let current: Connection | undefined;
let connecting = false;

/** Opens the web server's pool at startup and proves the database answers, so a bad connection stops the start. */
export async function connectWebDatabase(url: string, logger: Logger): Promise<Connection> {
  if (current || connecting) throw new Error('The web database is already connected or connecting');
  connecting = true;
  try {
    const connection = connect(url, logger, { applicationName: 'clientsearch-web' });
    try {
      await checkDatabase(connection.pool);
    } catch (err) {
      logger.error({ err, ...describeTarget(url) }, 'Database did not answer at startup');
      await closeAfterFailure(url, logger, () => connection.pool.end());
      throw err;
    }
    current = connection;
    logger.info(describeTarget(url), 'Database reachable');
    return connection;
  } finally {
    connecting = false;
  }
}

/** The web server's connection. Throws if startup has not connected it, which means init did not run. */
export function webDatabase(): Connection {
  if (!current) throw new Error('The web database was used before the server connected it');
  return current;
}

/** Closes the pool once running queries are done. An open connection, even an idle one, keeps the process from ending. */
export async function closeWebDatabase(logger: Logger): Promise<void> {
  try {
    await webDatabase().pool.end();
  } catch (err) {
    logger.error({ err }, 'Database connections could not be closed');
    throw err;
  }
  logger.info('Database connections closed');
}
