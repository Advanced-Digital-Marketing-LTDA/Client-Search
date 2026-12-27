import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { holdWorkspace } from '../billing/credits.js';
import { ClaudeKeyRefused, ClaudeModelRefused } from '../ai/claude.js';
import type { Queryable } from '../db/client.js';
import { businesses, mapSearches, workspaceBusinesses } from '../db/schema.js';
import { UnreadableKey } from '../providers/keys.js';
import type { UsedProvider } from '../search/adapter.js';
import { countUsage } from '../runner/runs.js';
import { Unsearchable } from '../search/http.js';
import { SearchStopped } from '../search/run.js';
import type { MapOutcome, SearchSource } from '../../map.js';
import { endRun, RUN_KINDS, runKeyOf, type MapContext, type RunId } from './searches.js';

/** A run that goes on, and what it looks for. */
export interface Run {
  context: MapContext;
  payload: RunId;
  search: typeof mapSearches.$inferSelect;
  /** Whether it takes credits. */
  charged: boolean;
}

/** A run is over: it was ended or its search deleted while it worked. */
export class RunOver extends Error {}

/** What a step adds to a run. */
export interface Step {
  /** How many paid calls it made, and how many of them got businesses. */
  paid: number;
  pages: number;
  credits: number;
}

type Counter = 'added' | 'calls' | 'taken';

/** Where the steps of a run or a look are counted, and what tells that it is over. */
export interface Tally<Kept> {
  workspaceId: string;
  provider: UsedProvider;
  /** Whether it takes credits. */
  charged: boolean;
  columns: Record<Counter, AnyPgColumn>;
  /** Locks its row, and gives none when it is over. */
  lock: (tx: Queryable) => PromiseLike<unknown[]>;
  put: (tx: Queryable, set: Kept & Record<Counter, SQL> & { progressedAt: Date }) => PromiseLike<unknown>;
  Over: new () => Error;
}

/** Counts what a step took and does `keep` with it, in one go, and returns how many it added. Throws an `Over`, which keeps nothing, when the run or look is over. */
export function count<Kept extends object>({ db, clock }: Pick<MapContext, 'db' | 'clock'>, { workspaceId, provider, charged, columns, lock, put, Over }: Tally<Kept>, { paid, calls, credits }: { paid: number; calls: number; credits: number }, keep: (tx: Queryable) => Promise<{ added?: number; kept: Kept }>): Promise<number> {
  return db.transaction(async tx => {
    await holdWorkspace(tx, workspaceId);
    if ((await lock(tx)).length === 0) throw new Over();
    const { added = 0, kept } = await keep(tx);
    const taken = charged ? credits : 0;
    const more = (column: Counter, by: number) => sql`${columns[column]} + ${by}`;
    await put(tx, { ...kept, added: more('added', added), calls: more('calls', calls), taken: more('taken', taken), progressedAt: clock() });
    if (paid > 0 || taken > 0) await countUsage(tx, workspaceId, provider, { calls: paid, postsFetched: 0, credits: taken }, clock());
    return added;
  });
}

/** Adds what a step took to the run and does `keep` with it, in one go. Throws a RunOver, which keeps nothing, when the run is over. */
export async function record({ context, payload: { searchId, runId }, search: { workspaceId, source }, charged }: Run, { paid, pages, credits }: Step, keep: (tx: Queryable) => Promise<{ added?: number; area?: string }>): Promise<void> {
  const tally: Tally<{ area?: string }> = {
    workspaceId,
    provider: RUN_KINDS[source].usedAs,
    charged,
    columns: mapSearches,
    // Not `for update`: that would wait for every write that points at the search, such as those of a look at its place.
    lock: tx => tx.select({ id: mapSearches.id }).from(mapSearches).where(and(eq(mapSearches.id, searchId), eq(mapSearches.runId, runId))).for('no key update'),
    put: (tx, set) => tx.update(mapSearches).set(set).where(eq(mapSearches.id, searchId)),
    Over: RunOver
  };
  await count(context, tally, { paid, calls: pages, credits }, async tx => {
    const { added, ...kept } = await keep(tx);
    return { added, kept };
  });
}

/** Gives a workspace businesses, and returns how many it did not have. */
export async function give(tx: Queryable, { payload: { searchId }, search: { workspaceId }, context: { clock } }: Run, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const createdAt = clock();
  return (await tx.insert(workspaceBusinesses).values(ids.map(businessId => ({ workspaceId, businessId, searchId, createdAt }))).onConflictDoNothing().returning({ id: workspaceBusinesses.businessId })).length;
}

type NewBusiness = typeof businesses.$inferInsert;
type Column = Exclude<keyof NewBusiness, 'id' | 'source' | 'sourceId' | 'createdAt'>;
/** What was just read of these columns, in place of what was known. */
export const newest = (columns: readonly Column[]): Partial<Record<Column, SQL>> => Object.fromEntries(columns.map(column => [column, sql.raw(`excluded."${businesses[column].name}"`)]));

/** Stores businesses of one source, each once, with `set` for those that are known, and returns their ids. */
export async function storeBusinesses(tx: Queryable, found: readonly NewBusiness[], set: Partial<Record<Column, SQL>>): Promise<string[]> {
  if (found.length === 0) return [];
  // In one order everywhere, so two runs that store the same ones cannot deadlock.
  const rows = [...new Map(found.map(each => [each.sourceId, each])).values()].toSorted((one, other) => (one.sourceId < other.sourceId ? -1 : 1));
  return (await tx.insert(businesses).values(rows).onConflictDoUpdate({ target: [businesses.source, businesses.sourceId], set }).returning({ id: businesses.id })).map(({ id }) => id);
}

/** The key that finds businesses for a search whose run goes on, or null, after logging, when a key that run was begun on is gone or another's now. */
async function keyOf(context: MapContext, { id: searchId, workspaceId, source, holdId }: Run['search']): Promise<string | null> {
  const begunOn = holdId === null ? 'workspace' : 'app';
  const key = await runKeyOf(context, workspaceId, source);
  if (typeof key !== 'string' && key.source === begunOn) return key.apiKey;
  context.logger.warn({ workspaceId, searchId, source, begunOn, now: typeof key === 'string' ? key : key.source }, 'Business search stopped: a key it was begun on is gone');
  return null;
}

/** The run a job is for and the key it finds businesses with, or null when it has no key to go on with. Throws a RunOver when it is no longer that run's turn. */
async function runOf(context: MapContext, payload: RunId): Promise<(Run & { apiKey: string }) | null> {
  const [search] = await context.db.select().from(mapSearches).where(and(eq(mapSearches.id, payload.searchId), eq(mapSearches.runId, payload.runId)));
  if (!search) throw new RunOver();
  const apiKey = await keyOf(context, search);
  return apiKey === null ? null : { context, payload, search, charged: search.holdId !== null, apiKey };
}

/** Whether a failure points to a key, its account or the model picked for it. */
export const keyRefused = (err: unknown) => (err instanceof SearchStopped && err.keyRefused) || err instanceof UnreadableKey || err instanceof ClaudeKeyRefused || err instanceof ClaudeModelRefused;

/** How a run whose work failed so ends. */
function endedBy(err: unknown): MapOutcome {
  if (keyRefused(err)) return 'key-refused';
  return err instanceof SearchStopped && err.cause instanceof Unsearchable ? 'no-place' : 'failed';
}

/** Does a job's work on its run, unless that is over or a key is gone. Throws, after ending the run, when the work fails. */
export async function inRun(context: MapContext, { searchId, runId }: RunId, work: (run: Run & { apiKey: string }) => Promise<void>): Promise<void> {
  const { db, logger, clock } = context;
  const about = { searchId, runId };
  let source: SearchSource | undefined;
  try {
    const run = await runOf(context, about);
    if (run === null) await endRun({ db, logger, now: clock() }, about, 'key-refused');
    else {
      source = run.search.source;
      await work(run);
    }
  } catch (err) {
    if (err instanceof RunOver) {
      logger.info({ ...about, source }, 'Business search stopped: its run was ended or it was deleted meanwhile');
      return;
    }
    logger.error({ ...about, source, err }, 'Business search failed');
    await endRun({ db, logger, now: clock() }, about, endedBy(err));
    throw err;
  }
}
