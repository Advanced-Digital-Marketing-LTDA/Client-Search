import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { MapOutcome } from '../../map.js';
import { holdWorkspace } from '../billing/credits.js';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { businesses, mapSearches, workspaceBusinesses } from '../db/schema.js';
import { countUsage } from '../runner/runs.js';
import { SearchStopped } from '../search/run.js';
import { DAY_MS } from '../search/window.js';
import { boxShape, canSplit, quarters, type Box } from './boxes.js';
import { businessPage, idPage, locate, type Business, type GoogleMaps, PAGE_SIZE } from './google.js';
import { endRun, mapKeyOf, PAGE_CREDITS, pagesAtMost, PLACE_CREDITS, queueRun, type MapContext, type OwnSearch, type RunPayload } from './searches.js';

/** How long a business counts as known since it was last read. */
export const FRESH_MS = 30 * DAY_MS;
/** How long one job of a run works before it lets other jobs run. */
export const SLICE_MS = 30_000;
/** How many looks for ids one run may take. */
export const MOST_LOOKUPS = 1_000;
/** The most ids Google gives for one search. A box with as many may hold more. */
const MOST_IDS = 60;

export interface SweepContext extends MapContext {
  /** Where Google's Places API is called. */
  endpoint: string;
  signal: AbortSignal;
}

const runPayload: z.ZodType<RunPayload> = z.object({ searchId: z.uuid(), runId: z.uuid(), lookups: z.int().nonnegative(), crowded: z.boolean(), boxes: z.array(boxShape).nullable() });

/** A run that goes on: what it looks for, what it works with and how far it got. */
interface Run {
  context: SweepContext;
  maps: GoogleMaps;
  payload: RunPayload;
  search: Pick<typeof mapSearches.$inferSelect, 'workspaceId' | 'kind' | 'place' | 'most'>;
  charged: boolean;
}

/** A run is over: it was ended or its search deleted while it worked. */
class RunOver extends Error {}

/** What a step adds to a run. */
interface Step {
  /** How many paid calls it made, and how many of them got businesses. */
  paid: number;
  pages: number;
  credits: number;
}

/** Adds what a step took to the run and does `keep` with it, in one go. Throws a RunOver, which keeps nothing, when the run is over. */
async function record({ context: { db, clock }, payload: { searchId, runId }, search: { workspaceId }, charged }: Run, { paid, pages, credits }: Step, keep: (tx: Queryable) => Promise<{ added?: number; area?: string }>): Promise<void> {
  await db.transaction(async tx => {
    await holdWorkspace(tx, workspaceId);
    const [search] = await tx.select({ id: mapSearches.id }).from(mapSearches).where(and(eq(mapSearches.id, searchId), eq(mapSearches.runId, runId))).for('update');
    if (!search) throw new RunOver();
    const { added = 0, ...kept } = await keep(tx);
    const taken = charged ? credits : 0;
    await tx.update(mapSearches).set({ ...kept, added: sql`${mapSearches.added} + ${added}`, calls: sql`${mapSearches.calls} + ${pages}`, taken: sql`${mapSearches.taken} + ${taken}`, progressedAt: clock() }).where(eq(mapSearches.id, searchId));
    if (paid > 0) await countUsage(tx, workspaceId, 'googlemaps', { calls: paid, postsFetched: 0, credits: taken }, clock());
  });
}

/** Gives a workspace businesses, and returns how many it did not have. */
async function give(tx: Queryable, { payload: { searchId }, search: { workspaceId }, context: { clock } }: Run, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const createdAt = clock();
  return (await tx.insert(workspaceBusinesses).values(ids.map(businessId => ({ workspaceId, businessId, searchId, createdAt }))).onConflictDoNothing().returning({ id: workspaceBusinesses.businessId })).length;
}

/** Which of these businesses were read lately, by their ids at Google. */
async function knownAmong({ context: { db, clock } }: Run, sourceIds: readonly string[]): Promise<Map<string, string>> {
  const since = new Date(clock().getTime() - FRESH_MS);
  const rows = await db.select({ id: businesses.id, sourceId: businesses.sourceId }).from(businesses).where(and(eq(businesses.source, 'google'), inArray(businesses.sourceId, [...sourceIds]), gt(businesses.fetchedAt, since)));
  return new Map(rows.map(({ id, sourceId }) => [sourceId, id]));
}

/** Stores the businesses of a page, in place of what was known of them, and returns their ids. */
async function store(tx: Queryable, found: readonly Business[], fetchedAt: Date): Promise<string[]> {
  if (found.length === 0) return [];
  // In one order everywhere, so two runs that store the same ones cannot deadlock.
  const rows = [...new Map(found.map(each => [each.sourceId, each])).values()].toSorted((one, other) => (one.sourceId < other.sourceId ? -1 : 1)).map(each => ({ ...each, source: 'google' as const, fetchedAt }));
  const columns = ['name', 'category', 'address', 'phone', 'website', 'websiteKind', 'rating', 'reviews', 'closed', 'fetchedAt'] as const;
  const newest = Object.fromEntries(columns.map(column => [column, sql.raw(`excluded."${businesses[column].name}"`)]));
  return (await tx.insert(businesses).values(rows).onConflictDoUpdate({ target: [businesses.source, businesses.sourceId], set: newest }).returning({ id: businesses.id })).map(({ id }) => id);
}

/** The ids of the businesses in a box, up to `MOST_IDS`. */
async function idsIn(run: Run, box: Box): Promise<string[]> {
  const ids = new Set<string>();
  let token: string | null = null;
  do {
    const { items, next } = await idPage(run.maps, { kind: run.search.kind, box }, token);
    run.payload.lookups += 1;
    for (const id of items) ids.add(id);
    token = next;
  } while (token !== null);
  return [...ids];
}

/** How many more paid pages a run may get. */
async function pagesLeft({ context: { db }, payload: { searchId }, search: { most } }: Run): Promise<number> {
  const [search] = await db.select({ calls: mapSearches.calls }).from(mapSearches).where(eq(mapSearches.id, searchId));
  if (!search) throw new RunOver();
  return pagesAtMost(most) - search.calls;
}

/**
 * Gets the pages of a box until they held all of its unknown businesses, given the ids of all as Google listed them.
 * Returns false when the run may not get enough pages: having paid for none when that order tells so, or else, since
 * Google may list them in another order the next time, once it got the last it may.
 */
async function fetchUnknown(run: Run, box: Box, { ids, known }: { ids: readonly string[]; known: ReadonlyMap<string, string> }): Promise<boolean> {
  const unknown = new Set(ids.filter(id => !known.has(id)));
  const pages = Math.ceil((ids.findLastIndex(id => unknown.has(id)) + 1) / PAGE_SIZE);
  const left = await pagesLeft(run);
  if (pages > left) return false;
  let token: string | null = null;
  for (let page = 0; unknown.size > 0 && (page === 0 || token !== null); page += 1) {
    if (page === left) return false;
    const { items, next } = await businessPage(run.maps, { kind: run.search.kind, box }, token);
    await record(run, { paid: 1, pages: 1, credits: PAGE_CREDITS }, async tx => ({ added: await give(tx, run, await store(tx, items, run.context.clock())) }));
    for (const { sourceId } of items) unknown.delete(sourceId);
    token = next;
  }
  if (unknown.size > 0) run.context.logger.warn({ searchId: run.payload.searchId, missing: [...unknown] }, 'Google Maps listed businesses it then gave no details of');
  return true;
}

/** Goes through one box: cuts it when it may hold more than Google lists, or else gets its businesses. Returns the boxes to go through in its place, or null when the run may get no more. */
async function sweepBox(run: Run, box: Box): Promise<Box[] | null> {
  const { logger } = run.context;
  const ids = await idsIn(run, box);
  if (ids.length >= MOST_IDS) {
    if (canSplit(box)) return quarters(box);
    logger.warn({ searchId: run.payload.searchId }, 'More businesses in one spot than Google Maps lists: the rest are left out');
    run.payload.crowded = true;
  }
  const known = await knownAmong(run, ids);
  if (known.size > 0) await record(run, { paid: 0, pages: 0, credits: 0 }, async tx => ({ added: await give(tx, run, [...known.values()]) }));
  logger.debug({ searchId: run.payload.searchId, found: ids.length, known: known.size }, 'Part of the map gone through');
  return (await fetchUnknown(run, box, { ids, known })) ? [] : null;
}

/** Finds the run's place on the map. Returns it as the one box to go through, or null when there is none by its name. */
async function findPlace(run: Run): Promise<Box[] | null> {
  const place = await locate(run.maps, run.search.place);
  if (place === 'unknown') return null;
  if (place === 'business') {
    await record(run, { paid: 1, pages: 0, credits: 0 }, async () => ({}));
    return null;
  }
  await record(run, { paid: 1, pages: 0, credits: PLACE_CREDITS }, async () => ({ area: place.area }));
  return [place.box];
}

/** Goes through boxes until the run ends, which gives its outcome, or its slice of time is over, which gives the boxes left. */
async function sweepBoxes(run: Run, whole: readonly Box[], until: number): Promise<MapOutcome | Box[]> {
  let boxes = [...whole];
  while (boxes.length > 0) {
    if (run.payload.lookups >= MOST_LOOKUPS) return 'too-large';
    if (run.context.clock().getTime() >= until) return boxes;
    const [box, ...rest] = boxes as [Box, ...Box[]];
    const instead = await sweepBox(run, box);
    if (instead === null) return 'more';
    boxes = [...instead, ...rest];
  }
  return run.payload.crowded ? 'crowded' : 'done';
}

/** Goes through what is left of the run's map, or its whole place when it has just begun, as `sweepBoxes` does. */
async function sweep(run: Run): Promise<MapOutcome | Box[]> {
  const until = run.context.clock().getTime() + SLICE_MS;
  const boxes = run.payload.boxes ?? (await findPlace(run));
  return boxes === null ? 'no-place' : sweepBoxes(run, boxes, until);
}

/** The key a run goes on with: the one it began on, which `charged` tells. Null, after logging, when that is gone or another's now. */
async function keyOf(context: SweepContext, { workspaceId, searchId }: OwnSearch, charged: boolean): Promise<string | null> {
  const key = await mapKeyOf(context, workspaceId);
  if (typeof key !== 'string' && key.source === (charged ? 'app' : 'workspace')) return single(Object.values(key.credentials));
  context.logger.warn({ workspaceId, searchId, charged, source: typeof key === 'string' ? key : key.source }, 'Map search stopped: the key it was begun on is gone');
  return null;
}

/** The run a job is for with what it needs, or null when it has no key to go on with. Throws a RunOver when it is no longer that run's turn. */
async function runOf(context: SweepContext, payload: RunPayload): Promise<Run | null> {
  const { db, logger, endpoint, signal } = context;
  const [search] = await db.select().from(mapSearches).where(and(eq(mapSearches.id, payload.searchId), eq(mapSearches.runId, payload.runId)));
  if (!search) throw new RunOver();
  const charged = search.holdId !== null;
  const apiKey = await keyOf(context, { workspaceId: search.workspaceId, searchId: search.id }, charged);
  return apiKey === null ? null : { context, maps: { logger, endpoint, apiKey, signal }, payload, search, charged };
}

/** Works on a run until it ends or its slice of time is over, and queues what is left of it. */
async function work(run: Run): Promise<void> {
  const { context, payload } = run;
  const { db, logger, clock } = context;
  const reached = await sweep(run);
  const now = clock();
  if (typeof reached === 'string') {
    await endRun({ db, logger, now }, payload, reached);
    return;
  }
  await record(run, { paid: 0, pages: 0, credits: 0 }, async tx => {
    await queueRun(tx, logger, { ...payload, boxes: reached }, now);
    return {};
  });
}

/** What a run that failed ends as. */
const outcomeOf = (err: unknown): MapOutcome => (err instanceof SearchStopped && err.keyRefused ? 'key-refused' : 'failed');

/**
 * Gets on with a run of a map search. It cuts the place into boxes with fewer businesses than Google lists at most, asks
 * for the ids alone, and pays only for pages of boxes with businesses not read lately. What it gets is kept page by page,
 * so a run that fails keeps and charges what it got. Throws, after ending the run, when it fails.
 */
export async function runMapSearch(context: SweepContext, job: unknown): Promise<void> {
  const { db, logger, clock } = context;
  const payload = runPayload.parse(job);
  const about = { searchId: payload.searchId, runId: payload.runId };
  try {
    const run = await runOf(context, payload);
    if (run === null) await endRun({ db, logger, now: clock() }, payload, 'key-refused');
    else await work(run);
  } catch (err) {
    if (err instanceof RunOver) {
      logger.info(about, 'Map search stopped: its run was ended or it was deleted meanwhile');
      return;
    }
    logger.error({ ...about, err }, 'Map search failed');
    await endRun({ db, logger, now: clock() }, payload, outcomeOf(err));
    throw err;
  }
}
