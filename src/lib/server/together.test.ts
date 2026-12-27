import { describe, expect, it } from 'vitest';
import { captureLogs } from './testing/log-capture.js';
import { together } from './together.js';

describe('together', () => {
  /** Work that ends only when it is told to stop, and says why it was. */
  const untilStopped = (signal: AbortSignal, reasons: unknown[]) =>
    new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => {
        reasons.push(signal.reason);
        reject(signal.reason as Error);
      });
    });

  it('starts all the work at once and gives the answers in the items’ order', async () => {
    const last = Promise.withResolvers<void>();
    const work = async (item: number) => {
      if (item === 3) last.resolve();
      await last.promise;
      return item * 2;
    };
    expect(await together(captureLogs().logger, new AbortController().signal, [1, 2, 3], work)).toEqual([2, 4, 6]);
  });

  it('tells the rest to stop at the first failure, and throws that one', async () => {
    const reasons: unknown[] = [];
    const failure = new Error('refused');
    await expect(together(captureLogs().logger, new AbortController().signal, ['waits', 'fails', 'waits'], async (item, signal) => (item === 'fails' ? Promise.reject(failure) : untilStopped(signal, reasons)))).rejects.toBe(failure);
    expect(reasons).toEqual([failure, failure]);
  });

  it('logs every failure, those after the first one too', async () => {
    const logs = captureLogs();
    const ends = [Promise.withResolvers<never>(), Promise.withResolvers<never>()];
    const all = together(logs.logger, new AbortController().signal, ends, end => end.promise);
    ends[1]!.reject(new Error('refused'));
    await expect(all).rejects.toThrow('refused');
    ends[0]!.reject(new Error('timed out'));
    await expect.poll(() => logs.lines()).toMatchObject([
      { level: 40, msg: 'Work done together failed', at: 1, of: 2, stopped: false, err: { message: 'refused' } },
      { level: 40, at: 0, of: 2, stopped: true, err: { message: 'timed out' } }
    ]);
  });

  it('stops all the work when its caller does', async () => {
    const reasons: unknown[] = [];
    const caller = new AbortController();
    const all = together(captureLogs().logger, caller.signal, [1, 2], (_, signal) => untilStopped(signal, reasons));
    const stopped = new Error('the worker stops');
    caller.abort(stopped);
    await expect(all).rejects.toBe(stopped);
    expect(reasons).toEqual([stopped, stopped]);
  });
});
