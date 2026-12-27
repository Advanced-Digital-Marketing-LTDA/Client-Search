import type { Logger } from 'pino';

/** Does the work for every item at the same time and gives the answers in the items' order. At the first failure it tells the rest to stop, and throws that failure. Every failure is logged, with whether the work was told to stop before it. */
export async function together<Item, Answer>(logger: Logger, signal: AbortSignal, items: readonly Item[], work: (item: Item, signal: AbortSignal) => Promise<Answer>): Promise<Answer[]> {
  const failed = new AbortController();
  const until = AbortSignal.any([signal, failed.signal]);
  return Promise.all(
    items.map(async (item, at) => {
      try {
        return await work(item, until);
      } catch (err) {
        logger.warn({ at, of: items.length, stopped: until.aborted, err }, 'Work done together failed');
        failed.abort(err);
        throw err;
      }
    })
  );
}
