import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOOK_HOLD, creditBalance } from '../billing/credits.js';
import { single } from '../db/rows.js';
import { businesses, creditEntries, jobs, mapSearches, mapSightings, mapWatches, usageDays, workspaceBusinesses, workspaces } from '../db/schema.js';
import { builtInSchedules, jobHandlers } from '../jobs/kinds.js';
import { saveProviderKey, type KeySettings } from '../providers/keys.js';
import { DAY_MS } from '../search/window.js';
import { NO_EMAILS } from '../testing/alerts.js';
import { newBusiness, newMapSearch } from '../testing/businesses.js';
import { appConnection } from '../testing/database.js';
import { newWorkspace } from '../testing/finds.js';
import { answerAsGoogleMaps, DETAILS_PATH, SEARCH_PATH, type Listed } from '../testing/google-maps.js';
import { whileHeld } from '../testing/locks.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { NEW_REVIEWS, runLook } from './look-around.js';
import { deleteMapSearch, LOST_MS } from './searches.js';
import { FRESH_MS, MOST_LOOKUPS, SLICE_MS, type SweepContext } from './sweep.js';
import { dispatchLooks, dropLostLooks, endLook, LISTING_CREDITS, LOOK_JOB, unwatchSearch, watchesOf, watchSearch } from './watches.js';

const { db, pool } = appConnection('clientsearch-test-watches');
let outside: SearchStandIn;
let asked: ReturnType<typeof answerAsGoogleMaps>;
let onMap: Listed[] = [];
const AUSTIN = { south: 30, west: -98, north: 31, east: -97 };
beforeAll(async () => {
  outside = await startSearchStandIn();
});
beforeEach(() => {
  onMap = [];
  asked = answerAsGoogleMaps(outside, AUSTIN, () => onMap);
});
afterAll(async () => {
  await outside.close();
  await pool.end();
});

/** Each test has days of its own, before those of the tests that ran: looks that are due are begun for every workspace. */
let start = Date.parse('2991-12-22T15:00:00.000Z');
beforeEach(() => {
  start -= 40 * DAY_MS;
});
const dayAt = (days: number, ms = 0) => new Date(start + days * DAY_MS + ms);
const hosted: KeySettings = { mode: 'hosted', appKeys: { googlemaps: { apiKey: 'maps' } }, sealKey: Buffer.alloc(32, 7) };
const NEVER = new AbortController().signal;
const contextOf = (now = dayAt(0), overrides: Partial<SweepContext> = {}): SweepContext => ({ db, logger: captureLogs().logger, keys: hosted, endpoint: outside.origin, signal: NEVER, clock: () => now, ...overrides });

const at = (fields?: Record<string, unknown>, lat = 30.5, lng = -97.5): Listed => ({ id: randomUUID(), lat, lng, fields });
const spread = (count: number): Listed[] => Array.from({ length: count }, (_, each) => at(undefined, 30.001 + (0.99 * each) / count));

const GRANTED = 10_000;
async function owned(credits = GRANTED) {
  const { id: workspaceId } = await newWorkspace(db);
  if (credits > 0) await db.insert(creditEntries).values({ workspaceId, amount: credits, reason: 'test grant' });
  const { id: searchId } = await newMapSearch(db, workspaceId);
  return { workspaceId, source: 'google' as const, searchId };
}
type Own = Awaited<ReturnType<typeof owned>>;
const watchOf = async ({ searchId }: Own) => single(await db.select().from(mapWatches).where(eq(mapWatches.searchId, searchId)));
/** Takes the jobs of a watch off the queue, and returns what they hold. */
const taken = async ({ searchId }: Own) => (await db.delete(jobs).where(and(eq(jobs.kind, LOOK_JOB), sql`${jobs.payload}->>'searchId' = ${searchId}`)).returning()).map(job => job.payload as { lookId: string });
/** Runs the look of a watch to its end, as the worker does, and returns how many jobs that took. */
async function runAll(own: Own, context: SweepContext) {
  for (let count = 0; ; count += 1) {
    const [payload] = await taken(own);
    if (payload === undefined) return count;
    await runLook(context, payload);
  }
}
/** Begins and runs the look that is due on a day. */
async function lookOn(own: Own, day: number) {
  await dispatchLooks(contextOf(dayAt(day)), NEVER);
  await runAll(own, contextOf(dayAt(day)));
}
/** What a watch asks for that alerts nobody. */
const upTo = (most: number) => ({ most, notify: false, email: false });
async function watched(most = 5, credits?: number) {
  const own = await owned(credits);
  expect(await watchSearch(contextOf(), own, upTo(most))).toEqual({ kind: 'plumbers', place: 'Austin, TX' });
  await runAll(own, contextOf());
  return own;
}
/** The businesses on the workspace's list, by their ids on the map, with when each was new. */
const listedOf = async ({ workspaceId }: Own) =>
  new Map((await db.select({ sourceId: businesses.sourceId, listedAt: workspaceBusinesses.listedAt }).from(workspaceBusinesses).innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId)).where(eq(workspaceBusinesses.workspaceId, workspaceId))).map(({ sourceId, listedAt }) => [sourceId, listedAt]));
const spent = async ({ workspaceId }: Own, granted = GRANTED) => granted - (await creditBalance(db, workspaceId));
const holds = ({ workspaceId }: Own) => db.select().from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, LOOK_HOLD)));

describe('the alerts of a watch', () => {
  it('tell of what is new since they were turned on, each on its own, also when the watch is saved again', async () => {
    const own = await owned();
    const save = async (minutes: number, alerts: { notify: boolean; email: boolean }) => {
      await watchSearch(contextOf(dayAt(0, minutes)), own, { most: 5, ...alerts });
      const { notifySince, emailSince } = await watchOf(own);
      return [notifySince, emailSince];
    };
    expect(await save(0, { notify: true, email: false })).toEqual([dayAt(0), null]);
    expect(await save(1, { notify: true, email: true })).toEqual([dayAt(0), dayAt(0, 1)]);
    expect(await save(2, { notify: false, email: true })).toEqual([null, dayAt(0, 1)]);
    expect(await save(3, { notify: true, email: false })).toEqual([dayAt(0, 3), null]);
    expect(await save(4, { notify: false, email: false })).toEqual([null, null]);
  });

  it('change without a key, also once the watch looks no more', async () => {
    const own = await owned();
    const alerts = { most: 5, notify: true, email: true };
    await watchSearch(contextOf(), own, alerts);
    const keyless = contextOf(dayAt(0, 1), { keys: { ...hosted, appKeys: {} } });
    expect(await watchSearch(keyless, own, { ...alerts, most: 10, email: false })).toEqual({ kind: 'plumbers', place: 'Austin, TX' });
    expect(await watchOf(own)).toMatchObject({ most: 10, notifySince: dayAt(0), emailSince: null });
    await db.update(mapWatches).set({ nextLookAt: null }).where(eq(mapWatches.searchId, own.searchId));
    expect(await watchSearch(keyless, own, upTo(10))).toEqual({ kind: 'plumbers', place: 'Austin, TX' });
    expect(await watchOf(own)).toMatchObject({ notifySince: null, nextLookAt: null });
    expect(await watchSearch(contextOf(), { ...own, workspaceId: (await owned()).workspaceId }, alerts)).toBe('missing');
    expect(await watchOf(own)).toMatchObject({ notifySince: null });
  });
});

describe('the first look', () => {
  it('notes every business that is there, lists none, and takes the credits for finding the place alone', async () => {
    onMap = [...spread(130), at({ businessStatus: 'FUTURE_OPENING' })];
    const own = await owned();
    await watchSearch(contextOf(), own, upTo(25));
    expect(await holds(own)).toMatchObject([{ amount: -5 }]);
    expect(await watchOf(own)).toMatchObject({ most: 25, since: null, outcome: null, nextLookAt: dayAt(1), progressedAt: dayAt(0) });
    await runAll(own, contextOf(dayAt(0, 9)));
    expect(await watchOf(own)).toMatchObject({ since: dayAt(0, 9), lookedAt: dayAt(0, 9), outcome: 'done', box: AUSTIN, added: 0, taken: 5, calls: 0, lookId: null, holdId: null, progressedAt: null, nextLookAt: dayAt(1) });
    const seen = await db.select({ id: mapSightings.sourceId }).from(mapSightings).where(eq(mapSightings.searchId, own.searchId));
    expect(seen.map(({ id }) => id).toSorted()).toEqual(onMap.map(({ id }) => id).toSorted());
    expect(await listedOf(own)).toEqual(new Map());
    expect(asked).toMatchObject({ businesses: 0, details: 0 });
    expect(await holds(own)).toEqual([]);
    expect(await spent(own)).toBe(5);
    expect(await db.select().from(creditEntries).where(and(eq(creditEntries.workspaceId, own.workspaceId), eq(creditEntries.reason, 'new listings')))).toMatchObject([{ amount: -5 }]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, own.workspaceId))).toMatchObject([{ provider: 'googlemaps', calls: 1, credits: 5 }]);
  });

  it('is begun again a day later, still as the first, when it broke off', async () => {
    onMap = spread(3);
    const own = await owned();
    await watchSearch(contextOf(), own, upTo(5));
    outside.answer(SEARCH_PATH, { body: { places: [{ id: 'austin' }] } });
    outside.answer(SEARCH_PATH, { status: 500 });
    await expect(runAll(own, contextOf())).rejects.toThrow('Google Maps answered 500');
    expect(await watchOf(own)).toMatchObject({ since: null, outcome: 'failed', box: AUSTIN, taken: 5, nextLookAt: dayAt(1) });
    await lookOn(own, 1);
    expect(await watchOf(own)).toMatchObject({ since: dayAt(1), outcome: 'done', taken: 0 });
    expect(await listedOf(own)).toEqual(new Map());
    expect(await spent(own)).toBe(5);
  });

  it.each([
    ['Google Maps does not know', 'Nowhere', 0],
    ['is the name of a business', 'Austin Plumbing', 1]
  ])('is the last when the place %s, until its user stops the watch and begins another', async (_what, place, calls) => {
    const { workspaceId } = await owned();
    const own = { workspaceId, source: 'google' as const, searchId: (await newMapSearch(db, workspaceId, { place })).id };
    if (calls > 0) outside.answer(`${DETAILS_PATH}austin`, { body: { formattedAddress: 'Austin', types: ['plumber'], viewport: { low: { latitude: 30, longitude: -98 }, high: { latitude: 31, longitude: -97 } } } });
    await watchSearch(contextOf(), own, upTo(5));
    await runAll(own, contextOf());
    expect(await watchOf(own)).toMatchObject({ outcome: 'no-place', since: null, nextLookAt: null, taken: 0 });
    expect((await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).map(day => day.calls)).toEqual(calls > 0 ? [calls] : []);
    await dispatchLooks(contextOf(dayAt(2)), NEVER);
    expect(await taken(own)).toEqual([]);
    const alerts = { most: 10, notify: true, email: false };
    expect(await watchSearch(contextOf(dayAt(3)), own, alerts)).toEqual({ kind: 'plumbers', place });
    expect(await watchOf(own)).toMatchObject({ most: 10, notifySince: dayAt(3), outcome: 'no-place', lookId: null, nextLookAt: null });
    expect([await taken(own), await holds(own)]).toEqual([[], []]);
    await unwatchSearch(contextOf(dayAt(3)), own);
    await watchSearch(contextOf(dayAt(3)), own, alerts);
    expect(await watchOf(own)).toMatchObject({ outcome: null, progressedAt: dayAt(3) });
  });
});

describe('a later look', () => {
  it('lists the businesses that were not there before, for the credits of reading each', async () => {
    onMap = spread(90);
    const own = await watched(5);
    const [opened, soon] = [at({ userRatingCount: 1, rating: 5, websiteUri: 'https://new.example.com/' }), at({ businessStatus: 'FUTURE_OPENING' })];
    onMap = [...onMap, opened, soon];
    await dispatchLooks(contextOf(dayAt(1, -1)), NEVER);
    expect(await taken(own)).toEqual([]);
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    expect(await holds(own)).toMatchObject([{ amount: -5 * LISTING_CREDITS }]);
    await runAll(own, contextOf(dayAt(1, 7)));
    expect(await listedOf(own)).toEqual(new Map([[opened.id, dayAt(1, 7)], [soon.id, dayAt(1, 7)]]));
    expect(await watchOf(own)).toMatchObject({ outcome: 'done', added: 2, calls: 2, taken: 40, since: dayAt(0), nextLookAt: dayAt(2) });
    expect(asked).toMatchObject({ businesses: 0, details: 2 });
    expect(await spent(own)).toBe(45);
    expect(await db.select().from(businesses).where(eq(businesses.sourceId, soon.id))).toMatchObject([{ opening: true, closed: false, name: `Business ${soon.id}` }]);
    expect(await db.select().from(businesses).where(eq(businesses.sourceId, opened.id))).toMatchObject([{ opening: false, website: 'https://new.example.com/', reviews: 1 }]);
    await lookOn(own, 2);
    expect(await watchOf(own)).toMatchObject({ outcome: 'done', added: 0, calls: 0, taken: 0 });
    expect(await spent(own)).toBe(45);
  });

  it('takes a business for new only with few reviews, and leaves a closed one out', async () => {
    const own = await watched(10);
    const few = at({ userRatingCount: NEW_REVIEWS, rating: 4 });
    const many = at({ userRatingCount: NEW_REVIEWS + 1, rating: 4 });
    const closed = at({ businessStatus: 'CLOSED_PERMANENTLY' });
    onMap = [few, many, closed];
    await lookOn(own, 1);
    expect(await listedOf(own)).toEqual(new Map([[few.id, dayAt(1)], [many.id, null]]));
    expect(await watchOf(own)).toMatchObject({ added: 1, calls: 3, taken: 60 });
    await lookOn(own, 2);
    expect(asked.details).toBe(3);
  });

  it('gets no more than its user set, and goes on from there the next day', async () => {
    const own = await watched(5);
    onMap = spread(12);
    const found = [];
    for (const day of [1, 2, 3]) {
      await lookOn(own, day);
      const { outcome, added, taken: credits } = await watchOf(own);
      found.push([outcome, added, credits]);
    }
    expect(found).toEqual([['more', 5, 100], ['more', 5, 100], ['done', 2, 40]]);
    expect([...(await listedOf(own)).keys()].toSorted()).toEqual(onMap.map(({ id }) => id).toSorted());
  });

  it('pays nothing for a business that was read lately, and marks one the workspace has as new', async () => {
    const own = await watched(5);
    const [fresh, old, has] = [at(), at(), at()];
    await newBusiness(db, { sourceId: fresh.id, fetchedAt: dayAt(1, 1 - FRESH_MS) });
    await newBusiness(db, { sourceId: old.id, fetchedAt: dayAt(1, -FRESH_MS) });
    const { id: businessId } = await newBusiness(db, { sourceId: has.id, fetchedAt: dayAt(1) });
    await db.insert(workspaceBusinesses).values({ workspaceId: own.workspaceId, businessId, status: 'contacted' });
    onMap = [fresh, old, has];
    await lookOn(own, 1);
    expect(await listedOf(own)).toEqual(new Map([fresh, old, has].map(({ id }) => [id, dayAt(1)])));
    expect(await watchOf(own)).toMatchObject({ added: 3, calls: 1, taken: 20 });
    expect(await db.select().from(workspaceBusinesses).where(eq(workspaceBusinesses.businessId, businessId))).toMatchObject([{ status: 'contacted' }]);
  });

  it('keeps when a business was first new for the workspace, whichever watch sees it later', async () => {
    const own = await watched(5);
    const second = { ...own, searchId: (await newMapSearch(db, own.workspaceId, { kind: 'roofers' })).id };
    await watchSearch(contextOf(), second, upTo(5));
    await runAll(second, contextOf());
    onMap = [at()];
    await lookOn(own, 1);
    await runAll(second, contextOf(dayAt(1, 60_000)));
    expect(await listedOf(own)).toEqual(new Map([[onMap[0]!.id, dayAt(1)]]));
  });

  it.each([
    ['is off the map again', { status: 404 }, { outcome: 'done', calls: 1 }],
    ['does not fit the documented shape', { body: { id: 'x' } }, { outcome: 'failed', calls: 2 }]
  ])('passes over a business that %s, for no credits, and does not ask for it again', async (_what, answer, ended) => {
    const own = await watched(5);
    onMap = [at(undefined, 30.1), at(undefined, 30.2)];
    outside.answer(`${DETAILS_PATH}${onMap[0]!.id}`, answer);
    await lookOn(own, 1);
    expect([...(await listedOf(own)).keys()]).toEqual([onMap[1]!.id]);
    expect(await watchOf(own)).toMatchObject({ ...ended, taken: 20 });
    await lookOn(own, 2);
    expect(await watchOf(own)).toMatchObject({ outcome: 'done', calls: 0 });
  });

  it('knows a business under both ids once Google gave it another', async () => {
    const own = await watched(5);
    const [moved, now] = [at(), randomUUID()];
    onMap = [moved];
    outside.answer(`${DETAILS_PATH}${moved.id}`, { body: { id: now, displayName: { text: 'Moved' } } });
    await lookOn(own, 1);
    onMap = [moved, { ...moved, id: now }];
    await lookOn(own, 2);
    expect([...(await listedOf(own)).keys()]).toEqual([now]);
    expect(await watchOf(own)).toMatchObject({ added: 0, calls: 0 });
  });

  it('keeps and charges what it read when it breaks off, and reads the rest the next day', async () => {
    const own = await watched(5);
    onMap = [at(undefined, 30.1), at(undefined, 30.2)];
    outside.answer(`${DETAILS_PATH}${onMap[1]!.id}`, { status: 403 });
    await expect(lookOn(own, 1)).rejects.toThrow('Google Maps answered 403');
    expect([...(await listedOf(own)).keys()]).toEqual([onMap[0]!.id]);
    expect(await watchOf(own)).toMatchObject({ outcome: 'key-refused', added: 1, taken: 20, holdId: null, since: dayAt(0) });
    expect(await spent(own)).toBe(25);
    await lookOn(own, 2);
    expect(await listedOf(own)).toEqual(new Map([[onMap[0]!.id, dayAt(1)], [onMap[1]!.id, dayAt(2)]]));
  });

  it('goes on past a business that cannot be read, and reads it the next day', async () => {
    const own = await watched(5);
    onMap = [30.1, 30.2, 30.3, 30.4].map(lat => at(undefined, lat));
    const [broken, second] = onMap;
    for (const { id } of [broken!, second!]) outside.answer(`${DETAILS_PATH}${id}`, { status: 500 });
    await lookOn(own, 1);
    expect([...(await listedOf(own)).keys()].toSorted()).toEqual(onMap.slice(2).map(({ id }) => id).toSorted());
    expect(await watchOf(own)).toMatchObject({ outcome: 'failed', calls: 2, taken: 40, nextLookAt: dayAt(2) });
    await lookOn(own, 2);
    expect((await listedOf(own)).get(broken!.id)).toEqual(dayAt(2));
    expect(await watchOf(own)).toMatchObject({ outcome: 'done', calls: 2 });
  });

  it('stops at the third business it cannot read, also over more than one job', async () => {
    const own = await watched(5);
    onMap = [30.1, 30.2, 30.3, 30.4].map(lat => at(undefined, lat));
    for (const { id } of [...onMap, ...onMap]) outside.answer(`${DETAILS_PATH}${id}`, { status: 500 });
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    const [payload] = await taken(own);
    await expect(runLook(contextOf(dayAt(1)), payload)).rejects.toThrow('Google Maps answered 500');
    expect(asked.details).toBe(0);
    expect(await watchOf(own)).toMatchObject({ outcome: 'failed', calls: 0, taken: 0 });
    await dispatchLooks(contextOf(dayAt(2)), NEVER);
    const [next] = await taken(own);
    await expect(runLook(contextOf(dayAt(2)), { ...next, passed: ['a', 'b'] })).rejects.toThrow('Google Maps answered 500');
    expect(await listedOf(own)).toEqual(new Map());
  });

  it('stops at the third business whose answer does not fit, and pays for none of them again', async () => {
    const own = await watched(5);
    onMap = [30.1, 30.2, 30.3, 30.4].map(lat => at(undefined, lat));
    const odd = onMap.slice(0, 3);
    for (const { id } of odd) outside.answer(`${DETAILS_PATH}${id}`, { body: { id } });
    await expect(lookOn(own, 1)).rejects.toThrow('does not fit');
    expect(await watchOf(own)).toMatchObject({ outcome: 'failed', calls: 3, taken: 0 });
    await lookOn(own, 2);
    expect([...(await listedOf(own)).keys()]).toEqual([onMap[3]!.id]);
    expect(await watchOf(own)).toMatchObject({ outcome: 'done', calls: 1 });
  });

  it('reads no more than it held credits for when its user raises the most halfway', async () => {
    const own = await watched(5, 105);
    onMap = spread(12);
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    await watchSearch(contextOf(dayAt(1)), own, upTo(50));
    await runAll(own, contextOf(dayAt(1)));
    expect(await watchOf(own)).toMatchObject({ outcome: 'more', calls: 5, taken: 100, most: 50 });
    expect(await creditBalance(db, own.workspaceId)).toBe(0);
  });

  it('lists no more a day than its user set, also of those read lately', async () => {
    const own = await watched(5);
    onMap = spread(7);
    for (const { id } of onMap) await newBusiness(db, { sourceId: id, fetchedAt: dayAt(1) });
    await lookOn(own, 1);
    expect(await watchOf(own)).toMatchObject({ outcome: 'more', added: 5, calls: 0, taken: 0 });
    await lookOn(own, 2);
    expect(await watchOf(own)).toMatchObject({ outcome: 'done', added: 2 });
  });

  it('looks for its own kind of business, for each workspace that watches the place', async () => {
    const [own, other] = [await watched(5), await watched(5)];
    const plumber = { ...at(), kind: 'plumbers' };
    onMap = [plumber, { ...at(), kind: 'roofers' }];
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    for (const each of [own, other]) {
      await runAll(each, contextOf(dayAt(1)));
      expect([...(await listedOf(each)).keys()]).toEqual([plumber.id]);
    }
    expect(await watchOf(own)).toMatchObject({ added: 1, calls: 1, taken: 20 });
    expect(await watchOf(other)).toMatchObject({ added: 1, calls: 0, taken: 0 });
  });

  it('knows that a business opened once it is read again', async () => {
    const own = await watched(5);
    const opened = at();
    await newBusiness(db, { sourceId: opened.id, opening: true, fetchedAt: dayAt(1, -FRESH_MS) });
    onMap = [opened];
    await lookOn(own, 1);
    expect(await db.select().from(businesses).where(eq(businesses.sourceId, opened.id))).toMatchObject([{ opening: false }]);
  });

  it('hands what it saw so far on to its next job', async () => {
    const own = await watched(5);
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    const [payload] = await taken(own);
    const boxes = [AUSTIN, { ...AUSTIN, north: 30.5 }];
    let calls = 0;
    // Its time is over once it went through the first box.
    const clock = () => dayAt(1, outside.received().length > before && (calls += 1) > 0 ? SLICE_MS : 0);
    const before = outside.received().length;
    await runLook(contextOf(dayAt(1), { clock }), { ...payload, lookups: 7, crowded: true, passed: ['a'], boxes });
    expect(await taken(own)).toEqual([{ ...payload, lookups: 8, crowded: true, passed: ['a'], boxes: boxes.slice(1) }]);
  });

  it('looks for none in a spot with more businesses than Google lists', async () => {
    onMap = Array.from({ length: 61 }, () => at(undefined, 30.500_01, -97.500_01));
    const own = await watched(5);
    expect(await watchOf(own)).toMatchObject({ outcome: 'crowded', since: dayAt(0) });
    onMap = [at(undefined, 30.500_01, -97.500_01), ...onMap, at(undefined, 30.1)];
    await lookOn(own, 1);
    expect([...(await listedOf(own)).keys()]).toEqual([onMap.at(-1)!.id]);
    expect(await watchOf(own)).toMatchObject({ outcome: 'crowded', added: 1 });
  });

  it('takes none for new that it saw in a spot when there were too many', async () => {
    onMap = Array.from({ length: 60 }, () => at(undefined, 30.500_01, -97.500_01));
    const own = await watched(5);
    onMap = onMap.slice(1);
    await lookOn(own, 1);
    expect(await watchOf(own)).toMatchObject({ outcome: 'done', added: 0, calls: 0 });
  });

  it('finds exactly the businesses that came since, wherever they are', async () => {
    const place = fc.record({ lat: fc.double({ min: 30, max: 31, noNaN: true }), lng: fc.double({ min: -98, max: -97, noNaN: true }) });
    await fc.assert(
      fc.asyncProperty(fc.array(place, { maxLength: 100 }), fc.array(place, { maxLength: 8 }), fc.nat(3), async (before, after, gone) => {
        start -= 40 * DAY_MS;
        const there = before.map(each => ({ id: randomUUID(), ...each }));
        onMap = there;
        const own = await watched(50);
        const came = after.map(each => ({ id: randomUUID(), ...each }));
        onMap = [...there.slice(gone), ...came];
        await lookOn(own, 1);
        expect([...(await listedOf(own)).keys()].toSorted()).toEqual(came.map(({ id }) => id).toSorted());
        expect(await spent(own)).toBe(5 + came.length * LISTING_CREDITS);
      }),
      { numRuns: 12 }
    );
  }, 60_000);

  it('goes on in another job once its time is over, and stops at the most looks at the map', async () => {
    onMap = spread(130);
    const own = await owned();
    await watchSearch(contextOf(), own, upTo(5));
    let time = start;
    const slow = contextOf(dayAt(0), { clock: () => new Date((time += SLICE_MS / 4)) });
    expect(await runAll(own, slow)).toBeGreaterThan(1);
    expect(await watchOf(own)).toMatchObject({ outcome: 'done', taken: 5 });
    await dispatchLooks(contextOf(dayAt(2)), NEVER);
    const [payload] = await taken(own);
    await runLook(contextOf(dayAt(2)), { ...payload, lookups: MOST_LOOKUPS });
    expect(await watchOf(own)).toMatchObject({ outcome: 'too-large', nextLookAt: null });
  });
});

describe('credits and keys', () => {
  it('begins no watch without the credits of its first look, and none without a key or of another workspace', async () => {
    const [poor, other] = [await owned(4), await owned()];
    expect(await watchSearch(contextOf(), poor, upTo(5))).toBe('no-credits');
    expect(await watchSearch(contextOf(dayAt(0), { keys: { ...hosted, appKeys: {} } }), other, upTo(5))).toBe('no-key');
    expect(await watchSearch(contextOf(), { ...poor, workspaceId: other.workspaceId }, upTo(5))).toBe('missing');
    expect(await db.select().from(mapWatches).where(eq(mapWatches.searchId, poor.searchId))).toEqual([]);
    expect(await db.select().from(mapWatches).where(eq(mapWatches.searchId, other.searchId))).toEqual([]);
  });

  it('stops between two businesses when its slice of time is over, and goes on with the rest, asking again for none it passed over', async () => {
    const own = await watched(10);
    onMap = spread(5);
    const [broken] = onMap;
    outside.answer(`${DETAILS_PATH}${broken!.id}`, { status: 500 });
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    const asks = () => outside.received().filter(({ path }) => path.startsWith(DETAILS_PATH)).length;
    const before = asks();
    // Reading a business takes a whole slice, so each job reads one.
    const slow = contextOf(dayAt(1), { clock: () => dayAt(1, (asks() - before) * SLICE_MS) });
    expect(await runAll(own, slow)).toBe(5);
    expect(asks() - before).toBe(5);
    expect([...(await listedOf(own)).keys()].toSorted()).toEqual(onMap.slice(1).map(({ id }) => id).toSorted());
    expect(await watchOf(own)).toMatchObject({ outcome: 'failed', added: 4, taken: 80 });
  });

  it('counts no business that another watch of the workspace listed as new already', async () => {
    const own = await watched();
    const { id: searchId } = await newMapSearch(db, own.workspaceId, { kind: 'drains' });
    const other = { ...own, searchId };
    await watchSearch(contextOf(), other, upTo(5));
    await runAll(other, contextOf());
    onMap = [at()];
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    for (const watch of [own, other]) await runAll(watch, contextOf(dayAt(1)));
    expect([await watchOf(own), await watchOf(other)]).toMatchObject([{ outcome: 'done', added: 1 }, { outcome: 'done', added: 0 }]);
    expect(await listedOf(own)).toEqual(new Map([[onMap[0]!.id, dayAt(1)]]));
  });

  it('says of a watch that failed to begin why, not that credits are short', async () => {
    const own = await owned();
    const broken = contextOf(dayAt(0), { clock: () => { throw new Error('no clock'); } });
    await expect(watchSearch(broken, own, upTo(5))).rejects.toThrow('no clock');
    expect(await db.select().from(mapWatches).where(eq(mapWatches.searchId, own.searchId))).toEqual([]);
  });

  it('can be followed in the logs from its first look to its end', async () => {
    const own = await owned();
    const { workspaceId, searchId } = own;
    const logs = captureLogs();
    const logged = (now: Date) => contextOf(now, { logger: logs.logger });
    await watchSearch(logged(dayAt(0)), own, upTo(5));
    await runAll(own, logged(dayAt(0)));
    onMap = [at()];
    await dispatchLooks(logged(dayAt(1)), NEVER);
    await runAll(own, logged(dayAt(1)));
    await unwatchSearch(logged(dayAt(1)), own);
    const about = { workspaceId, searchId };
    expect(logs.lines().filter(({ level, searchId: of }) => level === 30 && of === searchId)).toMatchObject([
      { ...about, first: true, msg: 'Look for new listings begun' },
      { ...about, most: 5, isNew: true, msg: 'Map search watched' },
      { ...about, outcome: 'done', calls: 0, taken: 5, added: 0, msg: 'Look for new listings ended' },
      { ...about, first: false, msg: 'Look for new listings begun' },
      { ...about, outcome: 'done', calls: 1, taken: 20, added: 1, msg: 'Look for new listings ended' },
      { ...about, lookId: null, calls: 1, taken: 20, added: 1, msg: 'Map search no longer watched' },
      { ...about, watched: true, msg: 'End of a watch asked for' }
    ]);
  });

  it('puts a look off by a day when there are too few credits or no key for it', async () => {
    const own = await watched(5, 5 + 99);
    const logs = captureLogs();
    await dispatchLooks(contextOf(dayAt(1), { logger: logs.logger }), NEVER);
    const { workspaceId, searchId } = own;
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, workspaceId, searchId, outcome: 'no-credits', msg: 'Look for new listings put off by a day' }));
    expect(await watchOf(own)).toMatchObject({ outcome: 'no-credits', lookedAt: dayAt(1), nextLookAt: dayAt(2), lookId: null, since: dayAt(0), taken: 0 });
    await db.insert(creditEntries).values({ workspaceId: own.workspaceId, amount: 1, reason: 'test grant' });
    await dispatchLooks(contextOf(dayAt(2), { keys: { ...hosted, appKeys: {} } }), NEVER);
    expect(await watchOf(own)).toMatchObject({ outcome: 'key-refused', nextLookAt: dayAt(3), lookId: null });
    await dispatchLooks(contextOf(dayAt(3)), NEVER);
    expect(await taken(own)).toHaveLength(1);
  });

  it('ends a look whose key is gone, or that Google turns down', async () => {
    const own = await watched(5);
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    await runAll(own, contextOf(dayAt(1), { keys: { ...hosted, appKeys: {} } }));
    expect(await watchOf(own)).toMatchObject({ outcome: 'key-refused', lookId: null, holdId: null });
    outside.answer(SEARCH_PATH, { status: 403 });
    await expect(lookOn(own, 2)).rejects.toThrow('Google Maps answered 403');
    expect(await watchOf(own)).toMatchObject({ outcome: 'key-refused' });
    expect(await spent(own)).toBe(5);
  });

  it('takes no credits on a workspace’s own key, and never goes on with the app’s for free', async () => {
    const own = await owned(0);
    const isLifetime = (lifetimeAt: Date | null) => db.update(workspaces).set({ lifetimeAt }).where(eq(workspaces.id, own.workspaceId));
    await isLifetime(dayAt(0));
    await saveProviderKey(db, captureLogs().logger, hosted.sealKey, own.workspaceId, 'googlemaps', { apiKey: 'own' }, dayAt(0));
    await watchSearch(contextOf(), own, upTo(5));
    await runAll(own, contextOf());
    onMap = [at()];
    await lookOn(own, 1);
    expect(outside.received().at(-1)?.headers['x-goog-api-key']).toBe('own');
    expect(await watchOf(own)).toMatchObject({ outcome: 'done', added: 1, calls: 1, taken: 0 });
    expect(await db.select().from(creditEntries).where(eq(creditEntries.workspaceId, own.workspaceId))).toEqual([]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, own.workspaceId))).toEqual([expect.objectContaining({ calls: 1, credits: 0 }), expect.objectContaining({ calls: 1, credits: 0 })]);
    await dispatchLooks(contextOf(dayAt(2)), NEVER);
    await isLifetime(null);
    await runAll(own, contextOf(dayAt(2)));
    expect(await watchOf(own)).toMatchObject({ outcome: 'key-refused', added: 0 });
    // Nor does one begun with credits go on with the workspace's own.
    await db.insert(creditEntries).values({ workspaceId: own.workspaceId, amount: 100, reason: 'test grant' });
    await dispatchLooks(contextOf(dayAt(3)), NEVER);
    await isLifetime(dayAt(3));
    await runAll(own, contextOf(dayAt(3)));
    expect(await watchOf(own)).toMatchObject({ outcome: 'key-refused', taken: 0 });
    expect(await creditBalance(db, own.workspaceId)).toBe(100);
  });
});

describe('a watch', () => {
  it('changes how many it may get without beginning another look', async () => {
    const own = await watched(5);
    await watchSearch(contextOf(dayAt(0, 5)), own, upTo(50));
    expect(await watchOf(own)).toMatchObject({ most: 50, lookId: null, nextLookAt: dayAt(1), createdAt: dayAt(0) });
    expect(await taken(own)).toEqual([]);
  });

  it('is saved while a look or a run writes a business for its search', async () => {
    const own = await watched(5);
    // Writing a business of a search holds that search this way.
    await db.transaction(async tx => {
      await tx.select({ id: mapSearches.id }).from(mapSearches).where(eq(mapSearches.id, own.searchId)).for('key share');
      await watchSearch(contextOf(), own, upTo(10));
    });
    expect(await watchOf(own)).toMatchObject({ most: 10 });
  });

  it('begins one look when two workers find it due', async () => {
    const own = await watched(5);
    await whileHeld(db, {
      first: tx => tx.select().from(mapWatches).where(eq(mapWatches.searchId, own.searchId)).for('update'),
      waiter: 'clientsearch-test-watches-later',
      table: mapWatches,
      later: async () => {
        const other = appConnection('clientsearch-test-watches-later');
        try {
          await dispatchLooks(contextOf(dayAt(1), { db: other.db }), NEVER);
        } finally {
          await other.pool.end();
        }
      },
      then: tx => tx.update(mapWatches).set({ nextLookAt: dayAt(2) }).where(eq(mapWatches.searchId, own.searchId))
    });
    expect(await holds(own)).toEqual([]);
    expect(await taken(own)).toEqual([]);
  });

  it('stays when a search of another source is asked to be deleted', async () => {
    const own = await watched(5);
    expect(await deleteMapSearch(contextOf(), { ...own, source: 'instagram' })).toBe(false);
    expect(await watchOf(own)).toMatchObject({ most: 5 });
  });

  it('is stopped by its workspace alone, charges what its look took, and lets that look keep nothing more', async () => {
    const own = await watched(5);
    onMap = [at()];
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    const [payload] = await taken(own);
    await db.update(mapWatches).set({ taken: 20 }).where(eq(mapWatches.searchId, own.searchId));
    expect(await unwatchSearch(contextOf(), { ...own, workspaceId: (await owned()).workspaceId })).toBe(false);
    expect(await unwatchSearch(contextOf(), own)).toBe(true);
    expect(await unwatchSearch(contextOf(), own)).toBe(false);
    expect(await holds(own)).toEqual([]);
    expect(await spent(own)).toBe(25);
    await runLook(contextOf(dayAt(1)), payload);
    expect(await listedOf(own)).toEqual(new Map());
  });

  it.each<[string, (own: Own, lookId: string) => Promise<unknown>, number[][]]>([
    ['is stopped', own => unwatchSearch(contextOf(), own), []],
    [
      'ended and the next began',
      async (own, lookId) => {
        await endLook({ db, logger: captureLogs().logger, now: dayAt(1) }, { searchId: own.searchId, lookId }, 'lost');
        await dispatchLooks(contextOf(dayAt(2)), NEVER);
        await db.delete(creditEntries).where(and(eq(creditEntries.workspaceId, own.workspaceId), eq(creditEntries.reason, LOOK_HOLD)));
        await taken(own);
      },
      [[0, 0, 0]]
    ]
  ])('lets a look keep nothing once it %s halfway', async (_what, end, left) => {
    const own = await watched(5);
    onMap = [at()];
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    const [payload] = await taken(own);
    let stopped!: () => void;
    outside.answer(`${DETAILS_PATH}${onMap[0]!.id}`, { body: { id: onMap[0]!.id, displayName: { text: 'Late' } }, after: new Promise<void>(done => (stopped = done)) });
    const looking = runLook(contextOf(dayAt(1)), payload);
    await vi.waitFor(() => expect(outside.received().at(-1)?.path).toContain(onMap[0]!.id), 5_000);
    await end(own, payload!.lookId);
    stopped();
    await looking;
    expect(await listedOf(own)).toEqual(new Map());
    expect(await spent(own)).toBe(5);
    expect((await db.select().from(mapWatches).where(eq(mapWatches.searchId, own.searchId))).map(({ calls, taken: credits, added }) => [calls, credits, added])).toEqual(left);
  });

  it('goes with its search, which gives back what its look held', async () => {
    const own = await watched(5);
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    await taken(own);
    expect(await holds(own)).toHaveLength(1);
    await deleteMapSearch(contextOf(), own);
    expect(await holds(own)).toEqual([]);
    expect(await db.select().from(mapSightings).where(eq(mapSightings.searchId, own.searchId))).toEqual([]);
  });

  it('is told of with each search, and as not there for one that is not watched', async () => {
    const own = await watched(5);
    const plain = await newMapSearch(db, own.workspaceId, { kind: 'roofers', createdAt: dayAt(1) });
    await newMapSearch(db, own.workspaceId, { source: 'instagram', words: [], country: 'us' });
    await db.update(mapSearches).set({ createdAt: dayAt(0) }).where(eq(mapSearches.id, own.searchId));
    const [first, second, ...rest] = await watchesOf(db, captureLogs().logger, own.workspaceId);
    expect(first).toEqual({ id: plain.id, name: 'roofers in Austin, TX', watch: null });
    expect(second).toMatchObject({ id: own.searchId, name: 'plumbers in Austin, TX', watch: { most: 5, outcome: 'done', looking: false, added: 0, taken: 5 } });
    expect(rest).toEqual([]);
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    expect((await watchesOf(db, captureLogs().logger, own.workspaceId)).find(each => each.watch)?.watch?.looking).toBe(true);
  });

  it('gives back what a look lost with its server held, once no job is left to go on with it', async () => {
    const [lost, waiting] = [await watched(5), await watched(5)];
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    await taken(lost);
    const drop = (now: Date) => dropLostLooks({ db, logger: captureLogs().logger, now }, NEVER);
    await drop(dayAt(1, LOST_MS - 1));
    expect(await watchOf(lost)).toMatchObject({ outcome: 'done' });
    await drop(dayAt(1, LOST_MS));
    expect(await watchOf(lost)).toMatchObject({ outcome: 'lost', lookId: null, nextLookAt: dayAt(2) });
    expect(await holds(lost)).toEqual([]);
    expect((await watchOf(waiting)).lookId).not.toBeNull();
    await taken(waiting);
  });

  it('is not ended twice', async () => {
    const own = await watched(5);
    await dispatchLooks(contextOf(dayAt(1)), NEVER);
    const [payload] = await taken(own);
    const books = { db, logger: captureLogs().logger, now: dayAt(1) };
    const look = { searchId: own.searchId, lookId: payload!.lookId };
    expect(await endLook(books, look, 'failed')).toBe(true);
    expect(await endLook(books, look, 'done')).toBe(false);
    expect(await watchOf(own)).toMatchObject({ outcome: 'failed' });
  });
});

describe('the worker', () => {
  const work = (kind: string, payload: unknown, now: Date) => jobHandlers(db, { keys: hosted, endpoints: outside.endpoints } as never, NO_EMAILS, null)[kind]!(payload, { job: {} as never, logger: captureLogs().logger, now, signal: NEVER });

  it('looks every 5 minutes for looks that are due and for lost ones', () => {
    for (const kind of ['map-look-dispatch', 'lost-map-looks']) expect(builtInSchedules).toContainEqual({ key: kind, kind, payload: {}, everySeconds: 300 });
  });

  it('begins the looks that are due, gets on with them and ends the lost ones', async () => {
    const own = await watched(5);
    await work('map-look-dispatch', {}, dayAt(1));
    onMap = [at()];
    await work(LOOK_JOB, single(await taken(own)), dayAt(1));
    expect(await watchOf(own)).toMatchObject({ outcome: 'done', added: 1 });
    await work('map-look-dispatch', {}, dayAt(2));
    await taken(own);
    await work('lost-map-looks', {}, dayAt(2, LOST_MS));
    expect(await watchOf(own)).toMatchObject({ outcome: 'lost' });
  });
});
