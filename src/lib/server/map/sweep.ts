import { and, eq, gt, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { MapOutcome } from '../../map.js';
import type { Queryable } from '../db/client.js';
import { businesses, mapSearches } from '../db/schema.js';
import { DAY_MS } from '../search/window.js';
import { boxShape, canSplit, quarters, type Box } from './boxes.js';
import { businessPage, idPage, locate, type Business, type GoogleMaps, PAGE_SIZE } from './google.js';
import { endRun, PAGE_CREDITS, pagesAtMost, PLACE_CREDITS, queueRun, type MapContext, type RunPayload } from './searches.js';
import { give, inRun, newest, record, RunOver, storeBusinesses, type Run } from './runs.js';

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

/** A run on the map that goes on: what it works with and how far it got. */
interface MapRun extends Run {
  context: SweepContext;
  maps: GoogleMaps;
  payload: RunPayload;
}

/** Which of these businesses were read lately, by their ids at Google. */
async function knownAmong({ context: { db, clock } }: MapRun, sourceIds: readonly string[]): Promise<Map<string, string>> {
  const since = new Date(clock().getTime() - FRESH_MS);
  const rows = await db.select({ id: businesses.id, sourceId: businesses.sourceId }).from(businesses).where(and(eq(businesses.source, 'google'), inArray(businesses.sourceId, [...sourceIds]), gt(businesses.fetchedAt, since)));
  return new Map(rows.map(({ id, sourceId }) => [sourceId, id]));
}

/** What a page replaces of what was known of a business. */
const NEWEST = newest(['name', 'category', 'address', 'phone', 'website', 'websiteKind', 'rating', 'reviews', 'closed', 'fetchedAt']);
/** Stores the businesses of a page, in place of what was known of them, and returns their ids. */
const store = (tx: Queryable, found: readonly Business[], fetchedAt: Date) => storeBusinesses(tx, found.map(each => ({ ...each, source: 'google', fetchedAt })), NEWEST);

/** The ids of the businesses in a box, up to `MOST_IDS`. */
async function idsIn(run: MapRun, box: Box): Promise<string[]> {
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
async function pagesLeft({ context: { db }, payload: { searchId }, search: { most } }: MapRun): Promise<number> {
  const [search] = await db.select({ calls: mapSearches.calls }).from(mapSearches).where(eq(mapSearches.id, searchId));
  if (!search) throw new RunOver();
  return pagesAtMost(most) - search.calls;
}

/**
 * Gets the pages of a box until they held all of its unknown businesses, given the ids of all as Google listed them.
 * Returns false when the run may not get enough pages: having paid for none when that order tells so, or else, since
 * Google may list them in another order the next time, once it got the last it may.
 */
async function fetchUnknown(run: MapRun, box: Box, { ids, known }: { ids: readonly string[]; known: ReadonlyMap<string, string> }): Promise<boolean> {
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
async function sweepBox(run: MapRun, box: Box): Promise<Box[] | null> {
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
async function findPlace(run: MapRun): Promise<Box[] | null> {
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
async function sweepBoxes(run: MapRun, whole: readonly Box[], until: number): Promise<MapOutcome | Box[]> {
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
async function sweep(run: MapRun): Promise<MapOutcome | Box[]> {
  const until = run.context.clock().getTime() + SLICE_MS;
  const boxes = run.payload.boxes ?? (await findPlace(run));
  return boxes === null ? 'no-place' : sweepBoxes(run, boxes, until);
}

/** Works on a run until it ends or its slice of time is over, and queues what is left of it. */
async function work(run: MapRun): Promise<void> {
  const { context, payload } = run;
  const { db, logger, clock } = context;
  const reached = await sweep(run);
  const now = clock();
  if (typeof reached === 'string') {
    await endRun({ db, logger, now }, payload, reached);
    return;
  }
  await record(run, { paid: 0, pages: 0, credits: 0 }, async tx => {
    const next: RunPayload = { ...payload, boxes: reached };
    await queueRun(tx, logger, { source: 'google', payload: next, runAt: now });
    return {};
  });
}

/**
 * Gets on with a run of a map search. It cuts the place into boxes with fewer businesses than Google lists at most, asks
 * for the ids alone, and pays only for pages of boxes with businesses not read lately. What it gets is kept page by page,
 * so a run that fails keeps and charges what it got. Throws, after ending the run, when it fails.
 */
export async function runMapSearch(context: SweepContext, job: unknown): Promise<void> {
  const { logger, endpoint, signal } = context;
  const payload = runPayload.parse(job);
  await inRun(context, payload, async ({ apiKey, ...run }) => work({ ...run, context, payload, maps: { logger, endpoint, apiKey, signal } }));
}
