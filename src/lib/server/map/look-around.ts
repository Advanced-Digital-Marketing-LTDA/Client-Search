import { and, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { LookOutcome } from '../../map.js';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { mapSearches, mapSightings, mapWatches, workspaceBusinesses } from '../db/schema.js';
import { boxShape, canSplit, quarters, type Box } from './boxes.js';
import { businessOf, locate, type Business, type GoogleMaps } from './google.js';
import { count, keyRefused, type Tally } from './runs.js';
import { PLACE_CREDITS, runKeyOf } from './searches.js';
import { idsIn, knownAmong, MOST_IDS, SLICE_MS, store, walkBoxes, type Known, type SweepContext } from './sweep.js';
import { endLook, LISTING_CREDITS, queueLook, type LookPayload } from './watches.js';

/** The most reviews a business that was not on the map before may have to count as new: one with more was there, and Google Maps only did not list it. */
export const NEW_REVIEWS = 10;
/** The most businesses in a look that Google may fail to tell of. With that many, more is wrong than a business. */
const MOST_FAILED = 3;

const lookPayload: z.ZodType<LookPayload> = z.object({ searchId: z.uuid(), lookId: z.uuid(), most: z.int().positive(), passed: z.array(z.string()), lookups: z.int().nonnegative(), crowded: z.boolean(), boxes: z.array(boxShape).nullable() });

/** A look that goes on: what it works with and how far it got. */
interface Look {
  context: SweepContext;
  maps: GoogleMaps;
  payload: LookPayload;
  watch: typeof mapWatches.$inferSelect;
  search: Pick<typeof mapSearches.$inferSelect, 'kind' | 'place'>;
  /** When its slice of time is over, which leaves the rest to another job. */
  until: number;
}

/** A look is over: it was ended or its search no longer watched while it worked. */
class LookOver extends Error {}

/** What a step of a look took: how many calls Google bills, how many businesses it paid for, and the credits when they are charged. */
interface Took {
  paid: number;
  calls: number;
  credits: number;
}
const NOTHING: Took = { paid: 0, calls: 0, credits: 0 };

/** Adds what a step took to the look and does `keep` with it, in one go. Throws a LookOver, which keeps nothing, when the look is over. */
async function record({ context, payload: { searchId, lookId }, watch }: Look, took: Took, keep: (tx: Queryable) => Promise<{ added?: number; box?: Box }>): Promise<void> {
  const tally: Tally<{ box?: Box }> = {
    workspaceId: watch.workspaceId,
    provider: 'googlemaps',
    charged: watch.holdId !== null,
    columns: mapWatches,
    lock: tx => tx.select({ id: mapWatches.searchId }).from(mapWatches).where(and(eq(mapWatches.searchId, searchId), eq(mapWatches.lookId, lookId))).for('update'),
    put: (tx, set) => tx.update(mapWatches).set(set).where(eq(mapWatches.searchId, searchId)),
    Over: LookOver
  };
  watch.added += await count(context, tally, took, async tx => {
    const { added, ...kept } = await keep(tx);
    return { added, kept };
  });
  watch.calls += took.calls;
}

/** Notes that a watch saw these businesses. */
const sight = (tx: Queryable, searchId: string, sourceIds: readonly string[]) => tx.insert(mapSightings).values(sourceIds.map(sourceId => ({ searchId, sourceId }))).onConflictDoNothing();

/** Which of these businesses the watch never saw, without those the look passed over. */
async function unseenAmong({ context: { db }, payload: { searchId, passed } }: Look, sourceIds: readonly string[]): Promise<string[]> {
  const seen = await db.select({ sourceId: mapSightings.sourceId }).from(mapSightings).where(and(eq(mapSightings.searchId, searchId), inArray(mapSightings.sourceId, [...sourceIds])));
  const known = new Set([...passed, ...seen.map(({ sourceId }) => sourceId)]);
  return sourceIds.filter(id => !known.has(id));
}

/** Puts a business on the workspace's list unless it is closed, as a new listing when it is one. Returns how many new listings that made. */
async function give(tx: Queryable, { context: { clock }, payload: { searchId }, watch: { workspaceId } }: Look, { id: businessId, reviews, closed }: Known): Promise<number> {
  if (closed) return 0;
  const listedAt = reviews <= NEW_REVIEWS ? clock() : null;
  // One that another watch listed as new already stays as it is, and gives no row.
  const [put] = await tx
    .insert(workspaceBusinesses)
    .values({ workspaceId, businessId, searchId, createdAt: clock(), listedAt })
    .onConflictDoUpdate({ target: [workspaceBusinesses.workspaceId, workspaceBusinesses.businessId], set: { listedAt }, setWhere: isNull(workspaceBusinesses.listedAt) })
    .returning({ listedAt: workspaceBusinesses.listedAt });
  return put?.listedAt ? 1 : 0;
}

/** Notes that Google failed to tell of a business, and goes on. Throws once too many failed. */
function passOver({ context: { logger }, payload: { searchId, passed } }: Look, id: string, err: unknown): void {
  passed.push(id);
  if (passed.length >= MOST_FAILED) throw err;
  logger.error({ searchId, id, err }, 'A business was passed over: Google Maps failed to tell of it');
}

/** What Google tells of a business, or null, after logging, when it fails to. Throws when its key is refused, the look has to stop or too many failed. */
async function ask(look: Look, id: string): Promise<Business | 'gone' | 'unreadable' | null> {
  try {
    return await businessOf(look.maps, id);
  } catch (err) {
    if (look.context.signal.aborted || keyRefused(err)) throw err;
    passOver(look, id, err);
    return null;
  }
}

/** What it takes to have read a business: a call that told of none that fits is paid for, but not by the workspace. */
const tookFor = (found: Business | 'gone' | 'unreadable'): Took => (found === 'gone' ? NOTHING : { paid: 1, calls: 1, credits: found === 'unreadable' ? 0 : LISTING_CREDITS });

/** Reads a business the watch never saw, and keeps it. One that Google fails to tell of stays unseen, for the next look. One whose answer does not fit failed too, but counts as seen: another look would only pay for the same. */
async function read(look: Look, id: string): Promise<void> {
  const found = await ask(look, id);
  if (found === null) return;
  await record(look, tookFor(found), async tx => {
    // Google may answer with another id than it was asked for, once a business has a new one.
    await sight(tx, look.payload.searchId, typeof found === 'string' ? [id] : [id, found.sourceId]);
    if (typeof found === 'string') return {};
    return { added: await give(tx, look, { ...found, id: single(await store(tx, [found], look.context.clock())) }) };
  });
  if (found === 'unreadable') passOver(look, id, new Error('What Google Maps told of a business does not fit its documented shape'));
}

/** Whether a look got as many businesses as it may: it read that many, or listed them. */
const isFull = ({ payload: { most }, watch: { calls, added } }: Look): boolean => Math.max(calls, added) >= most;

/** How far a look came with some businesses: through all, or until it got as many as it may, or until its slice of time was over. */
type Reach = 'all' | 'full' | 'late';

/** Does `keep` with one after the other, with at least one in each slice of time. */
async function untilFull<T>(look: Look, all: readonly T[], keep: (each: T) => Promise<void>): Promise<Reach> {
  for (const [at, each] of all.entries()) {
    if (isFull(look)) return 'full';
    if (at > 0 && look.context.clock().getTime() >= look.until) return 'late';
    await keep(each);
  }
  return 'all';
}

/** Keeps the businesses the watch never saw: those that were read lately as they are, and the others once it read them. */
async function take(look: Look, unseen: readonly string[]): Promise<Reach> {
  const { payload: { searchId } } = look;
  const known = await knownAmong(look.context, unseen);
  const tookKnown = await untilFull(look, [...known], ([id, business]) =>
    record(look, NOTHING, async tx => {
      await sight(tx, searchId, [id]);
      return { added: await give(tx, look, business) };
    })
  );
  if (tookKnown !== 'all') return tookKnown;
  return untilFull(look, unseen.filter(id => !known.has(id)), id => read(look, id));
}

/** The boxes to go through in place of one the look came this far in, or null when it may get no more. */
function left(box: Box, reach: Reach): Box[] | null {
  if (reach === 'full') return null;
  // What the look kept is seen now, so the same box holds only the rest.
  return reach === 'late' ? [box] : [];
}

/** Goes through one box: cuts it when it may hold more than Google lists, or else reads the businesses in it that the watch never saw. Returns the boxes to go through in its place, or null when the look may get no more. */
async function lookIn(look: Look, box: Box): Promise<Box[] | null> {
  const { context: { logger }, payload, watch, search: { kind } } = look;
  const { searchId } = payload;
  const ids = await idsIn(look.maps, payload, { kind, box, soon: true });
  const isCrowded = ids.length >= MOST_IDS;
  if (isCrowded && canSplit(box)) return quarters(box);
  const unseen = await unseenAmong(look, ids);
  logger.debug({ searchId, found: ids.length, unseen: unseen.length }, 'Part of a watched place gone through');
  if (isCrowded) {
    // Google picks which of them it lists, so one it lists for the first time need not be new.
    logger.warn({ searchId }, 'More businesses in one spot than Google Maps lists: no new listings are looked for there');
    payload.crowded = true;
  }
  if (unseen.length === 0) return [];
  if (isCrowded || watch.since === null) {
    await record(look, NOTHING, async tx => {
      await sight(tx, searchId, unseen);
      return {};
    });
    return [];
  }
  return left(box, await take(look, unseen));
}

/** The look's place on the map, as the one box to go through, or null when there is none by its name. It is looked up once. */
async function placeOf(look: Look): Promise<Box[] | null> {
  if (look.watch.box !== null) return [look.watch.box];
  const place = await locate(look.maps, look.search.place);
  if (place === 'unknown') return null;
  if (place === 'business') {
    await record(look, { ...NOTHING, paid: 1 }, async () => ({}));
    return null;
  }
  await record(look, { paid: 1, calls: 0, credits: PLACE_CREDITS }, async () => ({ box: place.box }));
  return [place.box];
}

/** How a look ended that went on past businesses Google failed to tell of. */
const outcomeOf = ({ payload: { passed } }: Look, reached: LookOutcome): LookOutcome => (passed.length > 0 && reached !== 'too-large' ? 'failed' : reached);

/** Works on a look until it ends, which gives its outcome, or its slice of time is over, which gives the boxes left. */
async function goThrough(look: Look): Promise<LookOutcome | Box[]> {
  const { payload, until, context: { clock } } = look;
  const boxes = payload.boxes ?? (await placeOf(look));
  return boxes === null ? 'no-place' : walkBoxes({ walk: payload, clock, until }, boxes, box => lookIn(look, box));
}

/** The look a job is for, or null, after logging, when the key it was begun on is gone or another's now. Throws a LookOver when it is over. */
async function lookOf(context: SweepContext, payload: LookPayload): Promise<Look | null> {
  const { db, logger, endpoint, signal, clock } = context;
  const { searchId, lookId } = payload;
  const [row] = await db.select({ watch: mapWatches, kind: mapSearches.kind, place: mapSearches.place }).from(mapWatches).innerJoin(mapSearches, eq(mapSearches.id, mapWatches.searchId)).where(and(eq(mapWatches.searchId, searchId), eq(mapWatches.lookId, lookId)));
  if (!row) throw new LookOver();
  const { watch, ...search } = row;
  const key = await runKeyOf(context, watch.workspaceId, 'google');
  if (typeof key === 'string' || key.source !== (watch.holdId === null ? 'workspace' : 'app')) {
    logger.warn({ workspaceId: watch.workspaceId, searchId }, 'Look for new listings stopped: the key it was begun on is gone');
    return null;
  }
  return { context, payload, watch, search, until: clock().getTime() + SLICE_MS, maps: { logger, endpoint, apiKey: key.apiKey, signal } };
}

/** Gets on with a look, and ends it or queues what is left of it. */
async function work(context: SweepContext, payload: LookPayload): Promise<void> {
  const { db, logger, clock } = context;
  const look = await lookOf(context, payload);
  if (look === null) {
    await endLook({ db, logger, now: clock() }, payload, 'key-refused');
    return;
  }
  const reached = await goThrough(look);
  if (typeof reached === 'string') {
    await endLook({ db, logger, now: clock() }, payload, outcomeOf(look, reached));
    return;
  }
  await record(look, NOTHING, async tx => {
    await queueLook(tx, logger, { ...payload, boxes: reached }, clock());
    return {};
  });
}

/**
 * Gets on with a look for new listings. It goes through the watched place asking for ids alone, which takes no credits,
 * and reads only the businesses the watch never saw. The first look only notes which are there. What it reads is kept one
 * by one, so a look that breaks off keeps and charges what it got. Throws, after ending the look, when it fails.
 */
export async function runLook(context: SweepContext, job: unknown): Promise<void> {
  const { db, logger, clock } = context;
  const payload = lookPayload.parse(job);
  const { searchId, lookId } = payload;
  try {
    await work(context, payload);
  } catch (err) {
    if (err instanceof LookOver) {
      logger.info({ searchId, lookId }, 'Look for new listings stopped: it was ended or its search is no longer watched');
      return;
    }
    logger.error({ searchId, lookId, err }, 'Look for new listings failed');
    await endLook({ db, logger, now: clock() }, payload, keyRefused(err) ? 'key-refused' : 'failed');
    throw err;
  }
}
