import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createLogger, installProcessHandlers } from './log.js';
import { captureLogs } from './testing/log-capture.js';

describe('createLogger', () => {
  it('writes JSON lines with service, ISO time, level and message', () => {
    const { logger, lines } = captureLogs('worker');
    logger.info({ jobs: 3 }, 'Started');
    const [line] = lines();
    expect(line).toMatchObject({ level: 30, service: 'worker', jobs: 3, msg: 'Started' });
    expect(new Date(String(line?.time)).toISOString()).toBe(line?.time);
  });

  it('uses the configured level and drops quieter lines', () => {
    const { logger, lines } = captureLogs('web', { LOG_LEVEL: 'warn' });
    logger.info('hidden');
    logger.warn('shown');
    expect(lines().map(line => line.msg)).toEqual(['shown']);
  });

  it('logs at debug when LOG_LEVEL is unset', () => {
    expect(createLogger('web', undefined, {}).level).toBe('debug');
  });

  it('logs everything when LOG_LEVEL is invalid, so nothing is lost before startup validation stops the process', () => {
    expect(createLogger('web', undefined, { LOG_LEVEL: 'loud' }).level).toBe('trace');
  });

  it('scrubs secrets from log fields and from child bindings', () => {
    const { logger, raw } = captureLogs();
    logger.child({ apiKey: 'CHILD-SECRET' }).info({ token: 'TOP-SECRET', req: { headers: { authorization: 'Bearer HEADER-SECRET', cookie: 'sid=COOKIE-SECRET' } } }, 'call');
    const text = raw();
    for (const secret of ['CHILD-SECRET', 'TOP-SECRET', 'HEADER-SECRET', 'COOKIE-SECRET']) expect(text).not.toContain(secret);
    expect(text).toContain('[redacted]');
  });

  it('writes errors with stack and cause chain', () => {
    const { logger, lines } = captureLogs();
    logger.error({ err: new Error('outer', { cause: new RangeError('inner') }) }, 'failed');
    const err = lines()[0]?.err as Record<string, unknown>;
    expect(err.type).toBe('Error');
    expect(err.message).toBe('outer');
    expect(String(err.stack)).toContain('outer');
    expect((err.cause as Record<string, unknown>).type).toBe('RangeError');
  });
});

describe('installProcessHandlers', () => {
  function setup() {
    const target = new EventEmitter();
    const exits: number[] = [];
    const capture = captureLogs();
    installProcessHandlers({ logger: capture.logger, target, exit: code => exits.push(code) });
    return { target, exits, ...capture };
  }

  it('logs an unhandled rejection as fatal and exits with 1', () => {
    const { target, exits, lines } = setup();
    target.emit('unhandledRejection', new Error('lost promise'));
    expect(exits).toEqual([1]);
    expect(lines()[0]).toMatchObject({ level: 60, origin: 'unhandledRejection', msg: 'Unhandled promise rejection', err: { message: 'lost promise' } });
  });

  it('logs an uncaught exception as fatal with its origin and exits with 1', () => {
    const { target, exits, lines } = setup();
    target.emit('uncaughtException', new Error('boom'), 'uncaughtException');
    expect(exits).toEqual([1]);
    expect(lines()[0]).toMatchObject({ level: 60, origin: 'uncaughtException', msg: 'Uncaught exception', err: { message: 'boom' } });
  });

  it('logs process warnings and keeps running', () => {
    const { target, exits, lines } = setup();
    target.emit('warning', new Error('deprecated'));
    expect(exits).toEqual([]);
    expect(lines()[0]).toMatchObject({ level: 40, msg: 'Process warning', err: { message: 'deprecated' } });
  });

  it('exits the real process with 1 when no exit function is given', () => {
    const target = new EventEmitter();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      installProcessHandlers({ logger: captureLogs().logger, target });
      target.emit('uncaughtException', new Error('boom'), 'uncaughtException');
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
    }
  });

  it('installs its listeners once per process', () => {
    const { target, logger } = setup();
    installProcessHandlers({ logger, target, exit: () => {} });
    expect(target.listenerCount('unhandledRejection')).toBe(1);
    expect(target.listenerCount('uncaughtException')).toBe(1);
    expect(target.listenerCount('warning')).toBe(1);
  });
});
