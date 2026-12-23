import type { Logger } from 'pino';

/**
 * Does the same work for each item. One that fails is logged and does not stop the others; the errors are thrown together
 * at the end, so the job fails too. Once the signal aborts, as when the job's lease ran out, no further item is begun and it throws.
 */
export async function eachAlone<Item>(logger: Logger, what: string, items: readonly Item[], signal: AbortSignal, work: (item: Item) => Promise<unknown>): Promise<void> {
  const failures: unknown[] = [];
  for (const [at, item] of items.entries()) {
    if (signal.aborted) {
      logger.error({ what, done: at, left: items.length - at, failed: failures.length }, 'Stopped before every item of a job was done');
      throw signal.reason;
    }
    try {
      await work(item);
    } catch (err) {
      logger.error({ what, item, err }, 'One item of a job failed; the others go on');
      failures.push(err);
    }
  }
  logger.debug({ what, items: items.length, failed: failures.length }, 'Items of a job done');
  if (failures.length > 0) throw new AggregateError(failures, `Failed to ${what} for ${failures.length} of ${items.length}`);
}
