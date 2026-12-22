import type { Logger } from 'pino';

/** Does the same work for each item. One that fails is logged and does not stop the others; the errors are thrown together at the end, so the job fails too. */
export async function eachAlone<Item>(logger: Logger, what: string, items: readonly Item[], work: (item: Item) => Promise<unknown>): Promise<void> {
  const failures: unknown[] = [];
  for (const item of items) {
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
