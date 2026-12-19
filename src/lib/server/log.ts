import pino, { type Logger } from 'pino';
import { readLogLevel } from './env.js';

/**
 * Structured JSON logs on stdout. Errors are serialised with their stack and full cause chain,
 * so every failure that reaches a log line can be traced to where it started.
 */
export const log: Logger = pino({
  level: readLogLevel(),
  base: { service: process.env.CLIENTSEARCH_PROCESS ?? 'web' },
  timestamp: pino.stdTimeFunctions.isoTime,
  serializers: { err: pino.stdSerializers.errWithCause, error: pino.stdSerializers.errWithCause },
  redact: {
    paths: ['*.apiKey', '*.api_key', '*.token', '*.secret', '*.password', '*.authorization', 'headers.authorization', 'headers.cookie'],
    censor: '[redacted]'
  }
});

export function moduleLogger(module: string, bindings: Record<string, unknown> = {}): Logger {
  return log.child({ module, ...bindings });
}

let processHandlersInstalled = false;

/** Logs any error that escapes a promise chain or the event loop, then exits so the supervisor restarts the process. */
export function installProcessHandlers(logger: Logger = log): void {
  if (processHandlersInstalled) return;
  processHandlersInstalled = true;
  process.on('unhandledRejection', reason => {
    logger.fatal({ err: reason }, 'Unhandled promise rejection');
    process.exitCode = 1;
    logger.flush(() => process.exit(1));
  });
  process.on('uncaughtException', (err, origin) => {
    logger.fatal({ err, origin }, 'Uncaught exception');
    process.exitCode = 1;
    logger.flush(() => process.exit(1));
  });
  process.on('warning', warning => logger.warn({ err: warning }, 'Process warning'));
}
