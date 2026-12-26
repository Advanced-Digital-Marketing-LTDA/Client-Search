import { randomUUID } from 'node:crypto';
import { and, desc, eq, lte, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { MOST_BUSINESSES, type MapOutcome } from '../../map.js';
import { holdCredits, lockCredits, MAP_HOLD, releaseHeld } from '../billing/credits.js';
import type { Books } from '../billing/desk.js';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { creditEntries, jobs, mapSearches } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';
import { enqueueJob } from '../jobs/queue.js';
import { resolveProviderKey, UnreadableKey, type KeySettings, type ResolvedKey } from '../providers/keys.js';
import { PAGE_SIZE } from './google.js';
import type { Box } from './boxes.js';

/** The job that gets on with a map search. */
export const MAP_JOB = 'map-search';
/** The reason of the charge for a run of a map search. */
export const MAP_REASON = 'map search';
/** The credits a run takes to find its place on the map, and those each page of up to `PAGE_SIZE` businesses takes. */
export const PLACE_CREDITS = 5;
export const PAGE_CREDITS = 35;
/** How long after a run last got on it was lost with its server. It is past the longest a job may take. */
export const LOST_MS = 15 * 60_000;

/** How many paid pages a run may get, given how many businesses at most. */
export const pagesAtMost = (most: number): number => Math.ceil(most / PAGE_SIZE);
/** The most credits a run may take. */
export const creditsAtMost = (most: number): number => PLACE_CREDITS + pagesAtMost(most) * PAGE_CREDITS;

const words = (missing: string) => z.string().trim().min(1, missing).max(100, 'Use 100 characters or fewer.');
const MOST_TEXTS: ReadonlySet<string> = new Set(MOST_BUSINESSES.map(String));

/** What the form that makes a map search must hold. */
export const mapSearchForm = z.object({
  kind: words('Type a kind of business, such as plumbers.'),
  place: words('Type a place, such as Austin, TX.'),
  most: z
    .string()
    .refine(most => MOST_TEXTS.has(most), 'Pick how many businesses to get.')
    .transform(Number)
});
export type NewMapSearch = z.output<typeof mapSearchForm>;

export interface MapContext {
  db: Database;
  logger: Logger;
  keys: KeySettings;
  clock: () => Date;
}

/** A workspace's map search, as a page names it. */
export interface OwnSearch {
  workspaceId: string;
  searchId: string;
}
type MapSearch = typeof mapSearches.$inferSelect;

/** What a job of a run is told: the run, how many looks at the map it took so far, whether a spot held more businesses than Google lists, and the boxes left to go through, or null before its place is found. */
export interface RunPayload {
  searchId: string;
  runId: string;
  lookups: number;
  crowded: boolean;
  boxes: Box[] | null;
}

export const isOwn = ({ workspaceId, searchId }: OwnSearch) => and(eq(mapSearches.workspaceId, workspaceId), eq(mapSearches.id, searchId));

/** Queues the next job of a run. It is tried once: a run that fails is over, and its user can run the search again. */
export const queueRun = (tx: Queryable, logger: Logger, payload: RunPayload, runAt: Date) => enqueueJob(tx, logger, { kind: MAP_JOB, payload, runAt, maxAttempts: 1 });

type NoKey = 'no-key' | 'unreadable-key';
/** Why a run was not begun for want of a key or credits. */
export type NotBegun = NoKey | 'no-credits';

/** The key a workspace's map searches run on, or why there is none: it has none, or, after logging, it cannot be read. */
export async function mapKeyOf({ db, logger, keys }: MapContext, workspaceId: string): Promise<ResolvedKey | NoKey> {
  try {
    return (await resolveProviderKey(db, logger, keys, workspaceId, 'googlemaps')) ?? 'no-key';
  } catch (err) {
    if (!(err instanceof UnreadableKey)) throw err;
    logger.error({ workspaceId, err }, 'The Google Maps key of a workspace cannot be read');
    return 'unreadable-key';
  }
}

/** Whether a workspace's map searches take credits: they do on the app's key. Or why it has no key for them. */
async function takesCredits(context: MapContext, workspaceId: string): Promise<boolean | NoKey> {
  const key = await mapKeyOf(context, workspaceId);
  return typeof key === 'string' ? key : key.source === 'app';
}

/** What a search's row holds once a run of it has begun, with the credits it may take held; null when the workspace has too few. The caller has locked its credits. */
async function begin(tx: Queryable, { logger, clock }: MapContext, { workspaceId, most, charged }: { workspaceId: string; most: number; charged: boolean }) {
  const now = clock();
  const holdId = charged ? await holdCredits(tx, logger, { workspaceId, credits: creditsAtMost(most), reason: MAP_HOLD }, now) : null;
  return charged && holdId === null ? null : { runId: randomUUID(), progressedAt: now, holdId, calls: 0, taken: 0, added: 0 };
}

/** Does `work` in one transaction, with the workspace's credits locked and a `start` that begins a run of so many businesses at most. Tells why instead when it has no key for one. */
async function withStart<T>(context: MapContext, workspaceId: string, work: (tx: Queryable, start: (most: number) => ReturnType<typeof begin>) => Promise<T>): Promise<T | NoKey> {
  const charged = await takesCredits(context, workspaceId);
  if (typeof charged === 'string') return charged;
  return context.db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    return work(tx, most => begin(tx, context, { workspaceId, most, charged }));
  });
}

/** Saves a map search and begins its first run, or tells why it saved none. */
export async function addMapSearch(context: MapContext, workspaceId: string, search: NewMapSearch): Promise<{ id: string } | NotBegun> {
  const { logger } = context;
  return withStart(context, workspaceId, async (tx, start) => {
    const run = await start(search.most);
    if (run === null) return 'no-credits';
    const { id } = single(await tx.insert(mapSearches).values({ workspaceId, source: 'google', ...search, ...run, createdAt: run.progressedAt }).returning({ id: mapSearches.id }));
    await queueRun(tx, logger, { searchId: id, runId: run.runId, lookups: 0, crowded: false, boxes: null }, run.progressedAt);
    logger.info({ workspaceId, searchId: id, most: search.most }, 'Map search saved, and its first run begun');
    return { id };
  });
}

/** Begins another run of a map search and says what it looks for, or tells why it does not. */
export async function runAgain(context: MapContext, own: OwnSearch): Promise<{ kind: string; place: string } | 'missing' | 'busy' | NotBegun> {
  const { logger } = context;
  const { workspaceId, searchId } = own;
  return withStart(context, workspaceId, async (tx, start) => {
    const [search] = await tx.select({ kind: mapSearches.kind, place: mapSearches.place, most: mapSearches.most, runId: mapSearches.runId }).from(mapSearches).where(isOwn(own)).for('update');
    if (!search) return 'missing';
    if (search.runId !== null) return 'busy';
    const run = await start(search.most);
    if (run === null) return 'no-credits';
    await tx.update(mapSearches).set(run).where(isOwn(own));
    await queueRun(tx, logger, { searchId, runId: run.runId, lookups: 0, crowded: false, boxes: null }, run.progressedAt);
    logger.info({ workspaceId, searchId }, 'Map search begun again');
    return { kind: search.kind, place: search.place };
  });
}

/** Charges what a run took in place of the credits held for it. The caller has locked the workspace's credits. */
async function settle(tx: Queryable, { workspaceId, holdId, taken }: MapSearch, now: Date): Promise<void> {
  if (holdId === null) return;
  await releaseHeld(tx, MAP_HOLD, eq(creditEntries.id, holdId));
  if (taken > 0) await tx.insert(creditEntries).values({ workspaceId, amount: -taken, reason: MAP_REASON, createdAt: now });
}

/** Ends a run of a map search, unless it is over already, and charges what it took. Returns whether it did. */
export async function endRun({ db, logger, now }: Books, { searchId, runId }: { searchId: string; runId: string }, outcome: MapOutcome): Promise<boolean> {
  return db.transaction(async tx => {
    const isRun = and(eq(mapSearches.id, searchId), eq(mapSearches.runId, runId));
    const [found] = await tx.select({ workspaceId: mapSearches.workspaceId }).from(mapSearches).where(isRun);
    if (found) await lockCredits(tx, found.workspaceId);
    // Read again once its turn has come, since it may have ended or taken more meanwhile.
    const [search] = await tx.select().from(mapSearches).where(isRun).for('update');
    if (!search) {
      logger.info({ searchId, runId, outcome }, 'Map search run not ended: it is over already');
      return false;
    }
    await settle(tx, search, now);
    await tx.update(mapSearches).set({ runId: null, progressedAt: null, holdId: null, outcome, ranAt: now }).where(eq(mapSearches.id, searchId));
    const { workspaceId, calls, taken, added } = search;
    logger.info({ workspaceId, searchId, outcome, calls, taken, added }, 'Map search run ended');
    return true;
  });
}

/** Deletes a map search. Its businesses stay. One that runs stops, and what it took is charged. Returns whether the workspace had it. */
export async function deleteMapSearch({ db, logger, clock }: MapContext, own: OwnSearch): Promise<boolean> {
  return db.transaction(async tx => {
    await lockCredits(tx, own.workspaceId);
    const [search] = await tx.delete(mapSearches).where(isOwn(own)).returning();
    if (search) await settle(tx, search, clock());
    logger.info({ ...own, deleted: search !== undefined }, 'Map search deletion asked for');
    return search !== undefined;
  });
}

/** Ends the runs that were lost with their server, which have no job left to go on with. The worker runs it. */
export async function dropLostMapRuns(books: Books, signal: AbortSignal): Promise<void> {
  const { db, logger, now } = books;
  const lost = await db.select({ searchId: mapSearches.id, runId: sql<string>`${mapSearches.runId}` }).from(mapSearches).where(and(lte(mapSearches.progressedAt, new Date(now.getTime() - LOST_MS)), sql`not exists (select 1 from ${jobs} where ${jobs.kind} = ${MAP_JOB} and ${jobs.status} in ('queued', 'running') and ${jobs.payload}->>'runId' = ${mapSearches.runId}::text)`));
  await eachAlone(logger, 'end a lost map search', lost, signal, async run => {
    if (await endRun(books, run, 'lost')) logger.warn({ ...run }, 'A map search was lost with its server; what it did not use is given back');
  });
}

/** A workspace's map searches, the newest first. */
export async function mapSearchesOf(db: Queryable, logger: Logger, workspaceId: string) {
  const { id, kind, place, area, most, calls, taken, added, outcome, ranAt } = mapSearches;
  const rows = await db
    .select({ id, kind, place, area, most, calls, taken, added, outcome, ranAt, running: sql<boolean>`${mapSearches.runId} is not null` })
    .from(mapSearches)
    .where(eq(mapSearches.workspaceId, workspaceId))
    .orderBy(desc(mapSearches.createdAt), desc(id));
  logger.debug({ workspaceId, searches: rows.length }, 'Map searches read');
  return rows;
}
