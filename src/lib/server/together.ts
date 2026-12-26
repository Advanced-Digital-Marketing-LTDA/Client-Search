/** Does the work for every item at the same time and gives the answers in the items' order. At the first failure it tells the rest to stop, and throws that failure. */
export async function together<Item, Answer>(signal: AbortSignal, items: readonly Item[], work: (item: Item, signal: AbortSignal) => Promise<Answer>): Promise<Answer[]> {
  const failed = new AbortController();
  const until = AbortSignal.any([signal, failed.signal]);
  try {
    return await Promise.all(items.map(item => work(item, until)));
  } catch (err) {
    failed.abort(err);
    throw err;
  }
}
