import { and, asc, eq, inArray, isNull, ne, notInArray, or } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { findScores, queries, queryRuns, searches, searchQueries, workspaceFinds } from '../db/schema.js';
import { goodEnough, ofScore } from '../finds.js';
import { FREE_SOURCES, slotAfterEmpty, waitAfterEmpty } from './plan.js';

/** What a search holds while it runs at the frequency its user chose. */
export const CHOSEN_PACE = { emptyRuns: null, slowedUntil: null };

type Search = typeof searches.$inferSelect;

/** The searches of these workspaces on the query that are not paused. */
const runningOn = (tx: Queryable, queryId: string, workspaceIds: readonly string[]) =>
  and(inArray(searches.workspaceId, [...workspaceIds]), isNull(searches.pausedAt), inArray(searches.id, tx.select({ id: searchQueries.searchId }).from(searchQueries).where(eq(searchQueries.queryId, queryId))));

/** Whether a search wants a query run now: its wait is over, or the query missed the run the wait began with, as one that failed or had no key then did. */
function wants({ frequency, emptyRuns, slowedUntil }: Pick<Search, 'frequency' | 'emptyRuns' | 'slowedUntil'>, coveredUntil: Date, now: Date): boolean {
  if (emptyRuns === null || slowedUntil === null) return true;
  return slowedUntil <= now || coveredUntil.getTime() < slowedUntil.getTime() - waitAfterEmpty(frequency, emptyRuns);
}

/** Whether any search of these workspaces wants the query run now, rather than wait longer as it found nothing. The free sources never wait. */
export async function isWanted(tx: Queryable, { id, provider, coveredUntil }: typeof queries.$inferSelect, workspaceIds: readonly string[], now: Date): Promise<boolean> {
  if ((FREE_SOURCES as readonly string[]).includes(provider)) return true;
  const running = await tx.select({ frequency: searches.frequency, emptyRuns: searches.emptyRuns, slowedUntil: searches.slowedUntil }).from(searches).where(runningOn(tx, id, workspaceIds));
  return running.some(search => wants(search, coveredUntil, now));
}

/** A new find given to a workspace, by the search that brought it and the others of the workspace that asked the same. */
export interface Brought {
  findId: string;
  searchId: string;
  alongside: readonly string[];
}

/** Has the searches these new finds are news for run at their chosen frequency: those that brought one that scores and pays enough to be shown. */
export async function noteFound(tx: Queryable, logger: Logger, brought: readonly Brought[], now: Date): Promise<void> {
  if (brought.length === 0) return;
  const shown = await tx
    .selectDistinct({ searchId: workspaceFinds.searchId })
    .from(workspaceFinds)
    .innerJoin(findScores, ofScore)
    .innerJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .where(and(goodEnough, or(...brought.map(({ searchId, findId }) => and(eq(workspaceFinds.searchId, searchId), eq(workspaceFinds.findId, findId))))));
  const telling = new Set(shown.map(({ searchId }) => searchId));
  const news = brought.filter(({ searchId }) => telling.has(searchId));
  const found = await lockSearches(tx, news.flatMap(({ searchId, alongside }) => [searchId, ...alongside]));
  if (found.length === 0) return;
  await tx.update(searches).set({ ...CHOSEN_PACE, notEmptyAt: now }).where(inArray(searches.id, found));
  logger.debug({ searches: found }, 'Searches run at their chosen frequency: they found something');
}

/** Locks searches in the order of their ids, so transactions that lock several wait for each other rather than deadlock, and returns the ids of those that exist. */
async function lockSearches(tx: Queryable, ids: readonly string[]): Promise<string[]> {
  const locked = await tx.select({ id: searches.id }).from(searches).where(inArray(searches.id, [...ids])).orderBy(asc(searches.id)).for('no key update');
  return locked.map(({ id }) => id);
}

/** A run of a query on a paid provider that just ended. */
interface Ended {
  queryId: string;
  startedAt: Date;
  /** The workspaces it was for, and those of them that some of what it found went unscored for. */
  workspaceIds: readonly string[];
  unscoredFor: ReadonlySet<string>;
}

/** Whether every run made for the search at this time is done, and no other of its runs is still going. */
async function allDone(tx: Queryable, searchId: string, startedAt: Date): Promise<boolean> {
  const unfinished = or(eq(queryRuns.status, 'started'), and(eq(queryRuns.startedAt, startedAt), ne(queryRuns.status, 'done')));
  const left = and(eq(searchQueries.searchId, searchId), isNull(queryRuns.searchId), unfinished, notInArray(queries.provider, [...FREE_SOURCES]));
  return (await tx.select({ id: queryRuns.id }).from(queryRuns).innerJoin(queries, eq(queries.id, queryRuns.queryId)).innerJoin(searchQueries, eq(searchQueries.queryId, queries.id)).where(left).limit(1)).length === 0;
}

/**
 * Doubles the wait of each search on the query that was due, when the runs made for it at this time are all done and
 * found nothing for it. A search whose finds went unscored may have found something, so it does not slow down.
 */
export async function slowDown(tx: Queryable, logger: Logger, { queryId, startedAt, workspaceIds, unscoredFor }: Ended, now: Date): Promise<void> {
  // Locked, so of two runs that end at once the later one sees that the other is done.
  const running = await tx.select().from(searches).where(runningOn(tx, queryId, workspaceIds)).orderBy(asc(searches.id)).for('no key update');
  const unsure = running.filter(({ workspaceId }) => unscoredFor.has(workspaceId)).map(({ id }) => id);
  if (unsure.length > 0) {
    await tx.update(searches).set({ notEmptyAt: now }).where(inArray(searches.id, unsure));
    logger.debug({ queryId, searches: unsure }, 'Searches not slowed down: some of what they found went unscored');
  }
  for (const { id, frequency, emptyRuns, slowedUntil, notEmptyAt } of running) {
    const empty = !unsure.includes(id) && (notEmptyAt === null || notEmptyAt < startedAt);
    const due = slowedUntil === null || slowedUntil <= startedAt;
    if (!empty || !due || !(await allDone(tx, id, startedAt))) continue;
    const inARow = (emptyRuns ?? 0) + 1;
    const until = slotAfterEmpty(startedAt, frequency, inARow);
    await tx.update(searches).set({ emptyRuns: inARow, slowedUntil: until }).where(eq(searches.id, id));
    logger.debug({ searchId: id, frequency, emptyRuns: inARow, until }, 'Search slowed down: it found nothing');
  }
}
