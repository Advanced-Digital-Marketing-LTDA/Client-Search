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

/** The search that brought a workspace a find, or null once it is deleted, and the others of the workspace that asked the same. */
export interface Bringer {
  searchId: string | null;
  alongside: readonly string[];
}

/** A new find given to a workspace. */
export interface Brought extends Bringer {
  findId: string;
}

/** Has the searches these new finds are news for run at their chosen frequency: those that brought one that scores and pays enough to be shown. */
export async function noteFound(tx: Queryable, logger: Logger, brought: readonly Brought[], now: Date): Promise<void> {
  const bySearch = brought.flatMap(({ searchId, findId }) => (searchId === null ? [] : [and(eq(workspaceFinds.searchId, searchId), eq(workspaceFinds.findId, findId))]));
  if (bySearch.length === 0) return;
  const shown = await tx
    .selectDistinct({ searchId: workspaceFinds.searchId })
    .from(workspaceFinds)
    .innerJoin(findScores, ofScore)
    .innerJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .where(and(goodEnough, or(...bySearch)));
  const news = new Set(shown.map(({ searchId }) => searchId));
  const found = await lockSearches(tx, brought.flatMap(({ searchId, alongside }) => (searchId !== null && news.has(searchId) ? [searchId, ...alongside] : [])));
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

/** Notes the searches some of whose finds went unscored: they may have found something. */
async function noteUnscored(tx: Queryable, logger: Logger, unsure: readonly string[], now: Date): Promise<void> {
  if (unsure.length === 0) return;
  await tx.update(searches).set({ notEmptyAt: now }).where(inArray(searches.id, [...unsure]));
  logger.debug({ searches: unsure }, 'Searches not slowed down: some of what they found went unscored');
}

/** Whether a search was due when the runs of this time were made, and nothing was found for it since. */
function cameBackEmpty({ slowedUntil, notEmptyAt }: Pick<Search, 'slowedUntil' | 'notEmptyAt'>, startedAt: Date): boolean {
  if (slowedUntil !== null && slowedUntil > startedAt) return false;
  return notEmptyAt === null || notEmptyAt < startedAt;
}

/**
 * Doubles the wait of each search on the query that was due, when the runs made for it at this time are all done and
 * found nothing for it. A search whose finds went unscored may have found something, so it does not slow down.
 */
export async function slowDown(tx: Queryable, logger: Logger, { queryId, startedAt, workspaceIds, unscoredFor }: Ended, now: Date): Promise<void> {
  // Locked, so of two runs that end at once the later one sees that the other is done.
  const running = await tx.select().from(searches).where(runningOn(tx, queryId, workspaceIds)).orderBy(asc(searches.id)).for('no key update');
  await noteUnscored(tx, logger, running.filter(({ workspaceId }) => unscoredFor.has(workspaceId)).map(({ id }) => id), now);
  for (const search of running.filter(({ workspaceId }) => !unscoredFor.has(workspaceId))) {
    if (!cameBackEmpty(search, startedAt)) continue;
    if (!(await allDone(tx, search.id, startedAt))) continue;
    const emptyRuns = (search.emptyRuns ?? 0) + 1;
    const slowedUntil = slotAfterEmpty(startedAt, search.frequency, emptyRuns);
    await tx.update(searches).set({ emptyRuns, slowedUntil }).where(eq(searches.id, search.id));
    logger.debug({ searchId: search.id, frequency: search.frequency, emptyRuns, slowedUntil }, 'Search slowed down: it found nothing');
  }
}
