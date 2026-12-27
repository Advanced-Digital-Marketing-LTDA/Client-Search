import { z } from 'zod';
import { claudeOf } from '../assistant.js';
import type { Claude } from '../ai/claude.js';
import { lockCredits } from '../billing/credits.js';
import type { Queryable } from '../db/client.js';
import { UnreadableKey } from '../providers/keys.js';
import { WordsStopped, type Patience, type WordsFound } from '../search/words.js';
import { record, type Run } from './runs.js';
import { endRun, RESULTS_CREDITS, type MapContext, type RunId } from './searches.js';

/** What a run that reads Google's results through PrismCrawl, and has Claude check them, works with. */
export interface ResultsContext extends MapContext {
  /** Where PrismCrawl and Claude are called. */
  endpoint: string;
  claude: string;
  signal: AbortSignal;
  /** How long PrismCrawl is waited for. */
  patience: Patience;
}

/** What the job of such a run is told. */
export const runPayload: z.ZodType<RunId> = z.object({ searchId: z.uuid(), runId: z.uuid() });

/** Does `find`, and counts the pages it read as the run's usage, also when it stops before its end. */
export async function counted<Found extends { calls: number }>(run: Run, find: () => Promise<Found>): Promise<Found> {
  const count = (calls: number) => record(run, { paid: calls, pages: calls, credits: 0 }, async () => ({}));
  try {
    const found = await find();
    await count(found.calls);
    return found;
  } catch (err) {
    if (err instanceof WordsStopped) await count(err.calls);
    throw err;
  }
}

/** The Claude a run's results are checked by. Throws when its key was deleted while the search ran. */
export async function checkerOf(context: ResultsContext, workspaceId: string): Promise<Claude> {
  const claude = await claudeOf(context, workspaceId);
  if (claude === null) throw new UnreadableKey(`The Claude key of workspace ${workspaceId} was deleted while its search ran`);
  return claude.reading;
}

/** Keeps what a run found with `keep`, which tells how many the workspace did not have, charges the pages that were used and ends the run. All in one go, so a run that fails has kept and taken nothing. */
export async function keepResults(context: ResultsContext, run: Run, { used, unread }: Pick<WordsFound<unknown>, 'used' | 'unread'>, keep: (tx: Queryable) => Promise<number>): Promise<void> {
  const { db, logger, clock } = context;
  await db.transaction(async tx => {
    await lockCredits(tx, run.search.workspaceId);
    await record({ ...run, context: { ...context, db: tx } }, { paid: 0, pages: 0, credits: used * RESULTS_CREDITS }, async step => ({ added: await keep(step) }));
    await endRun({ db: tx, logger, now: clock() }, run.payload, unread === 0 ? 'done' : 'partial');
  });
}
