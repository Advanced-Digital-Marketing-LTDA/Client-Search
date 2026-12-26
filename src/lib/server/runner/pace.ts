import { and, asc, desc, eq, inArray, isNull, max, ne, notInArray, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { findScores, queries, queryRuns, searches, searchQueries, workspaceFinds } from '../db/schema.js';
import { goodEnough, ofScore } from '../finds.js';
import { FREE_SOURCES, phraseOfTurn, runsARound, slotAfterEmpty, waitAfterEmpty } from './plan.js';
import { normalPhrase } from '../../search/phrases.js';

/** Has a search count no run made before now as an empty one. A job that began before the last such time keeps that time. */
const notEmptyBefore = (now: Date) => ({ notEmptyAt: sql`greatest(${searches.notEmptyAt}, ${now})` });

/** What a search holds once it runs at the frequency its user chose again. A run made before then no longer slows it down. */
export const chosenPace = (now: Date) => ({ emptyRuns: null, slowedUntil: null, ...notEmptyBefore(now) });

type Search = typeof searches.$inferSelect;
type Query = typeof queries.$inferSelect;

/** The searches of these workspaces on the query that are not paused. */
const runningOn = (tx: Queryable, queryId: string, workspaceIds: readonly string[]) =>
  and(inArray(searches.workspaceId, [...workspaceIds]), isNull(searches.pausedAt), inArray(searches.id, tx.select({ id: searchQueries.searchId }).from(searchQueries).where(eq(searchQueries.queryId, queryId))));

/** Whether a search that asks for all its phrases at once wants a query run now: its wait is over, or the query missed the run the wait began with, as one that failed or had no key then did. */
function wants({ frequency, emptyRuns, slowedUntil }: Pick<Search, 'frequency' | 'emptyRuns' | 'slowedUntil'>, coveredUntil: Date, now: Date): boolean {
  if (emptyRuns === null || slowedUntil === null) return true;
  return slowedUntil <= now || coveredUntil.getTime() < slowedUntil.getTime() - waitAfterEmpty(frequency, emptyRuns, 1);
}

/**
 * When a phrase had its last turn, given when its last two runs that searched began, the latest first, how many runs in a
 * row failed up to now, and where the query this one replaced left off. A turn takes two runs when the first fails, so
 * after an odd number of failures the phrase is still to be tried once more before the next has its turn.
 */
function lastTurn([last, before]: readonly Date[], failures: number, leftOffAt: Date | null): Date | null {
  return (failures % 2 === 1 ? before : last) ?? leftOffAt;
}

/** Whether a query's phrase has the turn on its engine in a search whose phrases rotate. A run left with no workspace to make it for searched nothing, so its phrase keeps the turn. */
async function hasTurn(tx: Queryable, { id, phrases, frequency }: Pick<Search, 'id' | 'phrases' | 'frequency'>, { provider, text }: Pick<Query, 'provider' | 'text'>, now: Date): Promise<boolean> {
  const lastAnswered = tx.select({ at: max(queryRuns.startedAt) }).from(queryRuns).where(and(eq(queryRuns.queryId, queries.id), notInArray(queryRuns.status, ['failed', 'skipped'])));
  const failures = tx.$count(queryRuns, and(eq(queryRuns.queryId, queries.id), eq(queryRuns.status, 'failed'), sql`${queryRuns.startedAt} > coalesce(${lastAnswered}, '-infinity')`));
  const latest = tx.select({ startedAt: queryRuns.startedAt }).from(queryRuns).where(and(eq(queryRuns.queryId, queries.id), ne(queryRuns.status, 'skipped'))).orderBy(desc(queryRuns.startedAt)).limit(2).as('latest');
  const rows = await tx
    .select({ text: queries.text, leftOffAt: searchQueries.leftOffAt, startedAt: latest.startedAt, failures })
    .from(searchQueries)
    .innerJoin(queries, eq(queries.id, searchQueries.queryId))
    .leftJoinLateral(latest, sql`true`)
    .where(and(eq(searchQueries.searchId, id), eq(queries.provider, provider)))
    .orderBy(desc(latest.startedAt));
  const searchedAt = new Map<string, Date>();
  for (const [phrase, runs] of Map.groupBy(rows, row => row.text)) {
    const at = lastTurn(runs.flatMap(({ startedAt }) => (startedAt === null ? [] : [startedAt])), runs[0]!.failures, runs[0]!.leftOffAt);
    if (at !== null) searchedAt.set(phrase, at);
  }
  return phraseOfTurn(phrases.map(normalPhrase), searchedAt, frequency, now) === text;
}

/** Whether a query is of a search whose phrases rotate and was never run, so its first turn comes as soon as the search can take it. */
export async function awaitsFirstTurn(tx: Queryable, queryId: string): Promise<boolean> {
  const rotating = await tx.select({ id: searches.id }).from(searchQueries).innerJoin(searches, eq(searches.id, searchQueries.searchId)).innerJoin(queries, eq(queries.id, searchQueries.queryId)).where(and(eq(queries.id, queryId), eq(searches.rotates, true), notInArray(queries.provider, [...FREE_SOURCES])));
  return rotating.length > 0 && (await tx.$count(queryRuns, eq(queryRuns.queryId, queryId))) === 0;
}

/** Whether any search of these workspaces wants the query run now, rather than wait longer as it found nothing or ask for another phrase this time. The free sources never wait. */
export async function isWanted(tx: Queryable, query: Query, workspaceIds: readonly string[], now: Date): Promise<boolean> {
  const { id, provider, coveredUntil } = query;
  if ((FREE_SOURCES as readonly string[]).includes(provider)) return true;
  const running = await tx.select({ id: searches.id, rotates: searches.rotates, phrases: searches.phrases, frequency: searches.frequency, emptyRuns: searches.emptyRuns, slowedUntil: searches.slowedUntil }).from(searches).where(runningOn(tx, id, workspaceIds));
  const [first] = running;
  // A query of a search whose phrases rotate is that search's alone.
  if (first?.rotates) return (first.slowedUntil === null || first.slowedUntil <= now) && (await hasTurn(tx, first, query, now));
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

/** Has the searches these new finds are news for run at their chosen frequency: those a find scores and pays enough for to be shown. */
export async function noteFound(tx: Queryable, logger: Logger, brought: readonly Brought[], now: Date): Promise<void> {
  if (brought.length === 0) return;
  const asked = brought.map(({ findId, searchId, alongside }) => and(eq(workspaceFinds.findId, findId), inArray(searches.id, [...alongside, ...(searchId === null ? [] : [searchId])])));
  const news = await tx
    .selectDistinct({ id: searches.id })
    .from(workspaceFinds)
    .innerJoin(findScores, ofScore)
    .innerJoin(searches, eq(searches.workspaceId, workspaceFinds.workspaceId))
    .where(and(goodEnough, or(...asked)));
  const found = await lockSearches(tx, news.map(({ id }) => id));
  if (found.length === 0) return;
  await tx.update(searches).set(chosenPace(now)).where(inArray(searches.id, found));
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
  await tx.update(searches).set(notEmptyBefore(now)).where(inArray(searches.id, [...unsure]));
  logger.debug({ searches: unsure }, 'Searches not slowed down: some of what they found went unscored');
}

/** Whether a search was due when the runs of this time were made, and nothing was found for it since, nor was it saved or resumed. */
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
    const slowedUntil = slotAfterEmpty(startedAt, search.frequency, emptyRuns, runsARound(search));
    await tx.update(searches).set({ emptyRuns, slowedUntil }).where(eq(searches.id, search.id));
    logger.debug({ searchId: search.id, frequency: search.frequency, emptyRuns, slowedUntil }, 'Search slowed down: it found nothing');
  }
}
