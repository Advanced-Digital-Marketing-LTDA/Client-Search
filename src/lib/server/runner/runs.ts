import { and, asc, eq, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { waitForCredits } from '../billing/accounts.js';
import { creditBalance, RUN_HOLD } from '../billing/credits.js';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { creditEntries, finds, findScores, jobs, queries, queryRuns, searches, searchQueries, usageDays, workspaceFinds, workspaces } from '../db/schema.js';
import { enqueueJob } from '../jobs/queue.js';
import type { JobContext } from '../jobs/worker.js';
import { resolveProviderKey, UnreadableKey, type KeySettings, type ResolvedKey } from '../providers/keys.js';
import { keySourceFor, type ProviderId } from '../providers/registry.js';
import type { SearchEndpoints } from '../search/adapter.js';
import { siteGroups } from '../../search/sites.js';
import { ADAPTERS, searchProvider } from '../search/run.js';
import { isoDay } from '../search/window.js';
import { searchHackerNews } from '../sources/hackernews.js';
import { searchMastodon } from '../sources/mastodon.js';
import type { SourceEndpoints } from '../sources/source.js';
import { creditsFor, FREQUENCY_MS, isFreeSource, leastCreditsFor, LIVE_SOURCE, LONGEST_CATCH_UP_MS, LOOK_BACK_MS, nextSlot, type LookBack } from './plan.js';
import { expiredAmong, scoreFound, type FoundPost, type Scored, type ScoredFind } from './scoring.js';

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

/** A workspace a run is made for: the first of its searches on the query, and whether the run takes its credits. */
export interface Recipient {
  workspaceId: string;
  searchId: string;
  /** What the search is for, its phrases and the finds marked in its previews as the run started, since its user may delete it before its finds are scored. */
  asks: Pick<typeof searches.$inferSelect, 'offer' | 'phrases' | 'examples'>;
  charged: boolean;
  /** The key its finds are scored on, which is never logged, and whether it is the workspace's own. */
  claudeKey: string;
  ownClaudeKey: boolean;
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
  const linked = await db
    .select({ searchId: searches.id, workspaceId: searches.workspaceId, lifetimeAt: workspaces.lifetimeAt, asks: { offer: searches.offer, phrases: searches.phrases, examples: searches.examples } })
    .from(searchQueries)
    .innerJoin(searches, eq(searches.id, searchQueries.searchId))
    .innerJoin(workspaces, eq(workspaces.id, searches.workspaceId))
    .where(and(eq(searchQueries.queryId, query.id), isNull(searches.pausedAt), searchId === null ? undefined : eq(searches.id, searchId)))
    .orderBy(asc(searches.createdAt), asc(searches.id));
  const { provider } = query;
  // Free sources cost nothing and need no key, so every workspace on one takes its runs.
  const least = isFreeSource(provider) ? 0 : leastCreditsFor(provider, siteGroups(ADAPTERS[provider], query.sites).length);
  const recipients: Recipient[] = [];
  for (const link of linked) {
    if (recipients.some(each => each.workspaceId === link.workspaceId)) continue;
    const source = isFreeSource(provider) ? null : keySourceFor(keys.mode, link.lifetimeAt !== null, provider);
    if (query.workspaceId === null && source === 'workspace') {
      logger.warn({ queryId: query.id, workspaceId: link.workspaceId, searchId: link.searchId }, 'Run left out a workspace: its plan uses its own key, so its search must be saved again to run on it');
      continue;
    }
    if (source === null && keys.mode === 'hosted' && link.lifetimeAt === null && (await waitForCredits(db, link.workspaceId)) === 'every') {
      logger.info({ queryId: query.id, workspaceId: link.workspaceId }, 'Run left out a workspace: it has no paid plan and no credits');
      continue;
    }
    if (source === 'workspace' && (await keyFor(db, logger, keys, query.id, link.workspaceId, provider as ProviderId)) === null) continue;
    const claude = await keyFor(db, logger, keys, query.id, link.workspaceId, 'anthropic');
    if (claude === null) continue;
    const charged = keys.mode === 'hosted' && source === 'app';
    if (charged && !(await setAside(db, logger, query.id, link.workspaceId, least, hold))) continue;
    recipients.push({ workspaceId: link.workspaceId, searchId: link.searchId, asks: link.asks, charged, claudeKey: claude.credentials.apiKey!, ownClaudeKey: claude.source === 'workspace' });
  }
  return recipients;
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

/** Where a search link's first run starts: its look-back before it joined, or where the query it replaced left off when that is earlier or it resumes that query, at most 30 days before. */
function firstSince({ joinedAt, lookBack, leftOffAt, resumes }: { joinedAt: Date; lookBack: LookBack; leftOffAt: Date | null; resumes: boolean | null }): Date {
  const start = joinedAt.getTime() - LOOK_BACK_MS[lookBack];
  if (leftOffAt === null) return new Date(start);
  const left = Math.max(leftOffAt.getTime(), joinedAt.getTime() - LONGEST_CATCH_UP_MS);
  return new Date(resumes ? left : Math.min(start, left));
}

/**
 * Records and queues the runs that are due: each query whose time has come and that has no run going, from where its
 * last run left off, and the first run of each new search link over the search's look-back. A query no workspace can
 * take a run of is moved to its next time without one. A run whose job failed for good is marked failed and gives back
 * the credits it set aside, so its query runs again and covers the span. A first run that failed is queued again once a
 * run of its query's frequency has passed. A query no search runs any more is deleted, and credits set aside for a run deleted
 * with its query or search are given back. Each query is dispatched on its own:
 * one that fails is logged and the rest go on, and the call then throws.
 */
export async function dispatchRuns(db: Database, logger: Logger, keys: KeySettings, now: Date): Promise<DispatchCounts> {
  const jobOfRun = sql`${jobs.dedupeKey} = ${RUN_JOB} || ':' || ${queryRuns.id}`;
  const lost = await db.transaction(async tx => {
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
    return ended;
  });
  const unused = await deleteUnused(db);
  await releaseLostHolds(db, logger);
  const counts: DispatchCounts = { runs: 0, backfills: 0, skipped: 0, lost: lost.length, unused };
  const failures: unknown[] = [];
  const due = await db
    .select()
    .from(queries)
    .where(and(lte(queries.nextRunAt, now), ne(queries.provider, LIVE_SOURCE), sql`not exists (select 1 from ${queryRuns} where ${queryRuns.queryId} = ${queries.id} and ${queryRuns.searchId} is null and ${queryRuns.status} = 'started')`))
    .orderBy(asc(queries.nextRunAt));
  for (const query of due) {
    try {
      await db.transaction(async tx => {
        const [locked] = await tx.select({ nextRunAt: queries.nextRunAt }).from(queries).where(eq(queries.id, query.id)).for('update');
        if (!locked || locked.nextRunAt > now) {
          logger.debug({ queryId: query.id }, 'Run not queued: the query was deleted or moved on meanwhile');
          return;
        }
        await tx.update(queries).set({ nextRunAt: nextSlot(now, query.frequency) }).where(eq(queries.id, query.id));
        if ((await recipientsOf(tx, logger, keys, query, null)).length === 0) {
          counts.skipped += 1;
          logger.debug({ queryId: query.id }, 'Run skipped: no search on the query can take it');
          return;
        }
        const earliest = new Date(now.getTime() - LONGEST_CATCH_UP_MS);
        if (query.coveredUntil < earliest) logger.warn({ queryId: query.id, coveredUntil: query.coveredUntil, since: earliest }, 'Run picks up only 30 days back: the span before was never searched');
        const since = query.coveredUntil < earliest ? earliest : query.coveredUntil;
        if (since >= now) {
          counts.skipped += 1;
          logger.debug({ queryId: query.id, coveredUntil: query.coveredUntil }, 'Run skipped: the query has covered up to now');
          return;
        }
        const runId = await recordRun(tx, logger, { queryId: query.id, searchId: null, since, until: now }, now);
        counts.runs += 1;
        logger.debug({ queryId: query.id, runId, since, until: now }, 'Run queued');
      });
    } catch (err) {
      logger.error({ queryId: query.id, err }, 'Run could not be queued');
      failures.push(err);
    }
  }
  const backfills = await db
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
  for (const link of backfills) {
    // A first run that failed for good is tried again as often as its query runs, not at every dispatch.
    if (link.lastFailedAt !== null && now.getTime() - link.lastFailedAt.getTime() < FREQUENCY_MS[link.query.frequency]) {
      counts.skipped += 1;
      logger.debug({ queryId: link.query.id, searchId: link.searchId, lastFailedAt: link.lastFailedAt }, 'First run waits: it failed less than a run apart ago');
      continue;
    }
    try {
      await db.transaction(async tx => {
        await keep(tx, [link]);
        // Left for a later dispatch until the search can take it, such as once its workspace has credits.
        if ((await recipientsOf(tx, logger, keys, link.query, link.searchId)).length === 0) {
          counts.skipped += 1;
          logger.debug({ queryId: link.query.id, searchId: link.searchId }, 'First run waits: the search cannot take it yet');
          return;
        }
        const marked = await tx
          .update(searchQueries)
          .set({ backfilledAt: now })
          .where(and(eq(searchQueries.searchId, link.searchId), eq(searchQueries.queryId, link.query.id), isNull(searchQueries.backfilledAt)))
          .returning({ searchId: searchQueries.searchId });
        if (marked.length === 0) {
          logger.debug({ queryId: link.query.id, searchId: link.searchId }, 'First run not queued: another dispatch queued it');
          return;
        }
        const since = firstSince(link);
        const runId = await recordRun(tx, logger, { queryId: link.query.id, searchId: link.searchId, since, until: now }, now);
        counts.backfills += 1;
        logger.debug({ queryId: link.query.id, searchId: link.searchId, runId, since, until: now }, 'First run queued');
      });
    } catch (err) {
      logger.error({ queryId: link.query.id, searchId: link.searchId, err }, 'First run could not be queued');
      failures.push(err);
    }
  }
  logger.debug({ ...counts, failed: failures.length }, 'Runs dispatched');
  if (failures.length > 0) throw new AggregateError(failures, `${failures.length} of ${due.length + backfills.length} runs could not be queued`);
  return counts;
}

/**
 * Stores scored finds once each, leaving out any whose link a retention sweep expired meanwhile, and gives each with its
 * score to the workspaces it was scored for, unless they got it meanwhile. A workspace keeps its finds when their search
 * was deleted meanwhile, as it keeps those from before; one deleted itself gets none. Returns how many finds were stored, how many
 * the workspaces were given in all, and how many were left out as expired.
 */
export async function deliver(tx: Queryable, scored: readonly ScoredFind[], now: Date): Promise<{ stored: number; given: number; expired: number }> {
  const expired = new Set(await expiredAmong(tx, scored.map(find => find.urlHash)));
  const kept = await keep(tx, scored.flatMap(find => find.scores.map(({ recipient }) => recipient)));
  let given = 0;
  for (const { url, urlHash, site, title, published, scores } of scored) {
    if (expired.has(urlHash)) continue;
    await tx
      .insert(finds)
      .values({ url, urlHash, site, title, publishedAt: published?.at ?? null, firstSeenAt: now })
      .onConflictDoNothing({ target: finds.urlHash });
    const [stored] = await tx.select({ id: finds.id }).from(finds).where(eq(finds.urlHash, urlHash));
    if (!stored) throw new Error(`find ${urlHash} is missing after its insert`);
    for (const { recipient, score } of scores) {
      const { workspaceId, searchId } = recipient;
      if (!kept.workspaces.has(workspaceId)) continue;
      const added = await tx.insert(workspaceFinds).values({ workspaceId, findId: stored.id, searchId: kept.searches.has(searchId) ? searchId : null }).onConflictDoNothing().returning({ findId: workspaceFinds.findId });
      if (added.length === 0) continue;
      await tx.insert(findScores).values({ workspaceId, findId: stored.id, ...score, scoredAt: now });
      given += 1;
    }
  }
  return { stored: scored.length - expired.size, given, expired: expired.size };
}

const runPayload = z.object({ runId: z.uuid() });

/**
 * Runs one recorded run: sets aside the fewest credits of each workspace it is for on the app's keys, calls the
 * provider from the run's start up to now, has Claude score what it found for each workspace, then in one transaction
 * stores the finds, gives them to each workspace, turns what it set aside into each charge and counts their usage. A run no workspace can take is marked skipped; a
 * first run then waits for the next dispatch, which queues it again once its search can take it. A failed call, scoring or store
 * gives back what was set aside, is logged and rethrown for the queue to retry, and the run is marked failed on its
 * last attempt; no credits are taken for it. Safe to run again: a run already ended is left as it is.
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
  // This attempt's holds: an attempt that takes over after a lost lease gives back every hold, but each attempt
  // settles or gives back only its own, so it never frees the credits another attempt still calls with.
  const holds: string[] = [];
  const recipients = await db.transaction(async tx => {
    await keep(tx, await tx.select({ searchId: searches.id, workspaceId: searches.workspaceId }).from(searchQueries).innerJoin(searches, eq(searches.id, searchQueries.searchId)).where(eq(searchQueries.queryId, query.id)));
    // Another attempt, such as one whose lease ran out, may have ended the run since it was read.
    const [locked] = await tx.select({ status: queryRuns.status }).from(queryRuns).where(eq(queryRuns.id, runId)).for('update');
    if (locked?.status !== 'started') {
      logger.debug({ runId, status: locked?.status }, 'Run not made again: it already ended');
      return null;
    }
    // Set aside by an earlier attempt of this run that never finished.
    const released = await releaseHolds(tx, runId);
    if (released > 0) logger.info({ runId, released }, 'Run gave back the credits an earlier attempt set aside');
    const taking = await recipientsOf(tx, logger, settings.keys, query, run.searchId, { runId, now, ids: holds });
    if (taking.length === 0) {
      await tx.update(queryRuns).set({ status: 'skipped', finishedAt: now }).where(eq(queryRuns.id, runId));
      if (run.searchId !== null) await reopenFirstRun(tx, run.searchId, query.id);
    }
    return taking;
  });
  if (recipients === null) return;
  const [first] = recipients;
  if (!first) {
    logger.info({ runId, queryId: query.id, searchId: run.searchId }, 'Run skipped: no search on the query can take it');
    return;
  }
  try {
    const { found, ...called } = await callQuery(db, settings, { logger, signal, now }, query, run, first.workspaceId);
    const scored = await scoreFound(db, { logger, signal, claude: settings.claude }, found, recipients);
    // With nobody it could be scored for, the run fails, so its span is searched again once a key works.
    if (scored.turnedDown.length === recipients.length) throw new Error('Claude turned down the key of every workspace the run is for');
    await storeRun(db, logger, { run, query, recipients, holds, scored, ...called }, now);
  } catch (err) {
    const last = job.attempt >= job.maxAttempts;
    logger.warn({ runId, queryId: query.id, attempt: job.attempt, last, err }, 'Run failed');
    await db.transaction(async tx => {
      await keep(tx, recipients);
      await releaseHolds(tx, runId, holds);
      if (!last) return;
      const error = (err instanceof Error ? err.message : String(err)).slice(0, RUN_ERROR_LIMIT);
      const failed = await tx.update(queryRuns).set({ status: 'failed', error, finishedAt: now }).where(and(eq(queryRuns.id, runId), eq(queryRuns.status, 'started'))).returning({ id: queryRuns.id });
      if (failed.length > 0 && run.searchId !== null) await reopenFirstRun(tx, run.searchId, query.id);
    });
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

interface Results extends Omit<Called, 'found'> {
  scored: Scored;
  run: typeof queryRuns.$inferSelect;
  query: Query;
  recipients: readonly Recipient[];
  /** The credits this attempt set aside. */
  holds: readonly string[];
}

const FREE_SEARCHES = { hackernews: searchHackerNews, mastodon: searchMastodon };

/** Calls the query's provider or free source from the run's start up to now. */
async function callQuery(db: Database, settings: RunnerSettings, { logger, signal, now }: Pick<JobContext, 'logger' | 'signal' | 'now'>, query: Query, run: typeof queryRuns.$inferSelect, firstWorkspaceId: string): Promise<Called> {
  // Up to now, which every provider's filters can reach: Google's and Parallel's take no end time.
  const span = { text: query.text, exclusions: query.exclusions, since: run.since, until: null };
  const { provider } = query;
  if (isFreeSource(provider)) {
    if (provider === LIVE_SOURCE) throw new Error(`Query ${query.id} is on ${provider}, which is read live, not in runs`);
    const outcome = await FREE_SEARCHES[provider]({ logger, endpoints: settings.sources, signal, timeoutMs: CALL_TIMEOUT_MS, now }, span);
    return { found: outcome.finds.map(({ source, ...find }) => ({ ...find, site: source })), calls: 0, postsFetched: 0, unread: outcome.failures.map(failure => failure.at) };
  }
  // Every recipient of a query on the app's keys was on them when the run began. One whose plan changed since fails this attempt, so no one's own key pays for others.
  const keySource = query.workspaceId === null ? 'app' : 'workspace';
  const outcome = await searchProvider({ db, logger, keys: settings.keys, endpoints: settings.endpoints, signal, timeoutMs: CALL_TIMEOUT_MS, now, keySource }, query.workspaceId ?? firstWorkspaceId, provider, { ...span, sites: query.sites });
  return { found: outcome.finds, calls: outcome.calls, postsFetched: outcome.postsFetched, unread: [] };
}

/** Stores a run's results in one transaction, unless the run ended or another attempt took it over while its finds were fetched and scored. */
async function storeRun(db: Database, logger: Logger, { run, query, recipients, holds, scored, calls, postsFetched, unread }: Results, now: Date): Promise<void> {
  const { provider } = query;
  // A run whose every new find went unscored brought nothing, so it takes no credits.
  const nothing = scored.declined > 0 && scored.finds.length === 0;
  const credits = isFreeSource(provider) || nothing ? 0 : creditsFor(provider, { calls, postsFetched });
  await db.transaction(async tx => {
    const kept = await keep(tx, recipients);
    const staying = recipients.filter(each => kept.workspaces.has(each.workspaceId));
    const [locked] = await tx.select({ status: queryRuns.status }).from(queryRuns).where(eq(queryRuns.id, run.id)).for('update');
    if (locked?.status !== 'started') {
      await releaseHolds(tx, run.id, holds);
      logger.warn({ runId: run.id, status: locked?.status }, 'Run results not stored: the run ended while its finds were fetched and scored');
      return;
    }
    // An attempt that took over gave back this one's holds, so these results are no longer this attempt's to store. Those
    // of a workspace deleted meanwhile went with it.
    if ((await releaseHolds(tx, run.id, holds)) < staying.filter(each => each.charged).length) {
      logger.warn({ runId: run.id, holds: holds.length }, 'Run results not stored: another attempt took the run over');
      return;
    }
    if (staying.length < recipients.length) logger.info({ runId: run.id, deleted: recipients.length - staying.length }, 'Run left out workspaces deleted while its finds were fetched and scored');
    const { stored, given, expired } = await deliver(tx, scored.finds, now);
    const day = isoDay(now);
    // Free sources take no credits and make no paid calls, so they count no usage.
    if (!isFreeSource(provider))
      for (const recipient of staying) {
        const charge = recipient.charged ? credits : 0;
        if (charge > 0) await tx.insert(creditEntries).values({ workspaceId: recipient.workspaceId, amount: -charge, reason: 'search run', runId: run.id, createdAt: now });
        await tx
          .insert(usageDays)
          .values({ workspaceId: recipient.workspaceId, day, provider, calls, postsFetched, credits: charge })
          .onConflictDoUpdate({
            target: [usageDays.workspaceId, usageDays.day, usageDays.provider],
            set: { calls: sql`${usageDays.calls} + ${calls}`, postsFetched: sql`${usageDays.postsFetched} + ${postsFetched}`, credits: sql`${usageDays.credits} + ${charge}` }
          });
      }
    // The span is covered even where part of a free source went unread or some finds unscored, as each was logged; the
    // run records what.
    const gaps = [
      ...(unread.length > 0 ? [`Left unread: ${unread.join(', ')}`] : []),
      ...(scored.declined > 0 ? [`Left unscored: ${scored.declined}`] : []),
      ...(scored.turnedDown.length > 0 ? [`Claude turned down the key of: ${scored.turnedDown.join(', ')}`] : [])
    ];
    const error = gaps.length > 0 ? gaps.join('; ').slice(0, RUN_ERROR_LIMIT) : null;
    await tx.update(queryRuns).set({ status: 'done', until: now, calls, postsFetched, finds: stored + scored.repeated, error, finishedAt: now }).where(eq(queryRuns.id, run.id));
    if (run.searchId === null) await tx.update(queries).set({ coveredUntil: sql`greatest(${queries.coveredUntil}, ${now})` }).where(eq(queries.id, query.id));
    if (error !== null) logger.warn({ runId: run.id, queryId: query.id, unread, unscored: scored.declined, turnedDown: scored.turnedDown }, 'Run finished with part of what it found left out');
    logger.debug({ runId: run.id, queryId: query.id, recipients: recipients.length, calls, postsFetched, credits, finds: stored + scored.repeated, expired: expired + scored.expired, given }, 'Run finished');
  });
}
