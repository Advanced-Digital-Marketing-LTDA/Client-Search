import { Writable } from 'node:stream';
import type { Logger } from 'pino';
import { createLogger, type Service } from '../log.js';

export interface CapturedLogs {
  logger: Logger;
  lines: () => Record<string, unknown>[];
  raw: () => string;
}

/** A real logger writing JSON lines into memory, so tests can read exactly what production would print. */
export function captureLogs(service: Service = 'web', env: Record<string, string | undefined> = { LOG_LEVEL: 'trace' }): CapturedLogs {
  let buffer = '';
  const destination = new Writable({
    write(chunk, _encoding, done) {
      buffer += String(chunk);
      done();
    }
  });
  const logger = createLogger(service, destination, env);
  return {
    logger,
    raw: () => buffer,
    lines: () =>
      buffer
        .split('\n')
        .filter(line => line.length > 0)
        .map(line => JSON.parse(line) as Record<string, unknown>)
  };
}
