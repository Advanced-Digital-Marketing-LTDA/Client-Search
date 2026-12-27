import { and, asc, eq, exists, inArray, isNotNull, isNull, lte, ne, notExists, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { modelsOn, type ModelChoice } from '../ai/models.js';
import type { Scoring } from '../ai/score.js';
import { z } from 'zod';
import { waitForCredits } from '../billing/accounts.js';
import { creditBalance, RUN_HOLD } from '../billing/credits.js';
import type { Database, Queryable } from '../db/client.js';
import { joinCommunities } from '../communities.js';
import { single } from '../db/rows.js';
import { creditEntries, finds, findScores, jobs, queries, queryRuns, searches, searchQueries, searchUsageDays, usageDays, workspaceFinds, workspaces } from '../db/schema.js';
import { enqueueJob } from '../jobs/queue.js';
import type { JobContext } from '../jobs/worker.js';
import { resolveProviderKey, UnreadableKey, type KeySettings, type ResolvedKey } from '../providers/keys.js';
import { keySourceFor, type ProviderId } from '../providers/registry.js';
import type { SearchEndpoints, SearchProviderId, UsedProvider } from '../search/adapter.js';
import type { Language } from '../../search/languages.js';
import { siteGroups } from '../../search/sites.js';
import { ADAPTERS, searchProvider } from '../search/run.js';
import { isoDay } from '../search/window.js';
import { searchHackerNews } from '../sources/hackernews.js';
import { searchMastodon } from '../sources/mastodon.js';
import type { SourceEndpoints } from '../sources/source.js';
import { awaitsFirstTurn, isWanted, noteFound, slowDown, type Bringer, type Brought } from './pace.js';
import { creditsFor, firstSince, FREE_SOURCES, FREQUENCY_MS, isFreeSource, leastCreditsFor, LIVE_SOURCE, LONGEST_CATCH_UP_MS, nextSlot, withLate } from './plan.js';
import { expiredAmong, languageUntried, scoreFound, type FoundPost, type Given, type Scored, type ScoredFind } from './scoring.js';

/** The job that runs one query run. */
export const RUN_JOB = 'search-run';
/** How many times a run's job is tried before the run is marked failed. */
export const RUN_ATTEMPTS = 3;
/** How long one provider call of a run may take. */
export const CALL_TIMEOUT_MS = 30_000;
/** The most of an error message kept on a failed run; the full error is in the logs. */
export const RUN_ERROR_LIMIT = 500;

/** What runs need beyond the database: whose keys to call providers with, and where those, the free sources and Claude are. */
export interface RunnerSettings {
  keys: KeySettings;
  endpoints: SearchEndpoints;
  sources: SourceEndpoints;
  /** Where Claude, which scores the finds, is called. */
  claude: string;
  /** The socket the browser's container takes photos of homepages at. */
  camera: string;
}

const runJobKey = (runId: string) => `${RUN_JOB}:${runId}`;

/**
 * Gives back the credits a run set aside: only the holds `ids` names, which one attempt set aside, or every hold of the
 * run when there are none. Returns how many were given back.
 */
async function releaseHolds(tx: Queryable, runId: string, ids?: readonly string[]): Promise<number> {
  if (ids?.length === 0) return 0;
  const own = ids === undefined ? undefined : inArray(creditEntries.id, [...ids]);
  return (await tx.delete(creditEntries).where(and(eq(creditEntries.runId, runId), eq(creditEntries.reason, RUN_HOLD), own)).returning({ id: creditEntries.id })).length;
}

/**
 * Gives back the credits set aside for runs deleted since with their query or search. An attempt that still calls for
 * such a run stores and charges nothing, so its credits are free at once.
 */
async function releaseLostHolds(db: Queryable, logger: Logger): Promise<void> {
  const lost = await db.delete(creditEntries).where(and(isNull(creditEntries.runId), eq(creditEntries.reason, RUN_HOLD))).returning({ workspaceId: creditEntries.workspaceId });
  if (lost.length > 0) logger.info({ holds: lost.length, workspaces: [...new Set(lost.map(hold => hold.workspaceId))] }, 'Credits given back: their runs were deleted with their query or search');
}

/** Deletes the queries no search runs any more, and returns how many. */
function deleteUnused(db: Database): Promise<number> {
  const unused = sql`not exists (select 1 from ${searchQueries} where ${searchQueries.queryId} = ${queries.id})`;
  return db.transaction(async tx => {
    // One that a save is linking right now is locked, and left alone.
    const locked = await tx.select({ id: queries.id }).from(queries).where(unused).for('update', { skipLocked: true });
    // Asked again now that no link can be added, since a save may have added one just before the lock.
    const deleted = await tx.delete(queries).where(and(inArray(queries.id, locked.map(query => query.id)), unused)).returning({ id: queries.id });
    return deleted.length;
  });
}

/** Lets a search link's first run be queued again by a later dispatch. */
async function reopenFirstRun(tx: Queryable, searchId: string, queryId: string): Promise<void> {
  await tx.update(searchQueries).set({ backfilledAt: null }).where(and(eq(searchQueries.searchId, searchId), eq(searchQueries.queryId, queryId)));
}

/** A search and the workspace it belongs to. */
type Owned = Pick<Recipient, 'workspaceId' | 'searchId'>;

/**
 * Locks these searches and their workspaces, so none can be deleted before the transaction ends, and returns the ids of
 * those that still exist. A deletion locks a workspace, then its searches, then their runs and credits, so a transaction
 * calls this before it locks any of the latter: the two then wait for each other rather than deadlock.
 */
async function keep(tx: Queryable, owned: readonly Owned[]): Promise<{ workspaces: Set<string>; searches: Set<string> }> {
  const idsOf = (rows: { id: string }[]) => new Set(rows.map(row => row.id));
  const kept = await tx.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.id, owned.map(each => each.workspaceId))).orderBy(asc(workspaces.id)).for('key share');
  const running = await tx.select({ id: searches.id }).from(searches).where(inArray(searches.id, owned.map(each => each.searchId))).orderBy(asc(searches.id)).for('key share');
  return { workspaces: idsOf(kept), searches: idsOf(running) };
}

type Query = typeof queries.$inferSelect;

/** The site filters of each call a run of the query makes. */
const callsOf = (provider: SearchProviderId, { sites, subreddits }: Pick<Query, 'sites' | 'subreddits'>) => siteGroups(ADAPTERS[provider], sites, subreddits ?? []);

/** A workspace a run is made for: the first of its searches on the query, and whether the run takes its credits. */
export interface Recipient {
  workspaceId: string;
  searchId: string;
  /** Its other searches on the query, which the finds are news for too. */
  alongside: string[];
  /** What the search is for, its phrases and the finds marked in its previews as the run started, since its user may delete it before its finds are scored. */
  asks: Pick<typeof searches.$inferSelect, 'language' | 'sells' | 'offer' | 'audience' | 'painPoints' | 'charges' | 'minBudgets' | 'phrases' | 'examples'>;
  charged: boolean;
  /** The key its finds are scored on, which is never logged, and whether it is the workspace's own. */
  claudeKey: string;
  ownClaudeKey: boolean;
  /** The model that scores its finds. */
  scoredBy: ModelChoice;
}

/** The key a workspace's run uses for a provider, or null, after logging, when it has none that can be read. */
async function keyFor(db: Queryable, logger: Logger, keys: KeySettings, queryId: string, workspaceId: string, provider: ProviderId): Promise<ResolvedKey | null> {
  try {
    const key = await resolveProviderKey(db, logger, keys, workspaceId, provider);
    if (key === null) logger.warn({ queryId, workspaceId, provider }, 'Run left out a workspace: it has no key for a provider the run needs');
    return key;
  } catch (err) {
    if (!(err instanceof UnreadableKey)) throw err;
    logger.error({ queryId, workspaceId, provider, err }, 'Run left out a workspace: its key for a provider the run needs cannot be read');
    return null;
  }
}

/** A run whose fewest credits are set aside before it calls its provider, adding each hold's id to `ids`. */
interface Hold {
  runId: string;
  now: Date;
  ids: string[];
}

/** Whether the workspace holds the run's fewest credits, which are then set aside when there is a run to hold for. */
async function setAside(db: Queryable, logger: Logger, queryId: string, workspaceId: string, least: number, hold: Hold | null): Promise<boolean> {
  const balance = await creditBalance(db, workspaceId);
  if (balance < least) {
    logger.info({ queryId, workspaceId, balance, least }, 'Run left out a workspace: not enough credits');
    return false;
  }
  if (hold !== null) {
    const [held] = await db.insert(creditEntries).values({ workspaceId, amount: -least, reason: RUN_HOLD, runId: hold.runId, createdAt: hold.now }).returning({ id: creditEntries.id });
    if (!held) throw new Error('insert returned no hold');
    hold.ids.push(held.id);
  }
  return true;
}

/** What a run of a query is made with: the keys its workspaces run on, and the run to set credits aside for, if any. */
interface Taking {
  db: Queryable;
  logger: Logger;
  keys: KeySettings;
  query: Query;
  hold: Hold | null;
}

/** The searches on the query that are not paused, or only `searchId`, oldest first, with whose they are. */
const linkedTo = (db: Queryable, query: Query, searchId: string | null) =>
  db
    .select({ searchId: searches.id, workspaceId: searches.workspaceId, lifetimeAt: workspaces.lifetimeAt, claudeModels: workspaces.claudeModels, asks: { language: searches.language, sells: searches.sells, offer: searches.offer, audience: searches.audience, painPoints: searches.painPoints, charges: searches.charges, minBudgets: searches.minBudgets, phrases: searches.phrases, examples: searches.examples } })
    .from(searchQueries)
    .innerJoin(searches, eq(searches.id, searchQueries.searchId))
    .innerJoin(workspaces, eq(workspaces.id, searches.workspaceId))
    .where(and(eq(searchQueries.queryId, query.id), isNull(searches.pausedAt), searchId === null ? undefined : eq(searches.id, searchId)))
    .orderBy(asc(searches.createdAt), asc(searches.id));

/** The workspace of a search on the query as one its run is for, or null, after logging why, when it cannot take the run. */
async function recipientOf({ db, logger, keys, query, hold }: Taking, link: Awaited<ReturnType<typeof linkedTo>>[number]): Promise<Recipient | null> {
  const { provider } = query;
  const { workspaceId, searchId, asks } = link;
  // Free sources cost nothing and need no key, so every workspace on one takes its runs.
  const source = isFreeSource(provider) ? null : keySourceFor(keys.mode, link.lifetimeAt !== null, provider);
  if (query.workspaceId === null && source === 'workspace') {
    logger.warn({ queryId: query.id, workspaceId, searchId }, 'Run left out a workspace: its plan uses its own key, so its search must be saved again to run on it');
    return null;
  }
  if (source === null && keys.mode === 'hosted' && link.lifetimeAt === null && (await waitForCredits(db, workspaceId)) === 'every') {
    logger.info({ queryId: query.id, workspaceId }, 'Run left out a workspace: it has no paid plan and no credits');
    return null;
  }
  if (source === 'workspace' && (await keyFor(db, logger, keys, query.id, workspaceId, provider as ProviderId)) === null) return null;
  const claude = await keyFor(db, logger, keys, query.id, workspaceId, 'anthropic');
  if (claude === null) return null;
  const charged = keys.mode === 'hosted' && source === 'app';
  const least = isFreeSource(provider) ? 0 : leastCreditsFor(provider, callsOf(provider, query));
  if (charged && !(await setAside(db, logger, query.id, workspaceId, least, hold))) return null;
  return { workspaceId, searchId, alongside: [], asks, charged, claudeKey: claude.credentials.apiKey!, ownClaudeKey: claude.source === 'workspace', scoredBy: modelsOn(claude.source, link.claudeModels).reading };
}

/**
 * The workspaces a run of the query is for: each with a search on it that is not paused, or only `searchId`'s for a
 * first run. A workspace with no key of its own for the provider, or no Claude key to score finds with, is left out. So is one of the hosted service with no paid
 * plan and no credits, on a free source too, one whose run takes credits and that holds fewer than the run's fewest,
 * and one on a query of the app's keys whose plan now uses its own key; each is logged. Given a run to hold for, it
 * locks the workspaces and sets each charged one's fewest credits aside for that run, so runs made at the same time
 * cannot spend the same credits, adding each hold's id to `ids`; call it in a transaction then.
 */
export async function recipientsOf(db: Queryable, logger: Logger, keys: KeySettings, query: Query, searchId: string | null, hold: Hold | null = null): Promise<Recipient[]> {
  // Locked before their plans are read, which cannot change then, and in one order, so two runs for the same workspaces
  // wait for each other rather than deadlock.
  if (hold !== null)
    await db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(inArray(workspaces.id, db.select({ id: searches.workspaceId }).from(searchQueries).innerJoin(searches, eq(searches.id, searchQueries.searchId)).where(eq(searchQueries.queryId, query.id))))
      .orderBy(asc(workspaces.id))
      .for('no key update');
  const linked = await linkedTo(db, query, searchId);
  const recipients = new Map<string, Recipient>();
  for (const link of linked) {
    const taking = recipients.get(link.workspaceId);
    if (taking) {
      taking.alongside.push(link.searchId);
      continue;
    }
    const recipient = await recipientOf({ db, logger, keys, query, hold }, link);
    if (recipient !== null) recipients.set(link.workspaceId, recipient);
  }
  return [...recipients.values()];
}

/** Queues a run's job in the same transaction that records the run, so neither is kept without the other. */
async function recordRun(tx: Queryable, logger: Logger, run: { queryId: string; searchId: string | null; since: Date; until: Date }, now: Date): Promise<string> {
  const [row] = await tx
    .insert(queryRuns)
    .values({ ...run, startedAt: now })
    .returning({ id: queryRuns.id });
  if (!row) throw new Error('insert returned no run');
  await enqueueJob(tx, logger, { kind: RUN_JOB, payload: { runId: row.id }, runAt: now, dedupeKey: runJobKey(row.id), maxAttempts: RUN_ATTEMPTS });
  return row.id;
}

export interface DispatchCounts {
  runs: number;
  backfills: number;
  skipped: number;
  lost: number;
  /** Queries deleted because no search runs them any more. */
  unused: number;
}

/** Marks failed the runs whose job ended without finishing them, gives back the credits they set aside, and returns how many there were. */
function failLostRuns(db: Database, logger: Logger, now: Date): Promise<number> {
  const jobOfRun = sql`${jobs.dedupeKey} = ${RUN_JOB} || ':' || ${queryRuns.id}`;
  return db.transaction(async tx => {
    const ended = await tx
      .update(queryRuns)
      .set({
        status: 'failed',
        error: sql`left(coalesce((select ${jobs.lastError} from ${jobs} where ${jobOfRun}), 'its job ended without finishing it'), ${RUN_ERROR_LIMIT})`,
        finishedAt: now
      })
      .where(and(eq(queryRuns.status, 'started'), sql`not exists (select 1 from ${jobs} where ${jobOfRun} and ${jobs.status} in ('queued', 'running'))`))
      .returning({ id: queryRuns.id, queryId: queryRuns.queryId, searchId: queryRuns.searchId, error: queryRuns.error });
    for (const run of ended) {
      const released = await releaseHolds(tx, run.id);
      if (run.searchId !== null) await reopenFirstRun(tx, run.searchId, run.queryId);
      logger.error({ runId: run.id, queryId: run.queryId, searchId: run.searchId, error: run.error, released }, 'Run failed: its job ended without finishing it');
    }
    return ended.length;
  });
}

/** Whether a query is of no paused search whose phrases rotate, or was run already. */
const notPausedBeforeFirstTurn = (db: Database) =>
  or(
    inArray(queries.provider, [...FREE_SOURCES]),
    notExists(db.select({ id: searches.id }).from(searchQueries).innerJoin(searches, eq(searches.id, searchQueries.searchId)).where(and(eq(searchQueries.queryId, queries.id), eq(searches.rotates, true), isNotNull(searches.pausedAt)))),
    exists(db.select({ id: queryRuns.id }).from(queryRuns).where(eq(queryRuns.queryId, queries.id)))
  );

/** The queries whose next run is due and that have no run going. A first turn of a paused search stays due, to be made once the search is resumed. */
const dueQueries = (db: Database, now: Date) =>
  db
    .select()
    .from(queries)
    .where(and(lte(queries.nextRunAt, now), ne(queries.provider, LIVE_SOURCE), sql`not exists (select 1 from ${queryRuns} where ${queryRuns.queryId} = ${queries.id} and ${queryRuns.searchId} is null and ${queryRuns.status} = 'started')`, notPausedBeforeFirstTurn(db)))
    .orderBy(asc(queries.nextRunAt));

/** The search links whose first run was not queued yet, and when it last failed. */
const waitingFirstRuns = (db: Database, now: Date) =>
  db
    .select({
      searchId: searchQueries.searchId,
      workspaceId: searches.workspaceId,
      joinedAt: searchQueries.joinedAt,
      leftOffAt: searchQueries.leftOffAt,
      resumes: searchQueries.resumes,
      lookBack: searches.lookBack,
      query: queries,
      lastFailedAt: sql`(select max(${queryRuns.finishedAt}) from ${queryRuns} where ${queryRuns.searchId} = ${searchQueries.searchId} and ${queryRuns.queryId} = ${searchQueries.queryId} and ${queryRuns.status} = 'failed')`.mapWith(queryRuns.finishedAt)
    })
    .from(searchQueries)
    .innerJoin(searches, eq(searches.id, searchQueries.searchId))
    .innerJoin(queries, eq(queries.id, searchQueries.queryId))
    .where(and(isNull(searchQueries.backfilledAt), isNull(searches.pausedAt), lte(searchQueries.joinedAt, now), ne(queries.provider, LIVE_SOURCE)));

/** What a dispatch goes by. */
interface Dispatch {
  logger: Logger;
  keys: KeySettings;
  now: Date;
}
/** What came of a run that was due: which count it adds to, or null when another dispatch took it. */
type Dispatched = 'runs' | 'backfills' | 'skipped' | null;

/** Where a query's next run starts: where its last one left off, or before that for what its engine lists late, at most 30 days back. */
function nextSince(logger: Logger, { id, provider, coveredUntil }: Query, now: Date): Date {
  const earliest = new Date(now.getTime() - LONGEST_CATCH_UP_MS);
  if (coveredUntil >= earliest) return new Date(Math.max(withLate(provider, coveredUntil).getTime(), earliest.getTime()));
  logger.warn({ queryId: id, coveredUntil, since: earliest }, 'Run picks up only 30 days back: the span before was never searched');
  return earliest;
}

/** Queues a due query's run, from where its last one left off, and moves the query to its next time. */
async function queueRun(tx: Queryable, { logger, keys, now }: Dispatch, query: Query): Promise<Dispatched> {
  const [locked] = await tx.select({ nextRunAt: queries.nextRunAt }).from(queries).where(eq(queries.id, query.id)).for('update');
  if (!locked || locked.nextRunAt > now) {
    logger.debug({ queryId: query.id }, 'Run not queued: the query was deleted or moved on meanwhile');
    return null;
  }
  const recipients = await recipientsOf(tx, logger, keys, query, null);
  if (recipients.length === 0 && (await awaitsFirstTurn(tx, query.id))) {
    logger.debug({ queryId: query.id }, 'First turn waits: the search cannot take it yet');
    return 'skipped';
  }
  await tx.update(queries).set({ nextRunAt: nextSlot(now, query.frequency) }).where(eq(queries.id, query.id));
  if (recipients.length === 0) {
    logger.debug({ queryId: query.id }, 'Run skipped: no search on the query can take it');
    return 'skipped';
  }
  if (!(await isWanted(tx, query, recipients.map(each => each.workspaceId), now))) {
    logger.debug({ queryId: query.id }, 'Run skipped: every search on the query waits longer, as it found nothing, or asks for another phrase this time');
    return 'skipped';
  }
  if (query.coveredUntil >= now) {
    logger.debug({ queryId: query.id, coveredUntil: query.coveredUntil }, 'Run skipped: the query has covered up to now');
    return 'skipped';
  }
  const since = nextSince(logger, query, now);
  const runId = await recordRun(tx, logger, { queryId: query.id, searchId: null, since, until: now }, now);
  logger.debug({ queryId: query.id, runId, since, until: now }, 'Run queued');
  return 'runs';
}

/** Queues the first run of a search link, unless it has to wait. */
async function queueFirstRun(tx: Queryable, { logger, keys, now }: Dispatch, link: Awaited<ReturnType<typeof waitingFirstRuns>>[number]): Promise<Dispatched> {
  // A first run that failed for good is tried again as often as its query runs, not at every dispatch.
  if (link.lastFailedAt !== null && now.getTime() - link.lastFailedAt.getTime() < FREQUENCY_MS[link.query.frequency]) {
    logger.debug({ queryId: link.query.id, searchId: link.searchId, lastFailedAt: link.lastFailedAt }, 'First run waits: it failed less than a run apart ago');
    return 'skipped';
  }
  await keep(tx, [link]);
  // Left for a later dispatch until the search can take it, such as once its workspace has credits.
  if ((await recipientsOf(tx, logger, keys, link.query, link.searchId)).length === 0) {
    logger.debug({ queryId: link.query.id, searchId: link.searchId }, 'First run waits: the search cannot take it yet');
    return 'skipped';
  }
  const marked = await tx
    .update(searchQueries)
    .set({ backfilledAt: now })
    .where(and(eq(searchQueries.searchId, link.searchId), eq(searchQueries.queryId, link.query.id), isNull(searchQueries.backfilledAt)))
    .returning({ searchId: searchQueries.searchId });
  if (marked.length === 0) {
    logger.debug({ queryId: link.query.id, searchId: link.searchId }, 'First run not queued: another dispatch queued it');
    return null;
  }
  const since = firstSince({ ...link, leftOffAt: link.leftOffAt && withLate(link.query.provider, link.leftOffAt) });
  const runId = await recordRun(tx, logger, { queryId: link.query.id, searchId: link.searchId, since, until: now }, now);
  logger.debug({ queryId: link.query.id, searchId: link.searchId, runId, since, until: now }, 'First run queued');
  return 'backfills';
}

/**
 * Records and queues the runs that are due: each query whose time has come and that has no run going, from where its
 * last run left off, and the first run of each new search link over the search's look-back. A query no workspace can
 * take a run of, or whose searches all wait longer as they found nothing or ask for another phrase this time, is moved to its next time without one. A run whose job failed for good is marked failed and gives back
 * the credits it set aside, so its query runs again and covers the span. A first run that failed is queued again once a
 * run of its query's frequency has passed. A query no search runs any more is deleted, and credits set aside for a run deleted
 * with its query or search are given back. Each query is dispatched on its own:
 * one that fails is logged and the rest go on, and the call then throws.
 */
export async function dispatchRuns(db: Database, logger: Logger, keys: KeySettings, now: Date): Promise<DispatchCounts> {
  const lost = await failLostRuns(db, logger, now);
  const unused = await deleteUnused(db);
  await releaseLostHolds(db, logger);
  const counts: DispatchCounts = { runs: 0, backfills: 0, skipped: 0, lost, unused };
  const failures: unknown[] = [];
  const queue = async (ids: { queryId: string; searchId?: string }, failure: string, make: (tx: Queryable) => Promise<Dispatched>) => {
    try {
      const dispatched = await db.transaction(make);
      if (dispatched !== null) counts[dispatched] += 1;
    } catch (err) {
      logger.error({ ...ids, err }, failure);
      failures.push(err);
    }
  };
  const due = await dueQueries(db, now);
  for (const query of due) await queue({ queryId: query.id }, 'Run could not be queued', tx => queueRun(tx, { logger, keys, now }, query));
  const firstRuns = await waitingFirstRuns(db, now);
  for (const link of firstRuns) await queue({ queryId: link.query.id, searchId: link.searchId }, 'First run could not be queued', tx => queueFirstRun(tx, { logger, keys, now }, link));
  logger.debug({ ...counts, failed: failures.length }, 'Runs dispatched');
  if (failures.length > 0) throw new AggregateError(failures, `${failures.length} of ${due.length + firstRuns.length} runs could not be queued`);
  return counts;
}

/**
 * Keeps the later score of a find its workspace has only as one in another language: a search that is in the post's
 * language gets it as its own new find, and otherwise that language is kept as one the post is not in. Whether the search got it.
 */
async function giveAgain(tx: Queryable, { workspaceId, findId, searchId, language }: { workspaceId: string; findId: string; searchId: string | null; language: Language }, { inLanguage, score }: Scoring, now: Date): Promise<boolean> {
  const theirs = and(eq(findScores.workspaceId, workspaceId), eq(findScores.findId, findId), languageUntried(language));
  if (!inLanguage) {
    await tx.update(findScores).set({ notIn: sql`array_append(${findScores.notIn}, ${language})` }).where(theirs);
    return false;
  }
  const scored = await tx.update(findScores).set({ ...score, notIn: null, scoredAt: now }).where(theirs).returning({ findId: findScores.findId });
  if (scored.length === 0) return false;
  await tx.update(workspaceFinds).set({ searchId, createdAt: sql`now()`, updatedAt: sql`now()` }).where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, findId)));
  return true;
}

/** Gives a stored find with its score to the workspaces it was scored for that still exist and do not have it yet, or only as one in another language, and returns the search each got it from, or null for one deleted meanwhile, with the others that asked the same. */
async function giveFind(tx: Queryable, { findId, scores, communityIn }: { findId: string; scores: ScoredFind['scores']; communityIn: (workspaceId: string) => string | null }, kept: Awaited<ReturnType<typeof keep>>, now: Date): Promise<Bringer[]> {
  const given: Bringer[] = [];
  for (const { recipient: { workspaceId, searchId, alongside, asks: { language } }, ...scoring } of scores) {
    if (!kept.workspaces.has(workspaceId)) continue;
    const theirs = { workspaceId, findId, searchId: kept.searches.has(searchId) ? searchId : null };
    const added = await tx.insert(workspaceFinds).values({ ...theirs, communityId: communityIn(workspaceId) }).onConflictDoNothing().returning({ findId: workspaceFinds.findId });
    if (added.length > 0) await tx.insert(findScores).values({ workspaceId, findId, ...scoring.score, notIn: scoring.inLanguage ? null : [language], scoredAt: now });
    else if (!(await giveAgain(tx, { ...theirs, language }, scoring, now))) continue;
    given.push({ searchId: theirs.searchId, alongside });
  }
  return given;
}

/**
 * Stores scored finds once each, leaving out any whose link a retention sweep expired meanwhile, and gives each with its
 * score and its community to the workspaces it was scored for, unless they got it meanwhile. A workspace keeps its finds when their search
 * was deleted meanwhile, as it keeps those from before; one deleted itself gets none. A search that had slowed down and
 * brought one worth showing runs at its chosen frequency again.
 */
export async function deliver(tx: Queryable, logger: Logger, scored: readonly ScoredFind[], now: Date): Promise<Given> {
  const expired = new Set(await expiredAmong(tx, scored.map(find => find.urlHash)));
  const kept = await keep(tx, scored.flatMap(find => find.scores.map(({ recipient }) => recipient)));
  const lasting = scored.filter(find => !expired.has(find.urlHash));
  const communityIn = await joinCommunities(tx, logger, lasting.map(({ url, site, scores }) => ({ url, site, workspaceIds: scores.map(({ recipient }) => recipient.workspaceId).filter(id => kept.workspaces.has(id)) })));
  const brought: Brought[] = [];
  for (const { url, urlHash, site, title, published, scores } of lasting) {
    await tx
      .insert(finds)
      .values({ url, urlHash, site, title: title?.trim() ? title : null, publishedAt: published?.at ?? null, firstSeenAt: now })
      .onConflictDoNothing({ target: finds.urlHash });
    const [stored] = await tx.select({ id: finds.id }).from(finds).where(eq(finds.urlHash, urlHash));
    if (!stored) throw new Error(`find ${urlHash} is missing after its insert`);
    const from = await giveFind(tx, { findId: stored.id, scores, communityIn: workspaceId => communityIn(workspaceId, { url, site }) }, kept, now);
    brought.push(...from.map(each => ({ ...each, findId: stored.id })));
  }
  await noteFound(tx, logger, brought, now);
  return { stored: scored.length - expired.size, given: brought.length, expired: expired.size };
}

const runPayload = z.object({ runId: z.uuid() });

/** One attempt at a recorded run. */
interface Attempt {
  logger: Logger;
  now: Date;
  run: typeof queryRuns.$inferSelect;
  query: Query;
  /** This attempt's holds: an attempt that takes over after a lost lease gives back every hold, but each attempt
   * settles or gives back only its own, so it never frees the credits another attempt still calls with. */
  holds: string[];
}

/** Takes on a run: sets aside its workspaces' credits and returns whom it is for, or null when it already ended. One that is for no one is marked skipped. */
async function takeOn(tx: Queryable, keys: KeySettings, { logger, now, run, query, holds }: Attempt): Promise<Recipient[] | null> {
  await keep(tx, await tx.select({ searchId: searches.id, workspaceId: searches.workspaceId }).from(searchQueries).innerJoin(searches, eq(searches.id, searchQueries.searchId)).where(eq(searchQueries.queryId, query.id)));
  // Another attempt, such as one whose lease ran out, may have ended the run since it was read.
  const [locked] = await tx.select({ status: queryRuns.status }).from(queryRuns).where(eq(queryRuns.id, run.id)).for('update');
  if (locked?.status !== 'started') {
    logger.debug({ runId: run.id, status: locked?.status }, 'Run not made again: it already ended');
    return null;
  }
  // Set aside by an earlier attempt of this run that never finished.
  const released = await releaseHolds(tx, run.id);
  if (released > 0) logger.info({ runId: run.id, released }, 'Run gave back the credits an earlier attempt set aside');
  const taking = await recipientsOf(tx, logger, keys, query, run.searchId, { runId: run.id, now, ids: holds });
  if (taking.length === 0) {
    await tx.update(queryRuns).set({ status: 'skipped', finishedAt: now }).where(eq(queryRuns.id, run.id));
    if (run.searchId !== null) await reopenFirstRun(tx, run.searchId, query.id);
  }
  return taking;
}

/** Gives back what a failed attempt set aside, and after the last one marks the run failed. */
async function giveBack(tx: Queryable, { now, run, query, holds }: Attempt, recipients: readonly Recipient[], failure: { err: unknown; last: boolean }): Promise<void> {
  const { err, last } = failure;
  await keep(tx, recipients);
  await releaseHolds(tx, run.id, holds);
  if (!last) return;
  const error = (err instanceof Error ? err.message : String(err)).slice(0, RUN_ERROR_LIMIT);
  const failed = await tx.update(queryRuns).set({ status: 'failed', error, finishedAt: now }).where(and(eq(queryRuns.id, run.id), eq(queryRuns.status, 'started'))).returning({ id: queryRuns.id });
  if (failed.length > 0 && run.searchId !== null) await reopenFirstRun(tx, run.searchId, query.id);
}

/**
 * Runs one recorded run: sets aside the fewest credits of each workspace it is for on the app's keys, calls the
 * provider from the run's start up to now, has Claude score what it found for each workspace, storing the finds and
 * giving them to each workspace as it goes, then in one transaction turns what it set aside into each charge, counts
 * their usage and ends the run. A run no workspace can take is marked skipped; a first run then waits for the next
 * dispatch, which queues it again once its search can take it. A failed call, scoring or store gives back what was set
 * aside, is logged and rethrown for the queue to retry, and the run is marked failed on its last attempt; no credits are
 * taken for it. Finds given before a failure stay given, so the next attempt scores only the rest. While Claude limits a
 * workspace's own key the run is tried again for it, and its last attempt leaves that workspace out. Safe to run again:
 * a run already ended is left as it is.
 */
export async function runQuery(db: Database, settings: RunnerSettings, payload: unknown, { job, logger, now, signal }: JobContext): Promise<void> {
  const parsed = runPayload.safeParse(payload);
  if (!parsed.success) throw new Error(`${RUN_JOB} payload is invalid: ${z.prettifyError(parsed.error)}`);
  const { runId } = parsed.data;
  const [row] = await db.select({ run: queryRuns, query: queries }).from(queryRuns).innerJoin(queries, eq(queries.id, queryRuns.queryId)).where(eq(queryRuns.id, runId));
  if (!row) {
    // Runs are deleted only with their query or their search.
    logger.info({ runId }, 'Run not made: it was deleted with its query or search');
    return;
  }
  const { run, query } = row;
  const attempt: Attempt = { logger, now, run, query, holds: [] };
  const last = job.attempt >= job.maxAttempts;
  const recipients = await db.transaction(tx => takeOn(tx, settings.keys, attempt));
  if (recipients === null) return;
  const [first] = recipients;
  if (!first) {
    logger.info({ runId, queryId: query.id, searchId: run.searchId }, 'Run skipped: no search on the query can take it');
    return;
  }
  try {
    const { found, ...called } = await callQuery(db, settings, { logger, signal, now }, query, run, first.workspaceId);
    const scored = await scoreFound(db, { logger, signal, claude: settings.claude, now, startedAt: run.startedAt, store: finds => db.transaction(tx => giveGroup(tx, attempt, recipients, finds)) }, found, recipients);
    checkLeftOut(scored, recipients.length, last);
    await db.transaction(tx => endRun(tx, { ...attempt, recipients, scored, ...called }));
  } catch (err) {
    if (err instanceof RunLost) {
      await db.transaction(tx => giveBack(tx, attempt, recipients, { err, last: false }));
      return;
    }
    logger.warn({ runId, queryId: query.id, attempt: job.attempt, last, err }, 'Run failed');
    await db.transaction(tx => giveBack(tx, attempt, recipients, { err, last }));
    throw err;
  }
}

interface Called {
  found: readonly FoundPost[];
  calls: number;
  postsFetched: number;
  /** What a free source left unread while the rest went on, each already logged. */
  unread: readonly string[];
}

interface Results extends Attempt, Omit<Called, 'found'> {
  scored: Scored;
  recipients: readonly Recipient[];
}

const FREE_SEARCHES = { hackernews: searchHackerNews, mastodon: searchMastodon };

/** Calls the query's provider or free source from the run's start up to now. */
async function callQuery(db: Database, settings: RunnerSettings, { logger, signal, now }: Pick<JobContext, 'logger' | 'signal' | 'now'>, query: Query, run: typeof queryRuns.$inferSelect, firstWorkspaceId: string): Promise<Called> {
  // Up to now, which every provider's filters can reach: Google's and Parallel's take no end time.
  const span = { text: query.text, language: query.language, exclusions: query.exclusions, since: run.since, until: null };
  const { provider } = query;
  if (isFreeSource(provider)) {
    if (provider === LIVE_SOURCE) throw new Error(`Query ${query.id} is on ${provider}, which is read live, not in runs`);
    const outcome = await FREE_SEARCHES[provider]({ logger, endpoints: settings.sources, signal, timeoutMs: CALL_TIMEOUT_MS, now }, span);
    return { found: outcome.finds.map(({ source, ...find }) => ({ ...find, site: source })), calls: 0, postsFetched: 0, unread: outcome.failures.map(failure => failure.at) };
  }
  // Every recipient of a query on the app's keys was on them when the run began, and pays for it as it was then. If the one whose key is asked for has its own since, this attempt fails, so no one's own key pays for others.
  const keySource = query.workspaceId === null ? 'app' : 'workspace';
  const outcome = await searchProvider({ db, logger, keys: settings.keys, endpoints: settings.endpoints, signal, timeoutMs: CALL_TIMEOUT_MS, now, keySource }, query.workspaceId ?? firstWorkspaceId, provider, { ...span, sites: query.sites, subreddits: query.subreddits ?? [] });
  return { found: outcome.finds, calls: outcome.calls, postsFetched: outcome.postsFetched, unread: [] };
}

/** A run ended, or another attempt took it over, while this one fetched and scored its finds. It was logged. */
class RunLost extends Error {}

/**
 * Locks the run and its workspaces, checks that it is still this attempt's to store, and returns those of its workspaces
 * that were not deleted meanwhile, with the ids of the searches that still exist. Throws a RunLost, after logging it, when the run is no longer this attempt's.
 */
async function stillOurs(tx: Queryable, { logger, run, holds }: Attempt, recipients: readonly Recipient[]): Promise<{ staying: Recipient[]; searches: Set<string> }> {
  const kept = await keep(tx, recipients);
  const staying = recipients.filter(each => kept.workspaces.has(each.workspaceId));
  const [locked] = await tx.select({ status: queryRuns.status }).from(queryRuns).where(eq(queryRuns.id, run.id)).for('update');
  if (locked?.status !== 'started') {
    logger.warn({ runId: run.id, status: locked?.status }, 'Run results not stored: the run ended while its finds were fetched and scored');
    throw new RunLost(`run ${run.id} ended`);
  }
  // An attempt that took over gave back this one's holds, so these results are no longer this attempt's to store. Those
  // of a workspace deleted meanwhile went with it.
  const held = await tx.$count(creditEntries, and(eq(creditEntries.runId, run.id), inArray(creditEntries.id, holds)));
  if (held < staying.filter(each => each.charged).length) {
    logger.warn({ runId: run.id, holds: holds.length }, 'Run results not stored: another attempt took the run over');
    throw new RunLost(`run ${run.id} was taken over`);
  }
  return { staying, searches: kept.searches };
}

/** Stores and gives out some of a run's finds, and counts them on the run, so a later attempt knows of them. */
async function giveGroup(tx: Queryable, attempt: Attempt, recipients: readonly Recipient[], scored: readonly ScoredFind[]): Promise<Given> {
  await stillOurs(tx, attempt, recipients);
  const { logger, run, now } = attempt;
  const group = await deliver(tx, attempt.logger, scored, now);
  await tx.update(queryRuns).set({ finds: sql`coalesce(${queryRuns.finds}, 0) + ${group.stored}` }).where(eq(queryRuns.id, run.id));
  logger.debug({ runId: run.id, ...group }, 'Run gave out finds');
  return group;
}

/** Throws when a run has to be made again for the workspaces it left out: with nobody it could be scored for, or while there are attempts left for those Claude limits or is too slow for. */
function checkLeftOut({ turnedDown, noModel, limited, tooSlow }: Scored, recipients: number, last: boolean): void {
  const refused = turnedDown.length + noModel.length;
  if (refused === recipients) throw new Error('Claude turned down the key or the picked model of every workspace the run is for');
  const waiting = limited.length + tooSlow.length;
  if (waiting === 0) return;
  const nobody = refused + waiting === recipients;
  if (nobody || !last) throw new Error(`Of the ${recipients} workspaces the run is for, Claude limits the key of ${limited.length} and takes too long for ${tooSlow.length}`);
}

/** What a search on an engine took. */
interface Used {
  calls: number;
  postsFetched: number;
  credits: number;
}

/** What a day's row holds once this is added to it. */
const addedTo = (day: typeof usageDays | typeof searchUsageDays, { calls, postsFetched, credits }: Used) => ({ calls: sql`${day.calls} + ${calls}`, postsFetched: sql`${day.postsFetched} + ${postsFetched}`, credits: sql`${day.credits} + ${credits}` });

/** Adds what a workspace searched to its usage of the day. */
export async function countUsage(tx: Queryable, workspaceId: string, provider: UsedProvider, used: Used, now: Date): Promise<void> {
  await tx
    .insert(usageDays)
    .values({ workspaceId, day: isoDay(now), provider, ...used })
    .onConflictDoUpdate({ target: [usageDays.workspaceId, usageDays.day, usageDays.provider], set: addedTo(usageDays, used) });
}

/** Adds what a run took to its search's usage of the day. */
async function countSearchUsage(tx: Queryable, searchId: string, used: Used, now: Date): Promise<void> {
  await tx
    .insert(searchUsageDays)
    .values({ searchId, day: isoDay(now), ...used })
    .onConflictDoUpdate({ target: [searchUsageDays.searchId, searchUsageDays.day], set: addedTo(searchUsageDays, used) });
}

/** The credits a run takes from each workspace: none when every new find went unscored, in this attempt and those before it, as it brought nothing. */
function creditsOfRun(provider: SearchProviderId, { run, query, scored, postsFetched }: Results): number {
  const nothing = scored.declined > 0 && scored.stored === 0 && !run.finds;
  return nothing ? 0 : creditsFor(provider, { groups: callsOf(provider, query), postsFetched });
}

/** Takes a run's credits from each of the workspaces and counts its usage, on the search it was made for too if that still exists. Free sources take no credits and make no paid calls, so they count none. */
async function chargeRun(tx: Queryable, results: Results, { staying, searches: existing }: Awaited<ReturnType<typeof stillOurs>>): Promise<number> {
  const { logger, now, run, query: { provider }, calls, postsFetched } = results;
  if (isFreeSource(provider)) return 0;
  const credits = creditsOfRun(provider, results);
  for (const recipient of staying) {
    const charge = recipient.charged ? credits : 0;
    if (charge > 0) await tx.insert(creditEntries).values({ workspaceId: recipient.workspaceId, amount: -charge, reason: 'search run', runId: run.id, createdAt: now });
    const used = { calls, postsFetched, credits: charge };
    await countUsage(tx, recipient.workspaceId, provider, used, now);
    if (existing.has(recipient.searchId)) await countSearchUsage(tx, recipient.searchId, used, now);
    else logger.info({ runId: run.id, workspaceId: recipient.workspaceId, searchId: recipient.searchId }, 'Run counted on its workspace alone: its search was deleted meanwhile');
  }
  return credits;
}

/** What of a run's finds went unread or unscored, as the run records it, or null when nothing did. */
function leftOut({ scored, unread }: Results): string | null {
  const listed = (what: string, which: readonly string[]) => (which.length > 0 ? [`${what}: ${which.join(', ')}`] : []);
  const gaps = [
    ...listed('Left unread', unread),
    ...(scored.declined > 0 ? [`Left unscored: ${scored.declined}`] : []),
    ...listed('Claude turned down the key of', scored.turnedDown),
    ...listed('No picked model on the Claude account of', scored.noModel),
    ...listed('Claude limits the key of', scored.limited),
    ...listed('Claude takes too long for', scored.tooSlow)
  ];
  return gaps.length > 0 ? gaps.join('; ').slice(0, RUN_ERROR_LIMIT) : null;
}

/** Ends a run whose finds were given out: takes its credits, counts its usage, slows down the searches it found nothing for and moves its query's coverage on. */
async function endRun(tx: Queryable, results: Results): Promise<void> {
  const { logger, now, run, query, recipients, holds, scored, calls, postsFetched, unread } = results;
  const kept = await stillOurs(tx, results, recipients);
  const deleted = recipients.length - kept.staying.length;
  if (deleted > 0) logger.info({ runId: run.id, deleted }, 'Run left out workspaces deleted while its finds were fetched and scored');
  await releaseHolds(tx, run.id, holds);
  const credits = await chargeRun(tx, results, kept);
  // The span is covered even where part of a free source went unread or some finds unscored, as each was logged; the
  // run records what.
  const error = leftOut(results);
  // Finds an earlier attempt of the run gave out are among the repeated ones.
  const finds = scored.stored + scored.repeated;
  await tx.update(queryRuns).set({ status: 'done', until: now, calls, postsFetched, finds, error, finishedAt: now }).where(eq(queryRuns.id, run.id));
  if (run.searchId === null && !isFreeSource(query.provider)) {
    const workspaceIds = kept.staying.map(each => each.workspaceId);
    // Which workspaces' finds Claude would not score is not kept, so it may be any of them.
    const unscoredFor = new Set(scored.declined > 0 ? workspaceIds : [...scored.turnedDown, ...scored.noModel, ...scored.limited, ...scored.tooSlow]);
    await slowDown(tx, logger, { queryId: query.id, startedAt: run.startedAt, workspaceIds, unscoredFor }, now);
  }
  if (run.searchId === null) await tx.update(queries).set({ coveredUntil: sql`greatest(${queries.coveredUntil}, ${now})` }).where(eq(queries.id, query.id));
  if (error !== null) logger.warn({ runId: run.id, queryId: query.id, unread, unscored: scored.declined, turnedDown: scored.turnedDown, noModel: scored.noModel, limited: scored.limited, tooSlow: scored.tooSlow }, 'Run finished with part of what it found left out');
  logger.debug({ runId: run.id, queryId: query.id, recipients: recipients.length, calls, postsFetched, credits, finds, expired: scored.expired, given: scored.given }, 'Run finished');
}
