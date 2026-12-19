import type { Server } from 'node:http';
import type { Logger } from 'pino';

/**
 * Logs each cross-site form post SvelteKit refuses. SvelteKit answers those with 403 before the request hook runs, so
 * they carry no x-request-id and would otherwise leave no trace. The path is logged without its query, which can hold
 * tokens.
 */
export function logRefusedCrossSite(server: Server, logger: Logger): void {
  server.prependListener('request', (req, res) => {
    res.once('finish', () => {
      if (res.statusCode !== 403 || res.hasHeader('x-request-id')) return;
      logger.warn(
        {
          method: req.method,
          // A server's requests always have a url; only client-side messages leave it unset.
          path: new URL(req.url!, 'http://request.invalid').pathname,
          origin: req.headers.origin ?? null,
          address: req.socket.remoteAddress,
          forwardedFor: req.headers['x-forwarded-for'] ?? null
        },
        'Cross-site request refused'
      );
    });
  });
  logger.debug('Logging cross-site requests the app refuses');
}
