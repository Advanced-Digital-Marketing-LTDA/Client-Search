import { Server } from 'node:http';
import type { Logger } from 'pino';

/** The most of each caller-written value logged, so a flood of long headers can't write long lines. */
const LOGGED_LENGTH = 200;
const bounded = (value: string | string[] | undefined) => (value === undefined ? null : String(value).slice(0, LOGGED_LENGTH));

/**
 * Logs each cross-site form post SvelteKit refuses. SvelteKit answers those with 403 before the request hook runs, so
 * they carry no x-request-id and would otherwise leave no trace. The path is logged as sent but without its query, which
 * can hold tokens.
 */
export function logRefusedCrossSite(server: Server, logger: Logger): void {
  server.prependListener('request', (req, res) => {
    res.once('finish', () => {
      if (res.statusCode !== 403 || res.hasHeader('x-request-id')) return;
      logger.warn(
        {
          method: req.method,
          // As sent, without the query. Not parsed: a target no URL parser accepts must not throw here. A server's
          // requests always have a url; only client-side messages leave it unset.
          path: bounded(req.url!.split('?', 1)[0]),
          origin: bounded(req.headers.origin),
          address: req.socket.remoteAddress,
          forwardedFor: bounded(req.headers['x-forwarded-for'])
        },
        'Cross-site request refused'
      );
    });
  });
  logger.debug('Logging cross-site requests the app refuses');
}

/**
 * Loads the web server adapter-node built, which starts listening as it loads, and watches it for refused cross-site
 * requests. Requests are only handled on a later turn of the event loop, after the listener is in place.
 */
export async function startServer(entry: string, logger: Logger): Promise<Server> {
  logger.debug({ entry }, 'Loading the web server');
  try {
    const loaded = (await import(/* @vite-ignore */ entry)) as { server?: unknown };
    if (!(loaded.server instanceof Server)) throw new Error(`${entry} does not export the web server as "server"`);
    logRefusedCrossSite(loaded.server, logger);
    return loaded.server;
  } catch (err) {
    logger.fatal({ err, entry }, 'Web server failed to start');
    throw err;
  }
}
