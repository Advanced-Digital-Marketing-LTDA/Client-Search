import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNotNull, isNull, lte, sql, type AnyColumn } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { MOST_LISTINGS, type LookOutcome } from '../../map.js';
import { holdCredits, lockCredits } from '../billing/credits.js';
import type { Books } from '../billing/desk.js';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { mapSearches, mapWatches } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';
import { enqueueJob } from '../jobs/queue.js';
import { DAY_MS } from '../search/window.js';
import type { Box } from './boxes.js';
import { searchName } from './leads.js';
import { dropWatch, end, isLost, isOwn, LOOK_CHARGE, PLACE_CREDITS, runKeyOf, withKey, type MapContext, type NotBegun, type OwnSearch } from './searches.js';

/** The job that gets on with a look for new listings. */
export const LOOK_JOB = 'map-look';
/** The credits it takes to read one business that was not on the map before. */
export const LISTING_CREDITS = 20;
/** How long after a look began the next one does. */
export const LOOK_EVERY_MS = DAY_MS;
/** The outcomes no other look would change. */
const FINAL: ReadonlySet<LookOutcome> = new Set(['too-large', 'no-place']);
/** The outcomes of a look that saw every business in its place. */
const WHOLE: ReadonlySet<LookOutcome> = new Set(['done', 'crowded']);

const MOST_TEXTS: ReadonlySet<string> = new Set(MOST_LISTINGS.map(String));

/** A box of a form, which is empty when it is not ticked. */
const ticked = z.string().transform(value => value !== '');

/** What the form that watches a search must hold: which one, how many businesses a day it may get at most, and whether it notifies and emails its user of new listings. */
export const watchForm = z.object({
  search: z.uuid('Pick a search from the list.'),
  most: z
    .string()
    .refine(most => MOST_TEXTS.has(most), 'Pick how many businesses a day to get.')
    .transform(Number),
  notify: ticked,
  email: ticked
});

/** What a user asks of a watch. */
export type WatchWish = Omit<z.output<typeof watchForm>, 'search'>;

type Watch = typeof mapWatches.$inferSelect;

/** One look of a watch. */
export interface LookId {
  searchId: string;
  lookId: string;
}

/** What a job of a look is told: the look, the most businesses it may get, which its credits are held for, how many looks at the map it took so far, which businesses it could not read, whether a spot held more than Google lists, and the boxes left to go through, or null before its place is found. */
export interface LookPayload extends LookId {
  most: number;
  passed: string[];
  lookups: number;
  crowded: boolean;
  boxes: Box[] | null;
}

/** Queues the next job of a look. It is tried once: a look that fails is over, and the next one goes on from there. */
export const queueLook = (tx: Queryable, logger: Logger, payload: LookPayload, runAt: Date) => enqueueJob(tx, logger, { kind: LOOK_JOB, payload: { ...payload }, runAt, maxAttempts: 1 });

/** The most credits the next look may take: the first only finds the place and what is there. */
const creditsAtMost = ({ since, most }: Pick<Watch, 'since' | 'most'>): number => (since === null ? PLACE_CREDITS : most * LISTING_CREDITS);

/** Begins the next look of a watch, with the credits it may take held. Returns whether the workspace has enough of them. The caller has locked its credits. */
async function begin(tx: Queryable, { logger, clock }: MapContext, watch: Pick<Watch, 'searchId' | 'workspaceId' | 'since' | 'most'>, charged: boolean): Promise<boolean> {
  const { searchId, workspaceId } = watch;
  const now = clock();
  const holdId = charged ? await holdCredits(tx, logger, { workspaceId, credits: creditsAtMost(watch), reason: LOOK_CHARGE.hold }, now) : null;
  if (charged && holdId === null) return false;
  const lookId = randomUUID();
  await tx.update(mapWatches).set({ lookId, progressedAt: now, holdId, calls: 0, taken: 0, added: 0, nextLookAt: new Date(now.getTime() + LOOK_EVERY_MS) }).where(eq(mapWatches.searchId, searchId));
  await queueLook(tx, logger, { searchId, lookId, most: watch.most, passed: [], lookups: 0, crowded: false, boxes: null }, now);
  logger.info({ workspaceId, searchId, first: watch.since === null }, 'Look for new listings begun');
  return true;
}

/** Rolls a transaction back: the workspace has too few credits. */
class TooFewCredits extends Error {}

/** When an alert of a watch was turned on, for the row that changes: it stays as it is while the alert is on, so nothing is left out. */
const sinceOn = (on: boolean, column: AnyColumn, now: Date) => (on ? sql`coalesce(${column}, ${now.toISOString()}::timestamptz)` : null);

/** What a user asks of a watch they have already, as its row takes it. */
const changesOf = ({ most, notify, email }: WatchWish, now: Date) => ({ most, notifySince: sinceOn(notify, mapWatches.notifySince, now), emailSince: sinceOn(email, mapWatches.emailSince, now) });

/** Changes a watch the workspace has already, which needs no key or credits. Returns whether it goes on looking, so nothing is left to do. */
async function changeWatch({ db, logger, clock }: MapContext, { workspaceId, searchId }: OwnSearch, wish: WatchWish): Promise<boolean> {
  const [changed] = await db.update(mapWatches).set(changesOf(wish, clock())).where(and(eq(mapWatches.searchId, searchId), eq(mapWatches.workspaceId, workspaceId))).returning({ nextLookAt: mapWatches.nextLookAt });
  if (changed) logger.info({ workspaceId, searchId, ...wish }, 'Watch of a map search changed');
  return changed !== undefined && changed.nextLookAt !== null;
}

/** Saves a watch and begins its first look. Returns false when its search was deleted meanwhile, and throws, which keeps nothing, when the workspace has too few credits. The caller has locked them. */
async function saveWatch(tx: Queryable, context: MapContext, own: OwnSearch, { charged, ...wish }: WatchWish & { charged: boolean }): Promise<boolean> {
  const { workspaceId, searchId } = own;
  const [saved] = await tx.select({ id: mapSearches.id }).from(mapSearches).where(isOwn(own)).for('no key update');
  if (!saved) return false;
  const { most, notify, email } = wish;
  const now = context.clock();
  const watch = single(
    await tx
      .insert(mapWatches)
      .values({ searchId, workspaceId, most, createdAt: now, notifySince: notify ? now : null, emailSince: email ? now : null })
      .onConflictDoUpdate({ target: mapWatches.searchId, set: changesOf(wish, now) })
      .returning()
  );
  // Only a new watch, or one whose last look was its last, has no next look.
  const isNew = watch.nextLookAt === null;
  if (isNew && !(await begin(tx, context, watch, charged))) throw new TooFewCredits();
  context.logger.info({ workspaceId, searchId, most, notify, email, isNew }, 'Map search watched');
  return true;
}

/** Watches the place of a saved search from now on, or changes how it alerts and how many businesses a day it may get from its next look on. Says what it looks for, or tells why it does not. */
export async function watchSearch(context: MapContext, own: OwnSearch, wish: WatchWish): Promise<{ kind: string; place: string } | 'missing' | NotBegun> {
  const { db, logger } = context;
  const { workspaceId, searchId } = own;
  const [search] = await db.select({ kind: mapSearches.kind, place: mapSearches.place }).from(mapSearches).where(isOwn(own));
  if (!search) return 'missing';
  if (await changeWatch(context, own, wish)) return search;
  try {
    return await withKey(context, workspaceId, await runKeyOf(context, workspaceId, 'google'), async (tx, charged) => ((await saveWatch(tx, context, own, { ...wish, charged })) ? search : 'missing'));
  } catch (err) {
    if (!(err instanceof TooFewCredits)) throw err;
    logger.info({ workspaceId, searchId }, 'Map search not watched: the workspace has too few credits');
    return 'no-credits';
  }
}

/** Stops watching the place of a search. What it found stays. Returns whether the workspace watched it. */
export async function unwatchSearch(context: MapContext, own: Omit<OwnSearch, 'source'>): Promise<boolean> {
  const { db, logger } = context;
  return db.transaction(async tx => {
    await lockCredits(tx, own.workspaceId);
    const watched = await dropWatch(tx, context, own);
    logger.info({ ...own, watched }, 'End of a watch asked for');
    return watched;
  });
}

/** Begins the next look of a watch that is due, or notes why it cannot. */
async function beginDue(context: MapContext, { searchId, workspaceId }: Pick<Watch, 'searchId' | 'workspaceId'>): Promise<void> {
  const { db, logger, clock } = context;
  const isDue = and(eq(mapWatches.searchId, searchId), isNull(mapWatches.lookId), lte(mapWatches.nextLookAt, clock()));
  const skip = async (tx: Queryable, outcome: LookOutcome) => {
    const now = clock();
    const put = await tx.update(mapWatches).set({ outcome, lookedAt: now, calls: 0, taken: 0, added: 0, nextLookAt: new Date(now.getTime() + LOOK_EVERY_MS) }).where(isDue).returning({ searchId: mapWatches.searchId });
    if (put.length > 0) logger.warn({ workspaceId, searchId, outcome }, 'Look for new listings put off by a day');
  };
  const begun = await withKey(context, workspaceId, await runKeyOf(context, workspaceId, 'google'), async (tx, charged) => {
    // Read again once its turn has come, since it may have begun or been stopped meanwhile.
    const [watch] = await tx.select().from(mapWatches).where(isDue).for('update');
    if (watch && !(await begin(tx, context, watch, charged))) await skip(tx, 'no-credits');
  });
  if (typeof begun === 'string') await skip(db, 'key-refused');
}

/** Begins the looks for new listings that are due. The worker runs it. */
export async function dispatchLooks(context: MapContext, signal: AbortSignal): Promise<void> {
  const { db, logger, clock } = context;
  const due = await db.select({ searchId: mapWatches.searchId, workspaceId: mapWatches.workspaceId }).from(mapWatches).where(and(isNull(mapWatches.lookId), lte(mapWatches.nextLookAt, clock()))).orderBy(mapWatches.nextLookAt);
  await eachAlone(logger, 'begin a look for new listings', due, signal, watch => beginDue(context, watch));
}

/** Ends a look, unless it is over already, and charges what it took. Returns whether it did. */
export function endLook(books: Books, { searchId, lookId }: LookId, outcome: LookOutcome): Promise<boolean> {
  const { now } = books;
  const rows = (tx: Queryable) => tx.select().from(mapWatches).where(and(eq(mapWatches.searchId, searchId), eq(mapWatches.lookId, lookId)));
  return end(books, {
    name: 'Look for new listings',
    about: { searchId, lookId, outcome },
    detailsOf: () => ({}),
    read: rows,
    lock: tx => rows(tx).for('update'),
    chargeOf: () => LOOK_CHARGE,
    close: (tx, { since }) => {
      const whole = since ?? (WHOLE.has(outcome) ? now : null);
      return tx.update(mapWatches).set({ lookId: null, progressedAt: null, holdId: null, outcome, lookedAt: now, since: whole, ...(FINAL.has(outcome) && { nextLookAt: null }) }).where(eq(mapWatches.searchId, searchId));
    }
  });
}

/** Ends the looks that were lost with their server, which have no job left to go on with. The worker runs it. */
export async function dropLostLooks(books: Books, signal: AbortSignal): Promise<void> {
  const { db, logger, now } = books;
  const lost = await db.select({ searchId: mapWatches.searchId, lookId: mapWatches.lookId }).from(mapWatches).where(and(isNotNull(mapWatches.lookId), isLost({ kinds: [LOOK_JOB], field: 'lookId', id: mapWatches.lookId, progressedAt: mapWatches.progressedAt }, now)));
  await eachAlone(logger, 'end a lost look for new listings', lost, signal, async ({ searchId, lookId }) => {
    if (lookId !== null && (await endLook(books, { searchId, lookId }, 'lost'))) logger.warn({ searchId, lookId }, 'A look for new listings was lost with its server; what it did not use is given back');
  });
}

/** A workspace's searches on Google Maps, the newest first, each with how its watch stands, or null when its place is not watched. */
export async function watchesOf(db: Queryable, logger: Logger, workspaceId: string) {
  const { most, since, outcome, lookedAt, nextLookAt, lookId, taken, added, notifySince, emailSince } = mapWatches;
  const rows = await db
    .select({ id: mapSearches.id, kind: mapSearches.kind, place: mapSearches.place, watch: { most, since, outcome, lookedAt, nextLookAt, lookId, taken, added, notifySince, emailSince } })
    .from(mapSearches)
    .leftJoin(mapWatches, eq(mapWatches.searchId, mapSearches.id))
    .where(and(eq(mapSearches.workspaceId, workspaceId), eq(mapSearches.source, 'google')))
    .orderBy(desc(mapSearches.createdAt), desc(mapSearches.id));
  logger.debug({ workspaceId, searches: rows.length, watched: rows.filter(({ watch }) => watch !== null).length }, 'Watched map searches read');
  return rows.map(({ id, watch, ...search }) => {
    if (watch === null) return { id, name: searchName(search), watch };
    const { lookId: look, notifySince: notify, emailSince: email, ...stands } = watch;
    return { id, name: searchName(search), watch: { ...stands, looking: look !== null, notify: notify !== null, email: email !== null } };
  });
}
