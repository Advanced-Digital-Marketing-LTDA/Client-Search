import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { creditBalance, MAP_HOLD } from '../billing/credits.js';
import { jobHandlers } from '../jobs/kinds.js';
import { businesses, creditEntries, jobs, mapSearches, usageDays, workspaceBusinesses, workspaces } from '../db/schema.js';
import { single } from '../db/rows.js';
import { saveProviderKey, type KeySettings } from '../providers/keys.js';
import { DAY_MS } from '../search/window.js';
import { appConnection } from '../testing/database.js';
import { newWorkspace } from '../testing/finds.js';
import { NO_EMAILS } from '../testing/alerts.js';
import { answerAsGoogleMaps, DETAILS_PATH, FIELDS, placeAnswer, SEARCH_PATH, type Listed } from '../testing/google-maps.js';
import { sessionsWaitingForLock, whileHeld } from '../testing/locks.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { addMapSearch, deleteMapSearch, endRun, LOST_MS, MAP_JOB, MAP_REASON, PAGE_CREDITS, PLACE_CREDITS, runAgain, type MapContext } from './searches.js';
import { FRESH_MS, MOST_LOOKUPS, runMapSearch, SLICE_MS, type SweepContext } from './sweep.js';

const { db, pool } = appConnection('clientsearch-test-map');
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

const NOW = new Date('2981-12-22T15:00:00.000Z');
const sealKey = Buffer.alloc(32, 7);
const hosted: KeySettings = { mode: 'hosted', appKeys: { googlemaps: { apiKey: 'maps' } }, sealKey };
const contextOf = (overrides: Partial<SweepContext> = {}, logs = captureLogs()): SweepContext => ({ db, logger: logs.logger, keys: hosted, endpoint: outside.origin, signal: new AbortController().signal, clock: () => NOW, ...overrides });

/** Businesses spread evenly over the city, each new to every test. */
const spread = (count: number, fields?: Record<string, unknown>): Listed[] => {
  const side = Math.ceil(Math.sqrt(count));
  return Array.from({ length: count }, (_, at) => ({ id: randomUUID(), lat: 30 + (Math.floor(at / side) + 0.4) / side, lng: -98 + ((at % side) + 0.4) / side, fields }));
};
async function funded(credits = 100_000) {
  const { id } = await newWorkspace(db);
  if (credits > 0) await db.insert(creditEntries).values({ workspaceId: id, amount: credits, reason: 'test grant' });
  return id;
}
const wanted = { kind: 'plumbers', place: 'Austin, TX', most: 1_000 };
async function begun(workspaceId: string, fields: Partial<typeof wanted> = {}, context: MapContext = contextOf()) {
  const added = await addMapSearch(context, workspaceId, { ...wanted, ...fields });
  if (typeof added === 'string') throw new Error(`Not begun: ${added}`);
  return added.id;
}
const searchOf = async (id: string) => single(await db.select().from(mapSearches).where(eq(mapSearches.id, id)));
/** Takes the jobs queued for a search off the queue, and returns what they hold. */
const taken = async (id: string) => (await db.delete(jobs).where(and(eq(jobs.kind, MAP_JOB), sql`${jobs.payload}->>'searchId' = ${id}`)).returning()).map(job => job.payload);
/** Runs a search to its end, as the worker does, and returns how many jobs that took. */
async function runAll(id: string, context = contextOf()) {
  for (let count = 0; ; count += 1) {
    const [payload] = await taken(id);
    if (payload === undefined) return count;
    await runMapSearch(context, payload);
  }
}
const leads = async (workspaceId: string) => (await db.select({ sourceId: businesses.sourceId }).from(workspaceBusinesses).innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId)).where(eq(workspaceBusinesses.workspaceId, workspaceId))).map(({ sourceId }) => sourceId).toSorted();
const idsOf = (listed: readonly Listed[]) => listed.map(({ id }) => id).toSorted();
const holds = (workspaceId: string) => db.select().from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, MAP_HOLD)));
const spent = async (workspaceId: string) => 100_000 - (await creditBalance(db, workspaceId));

describe('a map search', () => {
  it('gets every business of a crowded place, although Google gives 60 at most for one search', async () => {
    onMap = spread(230);
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    expect(await holds(workspaceId)).toMatchObject([{ amount: -1_755 }]);
    await runAll(id);
    expect(await leads(workspaceId)).toEqual(idsOf(onMap));
    expect(await searchOf(id)).toMatchObject({ outcome: 'done', area: 'Austin, TX, USA', added: 230, calls: asked.businesses, runId: null, progressedAt: null, holdId: null, ranAt: NOW });
    const took = PLACE_CREDITS + asked.businesses * PAGE_CREDITS;
    expect(await spent(workspaceId)).toBe(took);
    expect(await holds(workspaceId)).toEqual([]);
    expect(await db.select().from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, MAP_REASON)))).toMatchObject([{ amount: -took }]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toMatchObject([{ provider: 'googlemaps', calls: 1 + asked.businesses, credits: took, postsFetched: 0, day: '2981-12-22' }]);
  });

  it('finds each business wherever it is, and never takes more than it may', async () => {
    const place = fc.record({ lat: fc.double({ min: 30, max: 31, noNaN: true }), lng: fc.double({ min: -98, max: -97, noNaN: true }) });
    await fc.assert(
      fc.asyncProperty(fc.array(place, { minLength: 1, maxLength: 150 }), fc.constantFrom(60, 100, 200), async (places, most) => {
        onMap = places.map(each => ({ id: randomUUID(), ...each }));
        const workspaceId = await funded();
        const id = await begun(workspaceId, { most });
        await runAll(id);
        const { outcome, calls } = await searchOf(id);
        const got = await leads(workspaceId);
        expect(calls).toBeLessThanOrEqual(most / 20);
        expect(await spent(workspaceId)).toBe(PLACE_CREDITS + calls * PAGE_CREDITS);
        expect(outcome === 'done').toBe(got.length === onMap.length);
        if (outcome !== 'done') expect(outcome).toBe('more');
      }),
      { numRuns: 15 }
    );
  });

  it('stops at the most it may get, and goes on from there when run again without paying twice', async () => {
    onMap = spread(230);
    const workspaceId = await funded();
    const id = await begun(workspaceId, { most: 60 });
    let calls = 0;
    for (let run = 1; ; run += 1) {
      expect(await searchOf(id)).toMatchObject({ added: 0, calls: 0, taken: 0 });
      await runAll(id);
      const search = await searchOf(id);
      calls += search.calls;
      expect(search.added).toBeGreaterThan(0);
      expect(search.calls).toBeLessThanOrEqual(3);
      if (search.outcome === 'done') break;
      expect(search.outcome).toBe('more');
      expect(await runAgain(contextOf(), { workspaceId, searchId: id })).toEqual({ kind: 'plumbers', place: 'Austin, TX' });
    }
    expect(await leads(workspaceId)).toEqual(idsOf(onMap));
    const all = asked.businesses;
    expect(calls).toBe(all);
    // As many as one run that may get them all takes.
    onMap = spread(230);
    await runAll(await begun(await funded()));
    expect(asked.businesses).toBe(2 * all);
  });

  it('pays for no business that was read lately, also for another workspace, and reads old ones again', async () => {
    onMap = spread(30);
    const [first, second] = [await funded(), await funded()];
    await runAll(await begun(first));
    const before = asked.businesses;
    const id = await begun(second);
    await runAll(id);
    expect(asked.businesses).toBe(before);
    expect(await leads(second)).toEqual(idsOf(onMap));
    expect(await searchOf(id)).toMatchObject({ outcome: 'done', added: 30, calls: 0, taken: PLACE_CREDITS });
    const fields = { displayName: { text: 'New' }, primaryTypeDisplayName: { text: 'Bakery' }, formattedAddress: '2 New St', internationalPhoneNumber: '+1 2', websiteUri: 'https://new.example/', rating: 3.5, userRatingCount: 8, businessStatus: 'CLOSED_PERMANENTLY' };
    onMap = onMap.map(listed => ({ ...listed, fields }));
    const later = new Date(NOW.getTime() + FRESH_MS + DAY_MS);
    await runAgain(contextOf({ clock: () => later }), { workspaceId: second, searchId: id });
    await runAll(id, contextOf({ clock: () => later }));
    expect(asked.businesses).toBe(before + 2);
    expect(await searchOf(id)).toMatchObject({ added: 0, calls: 2 });
    expect(await db.select().from(businesses).where(eq(businesses.sourceId, onMap[0]!.id))).toMatchObject([{ name: 'New', category: 'Bakery', address: '2 New St', phone: '+1 2', website: 'https://new.example/', websiteKind: 'own', rating: 3.5, reviews: 8, closed: true, fetchedAt: later }]);
  });

  it.each([
    ['first', 0, 1],
    ['last', 58, 3]
  ])('gets the pages of a box only as far as they hold a business it does not know, here the %s', async (_where, at, pages) => {
    onMap = spread(59);
    await runAll(await begun(await funded()));
    const before = asked.businesses;
    onMap = onMap.map((listed, index) => (index === at ? { ...listed, id: randomUUID() } : listed));
    const workspaceId = await funded();
    await runAll(await begun(workspaceId));
    expect(asked.businesses - before).toBe(pages);
    expect(await leads(workspaceId)).toEqual(idsOf(onMap));
  });

  it('keeps what its user did about a business it finds again, and which search brought it', async () => {
    onMap = spread(1);
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    await runAll(id);
    await db.update(workspaceBusinesses).set({ status: 'hidden' }).where(eq(workspaceBusinesses.workspaceId, workspaceId));
    await runAll(await begun(workspaceId));
    expect(await db.select({ status: workspaceBusinesses.status, searchId: workspaceBusinesses.searchId }).from(workspaceBusinesses).where(eq(workspaceBusinesses.workspaceId, workspaceId))).toEqual([{ status: 'hidden', searchId: id }]);
  });

  it('lets other jobs run in between, and goes on where it stopped', async () => {
    onMap = spread(230);
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    let time = NOW.getTime();
    // Each look at the clock is a while after the one before.
    const slow = contextOf({ clock: () => new Date((time += SLICE_MS / 4)) });
    expect(await runAll(id, slow)).toBeGreaterThan(3);
    expect(await leads(workspaceId)).toEqual(idsOf(onMap));
    expect(await spent(workspaceId)).toBe(PLACE_CREDITS + asked.businesses * PAGE_CREDITS);
  });

  it('counts its looks over all of its jobs', async () => {
    onMap = spread(5);
    const id = await begun(await funded());
    const [first] = await taken(id);
    const boxes = [AUSTIN];
    // Time enough for one look, which finds no more than a page.
    let looks = 0;
    const once = contextOf({ clock: () => new Date(NOW.getTime() + (looks++ > 1 ? SLICE_MS : 0)) });
    await runMapSearch(once, { ...(first as object), lookups: 7, boxes: [AUSTIN, AUSTIN] });
    const [next] = await taken(id);
    expect(next).toMatchObject({ lookups: 8, boxes });
    await runMapSearch(contextOf(), { ...(next as object), lookups: MOST_LOOKUPS });
    expect(await searchOf(id)).toMatchObject({ outcome: 'too-large' });
  });

  /** Answers for one box, whose ids come in one order and its businesses in another. */
  const reordered = (ids: readonly string[], detailed: readonly string[]) =>
    outside.respond(SEARCH_PATH, ({ body, headers }) => {
      const { pageToken, locationRestriction } = JSON.parse(body) as { pageToken?: string; locationRestriction?: unknown };
      if (!locationRestriction) return { body: { places: [{ id: 'austin' }] } };
      const from = Number(pageToken ?? 0);
      const whole = headers['x-goog-fieldmask'] === FIELDS.businesses;
      const all = whole ? detailed : ids;
      return { body: { places: all.slice(from, from + 20).map(id => (whole ? placeAnswer(id) : { id })), ...(from + 20 < all.length && { nextPageToken: String(from + 20) }) } };
    });

  it.each([
    [100, 'done', 2],
    [20, 'more', 1]
  ])('follows the pages to a business Google lists later than its id, as far as %i businesses let it', async (most, outcome, calls) => {
    const known = Array.from({ length: 30 }, () => randomUUID());
    reordered(known, known);
    await runAll(await begun(await funded()));
    const added = randomUUID();
    reordered([added, ...known], [...known, added]);
    const workspaceId = await funded();
    const id = await begun(workspaceId, { most });
    await runAll(id);
    expect(await searchOf(id)).toMatchObject({ outcome, calls });
    expect((await leads(workspaceId)).includes(added)).toBe(outcome === 'done');
  });

  it('warns of the businesses Google lists and then gives no details of', async () => {
    const [here, missing] = [randomUUID(), randomUUID()];
    reordered([here, missing], [here]);
    const workspaceId = await funded();
    const logs = captureLogs();
    const id = await begun(workspaceId);
    await runAll(id, contextOf({}, logs));
    expect(await searchOf(id)).toMatchObject({ outcome: 'done', added: 1, calls: 1 });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, searchId: id, missing: [missing] }));
  });

  it('says that a spot holds more than Google lists, also when it goes on in another job', async () => {
    const [tiny, rest] = [{ south: 30, west: -98, north: 30.0005, east: -97.9995 }, { south: 30.5, west: -98, north: 31, east: -97 }];
    onMap = Array.from({ length: 61 }, () => ({ id: randomUUID(), lat: 30.0002, lng: -97.9998 }));
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    const [payload] = await taken(id);
    let looks = 0;
    const once = contextOf({ clock: () => new Date(NOW.getTime() + (looks++ > 1 ? SLICE_MS : 0)) });
    await runMapSearch(once, { ...(payload as object), boxes: [tiny, rest] });
    const [next] = await taken(id);
    expect(next).toMatchObject({ crowded: true, boxes: [rest] });
    await runMapSearch(contextOf(), next);
    expect(await searchOf(id)).toMatchObject({ outcome: 'crowded', added: 60, calls: 3 });
  });

  it('counts the call that finds a business in place of a place, and takes no credits for it', async () => {
    outside.answer(`${DETAILS_PATH}austin`, { body: { formattedAddress: '1 A St', types: ['plumber'], viewport: { low: { latitude: 30, longitude: -98 }, high: { latitude: 31, longitude: -97 } } } });
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    await runAll(id);
    expect(await searchOf(id)).toMatchObject({ outcome: 'no-place', area: null, calls: 0, taken: 0 });
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toMatchObject([{ calls: 1, credits: 0 }]);
    expect(await spent(workspaceId)).toBe(0);
  });

  it('gives up on a place that takes too many looks', async () => {
    // More than 60 in one building, everywhere.
    const crowd = Array.from({ length: 61 }, () => randomUUID());
    outside.respond(SEARCH_PATH, ({ body }) => {
      const { pageToken, locationRestriction } = JSON.parse(body) as { pageToken?: string; locationRestriction?: unknown };
      if (!locationRestriction) return { body: { places: [{ id: 'austin' }] } };
      const from = Number(pageToken ?? 0);
      return { body: { places: crowd.slice(from, from + 20).map(each => placeAnswer(each)), ...(from < 40 && { nextPageToken: String(from + 20) }) } };
    });
    const workspaceId = await funded();
    const logs = captureLogs();
    const id = await begun(workspaceId);
    await runAll(id, contextOf({}, logs));
    expect(await searchOf(id)).toMatchObject({ outcome: 'too-large', added: 60, calls: 3 });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'More businesses in one spot than Google Maps lists: the rest are left out' }));
    expect(outside.received().filter(({ path }) => path === SEARCH_PATH).length).toBeGreaterThan(MOST_LOOKUPS);
  }, 60_000);

  it('takes no credits for businesses or a place Google Maps does not have', async () => {
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    await runAll(id);
    expect(await searchOf(id)).toMatchObject({ outcome: 'done', added: 0, calls: 0, taken: PLACE_CREDITS });
    const nowhere = await begun(workspaceId, { place: 'Nowhere' });
    await runAll(nowhere);
    expect(await searchOf(nowhere)).toMatchObject({ outcome: 'no-place', area: null, taken: 0 });
    expect(await spent(workspaceId)).toBe(PLACE_CREDITS);
  });
});

describe('a map search that breaks off', () => {
  it.each([
    [403, 'key-refused'],
    [503, 'failed']
  ] as const)('keeps and charges what it got before Google answered %i, and says so', async (status, outcome) => {
    const ids = Array.from({ length: 40 }, () => randomUUID());
    const page = (from: number, item: (id: string) => object) => ({ body: { places: ids.slice(from, from + 20).map(item), ...(from === 0 && { nextPageToken: 'next' }) } });
    const answers = [{ body: { places: [{ id: 'austin' }] } }, page(0, each => ({ id: each })), page(20, each => ({ id: each })), page(0, each => placeAnswer(each)), { status, body: 'secret words' }];
    for (const answer of answers) outside.answer(SEARCH_PATH, answer);
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    const [payload] = await taken(id);
    await expect(runMapSearch(contextOf(), payload)).rejects.toThrow(`Google Maps answered ${status}`);
    expect(await searchOf(id)).toMatchObject({ outcome, added: 20, calls: 1, runId: null });
    expect(await spent(workspaceId)).toBe(PLACE_CREDITS + PAGE_CREDITS);
    expect(await holds(workspaceId)).toEqual([]);
  });

  it('does nothing once its run is over, or its search is deleted', async () => {
    onMap = spread(5);
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    const [payload] = await taken(id);
    expect(await deleteMapSearch(contextOf(), { workspaceId, searchId: id })).toBe(true);
    expect(await holds(workspaceId)).toEqual([]);
    const before = outside.received().length;
    await runMapSearch(contextOf(), payload);
    expect(outside.received()).toHaveLength(before);
    expect(await spent(workspaceId)).toBe(0);
  });

  it('charges what it took when its search is deleted meanwhile, and leaves its businesses', async () => {
    onMap = spread(100);
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    let time = NOW.getTime();
    await runMapSearch(contextOf({ clock: () => new Date((time += SLICE_MS / 6)) }), single(await taken(id)));
    const { runId, taken: credits } = await searchOf(id);
    expect(runId).not.toBeNull();
    expect(credits).toBeGreaterThan(PLACE_CREDITS);
    const found = await leads(workspaceId);
    await deleteMapSearch(contextOf(), { workspaceId, searchId: id });
    expect(await spent(workspaceId)).toBe(credits);
    expect(await holds(workspaceId)).toEqual([]);
    expect(await leads(workspaceId)).toEqual(found);
  });

  it('leaves the next run alone when an earlier one comes late', async () => {
    onMap = spread(5);
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    const payload = single(await taken(id)) as { runId: string };
    await endRun({ db, logger: captureLogs().logger, now: NOW }, { searchId: id, runId: payload.runId }, 'lost');
    await runAgain(contextOf(), { workspaceId, searchId: id });
    const { runId } = await searchOf(id);
    const before = outside.received().length;
    await runMapSearch(contextOf(), payload);
    expect(outside.received()).toHaveLength(before);
    expect(await endRun({ db, logger: captureLogs().logger, now: NOW }, { searchId: id, runId: payload.runId }, 'failed')).toBe(false);
    expect(await searchOf(id)).toMatchObject({ runId, outcome: 'lost' });
    expect(await holds(workspaceId)).toHaveLength(1);
  });

  it('ends at once when its key cannot be read, and begins none with one', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    await db.update(workspaces).set({ lifetimeAt: NOW }).where(eq(workspaces.id, workspaceId));
    await saveProviderKey(db, captureLogs().logger, sealKey, workspaceId, 'googlemaps', { apiKey: 'own' }, NOW);
    const id = await begun(workspaceId);
    const logs = captureLogs();
    const other = contextOf({ keys: { ...hosted, sealKey: Buffer.alloc(32, 8) } }, logs);
    await runAll(id, other);
    expect(await searchOf(id)).toMatchObject({ outcome: 'key-refused', runId: null });
    expect(await runAgain(other, { workspaceId, searchId: id })).toBe('unreadable-key');
    expect(await addMapSearch(other, workspaceId, wanted)).toBe('unreadable-key');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, workspaceId, msg: 'The Google Maps key of a workspace cannot be read' }));
  });

  it('keeps nothing of a page that came after its search was deleted', async () => {
    onMap = spread(5);
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    // Its place is found already, so the first thing it has to keep is a page.
    const payload = { ...((await taken(id))[0] as object), boxes: [AUSTIN] };
    await whileHeld(db, {
      first: tx => tx.select().from(mapSearches).where(eq(mapSearches.id, id)).for('update'),
      waiter: 'clientsearch-test-map-later',
      table: mapSearches,
      later: async () => {
        const other = appConnection('clientsearch-test-map-later');
        try {
          await runMapSearch(contextOf({ db: other.db }), payload);
        } finally {
          await other.pool.end();
        }
      },
      then: tx => tx.delete(mapSearches).where(eq(mapSearches.id, id))
    });
    expect(await sessionsWaitingForLock(db, 'clientsearch-test-map-later', mapSearches)).toBe(0);
    expect(asked.businesses).toBe(1);
    expect(await leads(workspaceId)).toEqual([]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toEqual([]);
  });

  it('runs on its own key without credits, and stops when that key is gone', async () => {
    onMap = spread(5);
    const { id: workspaceId } = await newWorkspace(db);
    await db.update(workspaces).set({ lifetimeAt: NOW }).where(eq(workspaces.id, workspaceId));
    expect(await addMapSearch(contextOf(), workspaceId, wanted)).toBe('no-key');
    await saveProviderKey(db, captureLogs().logger, sealKey, workspaceId, 'googlemaps', { apiKey: 'own' }, NOW);
    const id = await begun(workspaceId);
    await runAll(id);
    expect(outside.received().at(-1)!.headers['x-goog-api-key']).toBe('own');
    expect(await searchOf(id)).toMatchObject({ outcome: 'done', added: 5, calls: 1, taken: 0 });
    expect(await db.select().from(creditEntries).where(eq(creditEntries.workspaceId, workspaceId))).toEqual([]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toMatchObject([{ calls: 2, credits: 0 }]);
    // Off the lifetime plan, the app's key must not run for free what was begun on its own.
    await runAgain(contextOf(), { workspaceId, searchId: id });
    await db.update(workspaces).set({ lifetimeAt: null }).where(eq(workspaces.id, workspaceId));
    await runAll(id);
    expect(await searchOf(id)).toMatchObject({ outcome: 'key-refused', calls: 0 });
  });
});

describe('beginning a map search', () => {
  it('needs the credits it may take, and holds them', async () => {
    const most = 180;
    const [poor, enough] = [await funded(most - 1), await funded(most)];
    expect(await addMapSearch(contextOf(), poor, { ...wanted, most: 100 })).toBe('no-credits');
    expect(await db.select().from(mapSearches).where(eq(mapSearches.workspaceId, poor))).toEqual([]);
    const id = await begun(enough, { most: 100 });
    expect(await creditBalance(db, enough)).toBe(0);
    expect(await taken(id)).toEqual([{ searchId: id, runId: (await searchOf(id)).runId, lookups: 0, crowded: false, boxes: null }]);
  });

  it('runs one at a time, and only for the workspace that has it', async () => {
    const [workspaceId, other] = [await funded(), await funded()];
    const id = await begun(workspaceId);
    expect(await runAgain(contextOf(), { workspaceId, searchId: id })).toBe('busy');
    await runAll(id);
    expect(await runAgain(contextOf(), { workspaceId: other, searchId: id })).toBe('missing');
    expect(await deleteMapSearch(contextOf(), { workspaceId: other, searchId: id })).toBe(false);
    expect(await runAgain(contextOf({ keys: { ...hosted, appKeys: {} } }), { workspaceId, searchId: id })).toBe('no-key');
    await db.insert(creditEntries).values({ workspaceId, amount: -99_990, reason: 'spent' });
    expect(await runAgain(contextOf(), { workspaceId, searchId: id })).toBe('no-credits');
    expect(await searchOf(id)).toMatchObject({ outcome: 'done', runId: null });
  });
});

describe('the worker’s map jobs', () => {
  /** Runs a job of a kind as the worker does. */
  const work = (kind: string, payload: unknown, now: Date, logs = captureLogs()) =>
    jobHandlers(db, { keys: hosted, endpoints: outside.endpoints } as never, NO_EMAILS, null)[kind]!(payload, { job: {} as never, logger: logs.logger, now, signal: new AbortController().signal });

  it('get on with a map search', async () => {
    onMap = spread(3);
    const workspaceId = await funded();
    const id = await begun(workspaceId);
    await work(MAP_JOB, single(await taken(id)), NOW);
    expect(await searchOf(id)).toMatchObject({ outcome: 'done', added: 3 });
    expect(await leads(workspaceId)).toEqual(idsOf(onMap));
  });

  it('end the runs whose server stopped, charging what they took, and leave the others', async () => {
    // Before any run of another test file, since this ends every one that is late.
    const then = new Date('1990-01-01T00:00:00.000Z');
    const [lost, running, waiting] = [await funded(), await funded(), await funded()];
    const [lostId, runningId, waitingId] = [await begun(lost), await begun(running), await begun(waiting)];
    for (const id of [lostId, runningId]) await taken(id);
    // Its job is still to run, however long it waits for its turn.
    await db.update(mapSearches).set({ progressedAt: new Date(then.getTime() - 2 * LOST_MS) }).where(eq(mapSearches.id, waitingId));
    await db.update(mapSearches).set({ progressedAt: new Date(then.getTime() - LOST_MS), taken: 40, calls: 1 }).where(eq(mapSearches.id, lostId));
    await db.update(mapSearches).set({ progressedAt: new Date(then.getTime() - LOST_MS + 1) }).where(eq(mapSearches.id, runningId));
    const logs = captureLogs();
    await work('lost-map-searches', {}, then, logs);
    expect(await searchOf(lostId)).toMatchObject({ outcome: 'lost', runId: null, holdId: null, ranAt: then });
    expect(await spent(lost)).toBe(40);
    expect((await searchOf(runningId)).runId).not.toBeNull();
    expect(await holds(running)).toHaveLength(1);
    expect((await searchOf(waitingId)).runId).not.toBeNull();
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, searchId: lostId, msg: 'A map search was lost with its server; what it did not use is given back' }));
    for (const id of [runningId, waitingId]) await endRun({ db, logger: captureLogs().logger, now: NOW }, { searchId: id, runId: (await searchOf(id)).runId! }, 'done');
  });
});
