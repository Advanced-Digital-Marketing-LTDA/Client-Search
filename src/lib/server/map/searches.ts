import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Logger } from 'pino';
import { z } from 'zod';
import { countryName } from '../../countries.js';
import { MOST_BUSINESSES, type MapOutcome, type SearchSource } from '../../map.js';
import { holdCredits, INSTAGRAM_HOLD, lockCredits, LOOK_HOLD, MAP_HOLD, OPENINGS_HOLD, releaseHeld, type SingleHold } from '../billing/credits.js';
import type { Books } from '../billing/desk.js';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { creditEntries, jobs, mapSearches, mapWatches } from '../db/schema.js';
import { formLine } from '../form-line.js';
import { eachAlone } from '../jobs/each-alone.js';
import { enqueueJob } from '../jobs/queue.js';
import { resolveProviderKey, UnreadableKey, type KeySettings, type ResolvedKey } from '../providers/keys.js';
import { PROVIDERS, type KeySource, type ProviderId } from '../providers/registry.js';
import type { UsedProvider } from '../search/adapter.js';
import { PAGE_SIZE as RESULTS_PAGE_SIZE } from '../search/providers/prismcrawl.js';
import { PAGE_SIZE } from './google.js';
import type { Box } from './boxes.js';

/** The job that gets on with a map search. */
export const MAP_JOB = 'map-search';
/** The reason of the charge for a run of a map search. */
export const MAP_REASON = 'map search';
/** The credits a run takes to find its place on the map, and those each page of up to `PAGE_SIZE` businesses takes. */
export const PLACE_CREDITS = 5;
export const PAGE_CREDITS = 35;
/** The job that runs a search of Instagram. */
export const INSTAGRAM_JOB = 'instagram-search';
/** The reason of the charge for a run of a search of Instagram. */
export const INSTAGRAM_REASON = 'instagram search';
/** The job that runs a search for job openings, and the reason of its charge. */
export const OPENINGS_JOB = 'openings-search';
export const OPENINGS_REASON = 'job search';
/** The hold and the charge of a look for new listings. */
export const LOOK_CHARGE = { hold: LOOK_HOLD, reason: 'new listings' } as const;
/** The credits each page of up to `RESULTS_PAGE_SIZE` results takes on Instagram, and each page of job openings. */
export const RESULTS_CREDITS = 1;
/** How long after a run last got on it was lost with its server. It is past the longest a job may take. */
export const LOST_MS = 15 * 60_000;

/** How many paid pages a run may get, given how many businesses at most. */
export const pagesAtMost = (most: number): number => Math.ceil(most / PAGE_SIZE);
/** The most credits a run on the map may take. */
export const creditsAtMost = (most: number): number => PLACE_CREDITS + pagesAtMost(most) * PAGE_CREDITS;

/** The most credits a run that reads Google's results may take, given how many of them at most. */
const resultsCreditsAtMost = (most: number): number => Math.ceil(most / RESULTS_PAGE_SIZE) * RESULTS_CREDITS;

/** What a run on a source needs. */
interface RunKind {
  job: string;
  /** Whose keys it runs on. The first is the one that finds businesses. */
  providers: readonly ['googlemaps' | 'prismcrawl', ...ProviderId[]];
  /** What its calls are counted as on the usage page. */
  usedAs: UsedProvider;
  hold: SingleHold;
  /** The reason of its charge. */
  reason: string;
  creditsAtMost: (most: number) => number;
  /** What its first job is told besides its run. */
  start: Record<string, unknown>;
}
export const RUN_KINDS: Record<SearchSource, RunKind> = {
  google: { job: MAP_JOB, providers: ['googlemaps'], usedAs: 'googlemaps', hold: MAP_HOLD, reason: MAP_REASON, creditsAtMost, start: { lookups: 0, crowded: false, boxes: null } },
  instagram: { job: INSTAGRAM_JOB, providers: ['prismcrawl', 'anthropic'], usedAs: 'prismcrawl', hold: INSTAGRAM_HOLD, reason: INSTAGRAM_REASON, creditsAtMost: resultsCreditsAtMost, start: {} },
  jobs: { job: OPENINGS_JOB, providers: ['prismcrawl', 'anthropic'], usedAs: 'openings', hold: OPENINGS_HOLD, reason: OPENINGS_REASON, creditsAtMost: resultsCreditsAtMost, start: {} }
};

const MOST_TEXTS: ReadonlySet<string> = new Set(MOST_BUSINESSES.map(String));

/** What the form that makes a map search must hold. */
export const mapSearchForm = z.object({
  kind: formLine('Type a kind of business, such as plumbers.', 100),
  place: formLine('Type a place, such as Austin, TX.', 100),
  most: z
    .string()
    .refine(most => MOST_TEXTS.has(most), 'Pick how many businesses to get.')
    .transform(Number)
});
export type NewMapSearch = z.output<typeof mapSearchForm>;

export interface MapContext {
  db: Queryable;
  logger: Logger;
  keys: KeySettings;
  clock: () => Date;
}

/** A workspace's map search, as a page names it. */
export interface OwnSearch {
  workspaceId: string;
  source: SearchSource;
  searchId: string;
}
type MapSearch = typeof mapSearches.$inferSelect;

/** A run of a search. */
export interface RunId {
  searchId: string;
  runId: string;
}

/** What a job of a run on the map is told: the run, how many looks at the map it took so far, whether a spot held more businesses than Google lists, and the boxes left to go through, or null before its place is found. */
export interface RunPayload extends RunId {
  lookups: number;
  crowded: boolean;
  boxes: Box[] | null;
}

export const isOwn = ({ workspaceId, source, searchId }: OwnSearch) => and(eq(mapSearches.workspaceId, workspaceId), eq(mapSearches.source, source), eq(mapSearches.id, searchId));

/** Queues the next job of a run. It is tried once: a run that fails is over, and its user can run the search again. */
export const queueRun = (tx: Queryable, logger: Logger, { source, payload, runAt }: { source: SearchSource; payload: RunId; runAt: Date }) => enqueueJob(tx, logger, { kind: RUN_KINDS[source].job, payload: { ...payload }, runAt, maxAttempts: 1 });

type NoKey = 'no-key' | 'unreadable-key';
/** Why a run was not begun for want of a key or credits. */
export type NotBegun = NoKey | 'no-credits';

/** A key a workspace's runs use, or why there is none: it has none, or, after logging, it cannot be read. */
export async function keyOf({ db, logger, keys }: MapContext, workspaceId: string, provider: ProviderId): Promise<ResolvedKey | NoKey> {
  try {
    return (await resolveProviderKey(db, logger, keys, workspaceId, provider)) ?? 'no-key';
  } catch (err) {
    if (!(err instanceof UnreadableKey)) throw err;
    logger.error({ workspaceId, err }, `The ${PROVIDERS[provider].name} key of a workspace cannot be read`);
    return 'unreadable-key';
  }
}

/** Whose keys a workspace's searches on a source run on, with the key that finds businesses, or why one of the keys is not there. */
export async function runKeyOf(context: MapContext, workspaceId: string, source: SearchSource): Promise<{ source: KeySource; apiKey: string } | NoKey> {
  const keys = await Promise.all(RUN_KINDS[source].providers.map(provider => keyOf(context, workspaceId, provider)));
  const why = keys.find(key => typeof key === 'string');
  if (why !== undefined) return why;
  // A plan has every one of these keys from the same place.
  const first = keys[0] as ResolvedKey;
  return { source: first.source, apiKey: single(Object.values(first.credentials)) };
}

/** Does `work` in one transaction, with the workspace's credits locked, told whether a run on this key takes credits: it does on the app's. Tells why instead when there is no key. */
export async function withKey<T>({ db }: MapContext, workspaceId: string, key: { source: KeySource } | NoKey, work: (tx: Queryable, charged: boolean) => Promise<T>): Promise<T | NoKey> {
  if (typeof key === 'string') return key;
  return db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    return work(tx, key.source === 'app');
  });
}

/** What a search's row holds once a run of it has begun, with the credits it may take held; null when the workspace has too few. The caller has locked its credits. */
async function begin(tx: Queryable, { logger, clock }: MapContext, { workspaceId, source, most, charged }: { workspaceId: string; source: SearchSource; most: number; charged: boolean }) {
  const now = clock();
  const holdId = charged ? await holdCredits(tx, logger, { workspaceId, credits: RUN_KINDS[source].creditsAtMost(most), reason: RUN_KINDS[source].hold }, now) : null;
  return charged && holdId === null ? null : { runId: randomUUID(), progressedAt: now, holdId, calls: 0, taken: 0, added: 0 };
}

/** Does `work` in one transaction, with the workspace's credits locked and a `start` that begins a run on a source of so many businesses at most. Tells why instead when it lacks a key for one. */
const withStart = async <T>(context: MapContext, workspaceId: string, source: SearchSource, work: (tx: Queryable, start: (most: number) => ReturnType<typeof begin>) => Promise<T>): Promise<T | NoKey> =>
  withKey(context, workspaceId, await runKeyOf(context, workspaceId, source), (tx, charged) => work(tx, most => begin(tx, context, { workspaceId, source, most, charged })));

/** What a search looks for, and where. */
type NewSearch = Pick<typeof mapSearches.$inferInsert, 'source' | 'kind' | 'place' | 'most' | 'words' | 'country' | 'businessTypes'>;

/** Saves a map search and begins its first run, or tells why it saved none. */
export const addMapSearch = (context: MapContext, workspaceId: string, search: NewMapSearch) => addSearch(context, workspaceId, { source: 'google', ...search });

/** Saves a search and begins its first run, or tells why it saved none. */
export async function addSearch(context: MapContext, workspaceId: string, search: NewSearch): Promise<{ id: string } | NotBegun> {
  const { logger } = context;
  const { source, most } = search;
  return withStart(context, workspaceId, source, async (tx, start) => {
    const run = await start(most);
    if (run === null) return 'no-credits';
    const { id } = single(await tx.insert(mapSearches).values({ workspaceId, ...search, ...run, createdAt: run.progressedAt }).returning({ id: mapSearches.id }));
    await queueRun(tx, logger, { source, payload: { searchId: id, runId: run.runId, ...RUN_KINDS[source].start }, runAt: run.progressedAt });
    logger.info({ workspaceId, searchId: id, source, most }, 'Business search saved, and its first run begun');
    return { id };
  });
}

/** Where a search looks, as its user reads it: job searches made while they still took a place look in its whole country too. */
const placeOf = ({ source, place, country }: Pick<MapSearch, 'source' | 'place' | 'country'>): string => (source === 'jobs' ? countryName(country!) : place);

/** Begins another run of a map search and says what it looks for, or tells why it does not. */
export async function runAgain(context: MapContext, own: OwnSearch): Promise<{ kind: string; place: string } | 'missing' | 'busy' | NotBegun> {
  const { db, logger } = context;
  const { workspaceId, source, searchId } = own;
  const [saved] = await db.select({ id: mapSearches.id }).from(mapSearches).where(isOwn(own));
  if (!saved) return 'missing';
  return withStart(context, workspaceId, source, async (tx, start) => {
    const [search] = await tx.select({ kind: mapSearches.kind, place: mapSearches.place, country: mapSearches.country, most: mapSearches.most, runId: mapSearches.runId }).from(mapSearches).where(isOwn(own)).for('update');
    if (!search) return 'missing';
    if (search.runId !== null) return 'busy';
    const run = await start(search.most);
    if (run === null) return 'no-credits';
    await tx.update(mapSearches).set(run).where(isOwn(own));
    await queueRun(tx, logger, { source, payload: { searchId, runId: run.runId, ...RUN_KINDS[source].start }, runAt: run.progressedAt });
    logger.info({ workspaceId, searchId, source }, 'Business search begun again');
    return { kind: search.kind, place: placeOf({ source, ...search }) };
  });
}

/** Charges what a run took, for the reason of its kind, in place of the credits held for it. The caller has locked the workspace's credits. */
export async function settle(tx: Queryable, { workspaceId, holdId, taken }: Pick<MapSearch, 'workspaceId' | 'holdId' | 'taken'>, { hold, reason }: Pick<RunKind, 'hold' | 'reason'>, now: Date): Promise<void> {
  if (holdId === null) return;
  await releaseHeld(tx, hold, eq(creditEntries.id, holdId));
  if (taken > 0) await tx.insert(creditEntries).values({ workspaceId, amount: -taken, reason, createdAt: now });
}

/** Which runs are lost with their server: they did not get on for `LOST_MS`, and no job of these kinds is left to go on with them, told by the `field` of its payload. */
export const isLost = ({ kinds, field, id, progressedAt }: { kinds: readonly string[]; field: string; id: AnyPgColumn; progressedAt: AnyPgColumn }, now: Date) =>
  and(lte(progressedAt, new Date(now.getTime() - LOST_MS)), sql`not exists (select 1 from ${jobs} where ${inArray(jobs.kind, [...kinds])} and ${jobs.status} in ('queued', 'running') and ${jobs.payload}->>${field} = ${id}::text)`);

/** How a run or a look is ended. */
interface Ending<Row> {
  /** What the log calls it and tells of it. */
  name: string;
  about: object;
  /** What else the log tells of a row that was ended. */
  detailsOf: (row: Row) => object;
  /** Its row, or none when it is over. */
  read: (tx: Queryable) => PromiseLike<Row[]>;
  lock: (tx: Queryable) => PromiseLike<Row[]>;
  chargeOf: (row: Row) => Pick<RunKind, 'hold' | 'reason'>;
  close: (tx: Queryable, row: Row) => PromiseLike<unknown>;
}

/** Ends a run or a look, unless it is over already, and charges what it took. Returns whether it did. */
export function end<Row extends Pick<MapSearch, 'workspaceId' | 'holdId' | 'calls' | 'taken' | 'added'>>({ db, logger, now }: Books, { name, about, detailsOf, read, lock, chargeOf, close }: Ending<Row>): Promise<boolean> {
  return db.transaction(async tx => {
    const [found] = await read(tx);
    if (found) await lockCredits(tx, found.workspaceId);
    // Read again once its turn has come, since it may have ended or taken more meanwhile.
    const [row] = await lock(tx);
    if (!row) {
      logger.info(about, `${name} not ended: it is over already`);
      return false;
    }
    await settle(tx, row, chargeOf(row), now);
    await close(tx, row);
    const { workspaceId, calls, taken, added } = row;
    logger.info({ ...about, ...detailsOf(row), workspaceId, calls, taken, added }, `${name} ended`);
    return true;
  });
}

/** Ends a run of a map search, unless it is over already, and charges what it took. Returns whether it did. */
export function endRun(books: Books, { searchId, runId }: RunId, outcome: MapOutcome): Promise<boolean> {
  const rows = (tx: Queryable) => tx.select().from(mapSearches).where(and(eq(mapSearches.id, searchId), eq(mapSearches.runId, runId)));
  return end(books, {
    name: 'Business search run',
    about: { searchId, runId, outcome },
    detailsOf: ({ source }) => ({ source }),
    read: rows,
    lock: tx => rows(tx).for('update'),
    chargeOf: ({ source }) => RUN_KINDS[source],
    close: tx => tx.update(mapSearches).set({ runId: null, progressedAt: null, holdId: null, outcome, ranAt: books.now }).where(eq(mapSearches.id, searchId))
  });
}

/** Stops watching the place of a search, and charges what a look that goes on took. The caller has locked the workspace's credits. Returns whether it was watched. */
export async function dropWatch(tx: Queryable, { logger, clock }: Pick<MapContext, 'logger' | 'clock'>, { workspaceId, searchId }: Omit<OwnSearch, 'source'>): Promise<boolean> {
  const [watch] = await tx.delete(mapWatches).where(and(eq(mapWatches.searchId, searchId), eq(mapWatches.workspaceId, workspaceId))).returning();
  if (!watch) return false;
  await settle(tx, watch, LOOK_CHARGE, clock());
  const { lookId, calls, taken, added } = watch;
  logger.info({ workspaceId, searchId, lookId, calls, taken, added }, 'Map search no longer watched');
  return true;
}

/** Deletes a map search. Its businesses stay. One that runs stops, and what it took is charged. Returns whether the workspace had it. */
export async function deleteMapSearch(context: MapContext, own: OwnSearch): Promise<boolean> {
  const { db, logger, clock } = context;
  return db.transaction(async tx => {
    await lockCredits(tx, own.workspaceId);
    const [saved] = await tx.select({ id: mapSearches.id }).from(mapSearches).where(isOwn(own));
    if (saved) await dropWatch(tx, context, own);
    const [search] = await tx.delete(mapSearches).where(isOwn(own)).returning();
    if (search) await settle(tx, search, RUN_KINDS[search.source], clock());
    logger.info({ ...own, deleted: search !== undefined }, 'Business search deletion asked for');
    return search !== undefined;
  });
}

/** Ends the runs that were lost with their server, which have no job left to go on with. The worker runs it. */
export async function dropLostMapRuns(books: Books, signal: AbortSignal): Promise<void> {
  const { db, logger, now } = books;
  const lost = await db.select({ searchId: mapSearches.id, runId: sql<string>`${mapSearches.runId}` }).from(mapSearches).where(isLost({ kinds: Object.values(RUN_KINDS).map(({ job }) => job), field: 'runId', id: mapSearches.runId, progressedAt: mapSearches.progressedAt }, now));
  await eachAlone(logger, 'end a lost map search', lost, signal, async run => {
    if (await endRun(books, run, 'lost')) logger.warn({ ...run }, 'A business search was lost with its server; what it did not use is given back');
  });
}

/** A workspace's searches on a source, the newest first. */
export async function mapSearchesOf(db: Queryable, logger: Logger, workspaceId: string, source: SearchSource) {
  const { id, kind, place, words, country, businessTypes, area, most, calls, taken, added, outcome, ranAt } = mapSearches;
  const rows = await db
    .select({ id, kind, place, words, country, businessTypes, area, most, calls, taken, added, outcome, ranAt, running: sql<boolean>`${mapSearches.runId} is not null` })
    .from(mapSearches)
    .where(and(eq(mapSearches.workspaceId, workspaceId), eq(mapSearches.source, source)))
    .orderBy(desc(mapSearches.createdAt), desc(id));
  logger.debug({ workspaceId, source, searches: rows.length }, 'Business searches read');
  return rows.map(row => ({ ...row, place: placeOf({ source, ...row }) }));
}
