import type { EventEmitter } from 'node:events';
import pino, { type DestinationStream, type Logger } from 'pino';
import { logLevelOf } from './env.js';
import { scrub } from './redact.js';

export type Service = 'web' | 'worker' | 'migrate' | 'setup' | 'retention' | 'provision';

/**
 * JSON logs on stdout. Every logged object is scrubbed of credentials, and errors are written with
 * their stack and full cause chain so a failure can be traced to where it started.
 */
export function createLogger(service: Service, destination?: DestinationStream, source: Record<string, string | undefined> = process.env): Logger {
  const options: pino.LoggerOptions = {
    // An invalid LOG_LEVEL logs everything until startup validation stops the process and names it.
    level: logLevelOf(source) ?? 'trace',
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    // Errors are already serialised by scrub(); pino's own error serialiser would relabel them.
    serializers: { err: passThrough, error: passThrough },
    formatters: {
      log: object => scrub(object) as Record<string, unknown>,
      bindings: bindings => scrub(bindings) as Record<string, unknown>
    }
  };
  return scrubChildBindings(destination ? pino(options, destination) : pino(options));
}

function passThrough(value: unknown): unknown {
  return value;
}

/** pino does not pass child bindings through formatters, so scrub them on the way in, for children of children too. */
function scrubChildBindings(logger: Logger): Logger {
  const child = logger.child.bind(logger) as unknown as (bindings: pino.Bindings, options?: pino.ChildLoggerOptions) => Logger;
  const scrubbed = (bindings: pino.Bindings, options?: pino.ChildLoggerOptions) => scrubChildBindings(child(scrub(bindings) as pino.Bindings, options));
  logger.child = scrubbed as unknown as Logger['child'];
  return logger;
}

export const log: Logger = createLogger('web');

interface ProcessHandlerOptions {
  logger: Logger;
  target?: EventEmitter;
  exit?: (code: number) => void;
}

const installed = new WeakSet<EventEmitter>();

/** Logs any error that escapes a promise chain or the event loop, then exits so the supervisor restarts the process. */
export function installProcessHandlers({ logger, target = process, exit = code => process.exit(code) }: ProcessHandlerOptions): void {
  if (installed.has(target)) return;
  installed.add(target);
  const fail = (fields: Record<string, unknown>, message: string) => {
    logger.fatal(fields, message);
    logger.flush(() => exit(1));
  };
  target.on('unhandledRejection', (reason: unknown) => fail({ err: reason, origin: 'unhandledRejection' }, 'Unhandled promise rejection'));
  target.on('uncaughtException', (err: unknown, origin: unknown) => fail({ err, origin }, 'Uncaught exception'));
  target.on('warning', (warning: unknown) => logger.warn({ err: warning }, 'Process warning'));
}
