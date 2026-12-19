import type { Logger } from 'pino';
import { connect, type Connection } from './client.js';
import { describeTarget } from './config.js';
import { checkDatabase } from './health.js';

let current: Connection | undefined;

/** Opens the web server's pool at startup and proves the database answers, so a bad connection stops the start. */
export async function connectWebDatabase(url: string, logger: Logger): Promise<Connection> {
  if (current) throw new Error('The web database is already connected');
  const connection = connect(url, logger, { applicationName: 'clientsearch-web' });
  try {
    await checkDatabase(connection.pool);
  } catch (err) {
    logger.error({ err, ...describeTarget(url) }, 'Database did not answer at startup');
    await connection.pool.end();
    throw err;
  }
  current = connection;
  logger.info(describeTarget(url), 'Database reachable');
  return connection;
}

/** The web server's connection. Throws if startup has not connected it, which means init did not run. */
export function webDatabase(): Connection {
  if (!current) throw new Error('The web database was used before the server connected it');
  return current;
}
