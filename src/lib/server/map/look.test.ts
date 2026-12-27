import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CHECK_HOLD, creditBalance } from '../billing/credits.js';
import type { Photo } from '../browser/photo.js';
import { single } from '../db/rows.js';
import { businesses, creditEntries, jobs, usageDays, websiteChecks, websites, workspaceBusinesses, workspaces } from '../db/schema.js';
import { jobHandlers } from '../jobs/kinds.js';
import { saveProviderKey, type KeySettings } from '../providers/keys.js';
import { DAY_MS } from '../search/window.js';
import { NO_EMAILS } from '../testing/alerts.js';
import { JPEG, startStudio } from '../testing/browser.js';
import { newBusiness, newLead, newMapSearch } from '../testing/businesses.js';
import { claudeAnswer, MESSAGES_PATH } from '../testing/claude-stand-in.js';
import { appConnection } from '../testing/database.js';
import { newWorkspace } from '../testing/finds.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { CHECK_JOB, CHECK_REASON, CHECKED_MS, checkListed, checksOf, checkTyped, dropLostChecks, endCheck, RETRIED_MS, RETRY_JOB } from './checks.js';
import { homepageOf } from './addresses.js';
import { retryWebsite, runWebsiteCheck, type LookContext } from './look.js';
import { LOST_MS } from './searches.js';
import { SLICE_MS } from './sweep.js';

const { db, pool } = appConnection('clientsearch-test-checks');
type Take = (url: string) => Photo;
const shown: Take = url => ({ shown: true, url, desktop: Buffer.concat([JPEG, Buffer.from('d')]), phone: Buffer.concat([JPEG, Buffer.from('p')]) });
const closed: Take = url => ({ shown: false, url });
const POOR = { page: 'website', score: 85, reasons: ['Text too small to read on a phone'] };
let outside: SearchStandIn;
let studio: Awaited<ReturnType<typeof startStudio>>;
let take: Take;
let opened: string[] = [];
beforeAll(async () => {
  outside = await startSearchStandIn();
  studio = await startStudio(captureLogs().logger, async url => {
    opened.push(url);
    return take(url);
  });
});
beforeEach(() => {
  [take, opened] = [shown, []];
  outside.respond(MESSAGES_PATH, () => claudeAnswer(POOR));
});
afterAll(async () => {
  studio.close();
  await outside.close();
  await pool.end();
});

const NOW = new Date('2982-12-22T15:00:00.000Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);
const sealKey = Buffer.alloc(32, 7);
const hosted: KeySettings = { mode: 'hosted', appKeys: { anthropic: { apiKey: 'claude' } }, sealKey };
const contextOf = (overrides: Partial<LookContext> = {}, logs = captureLogs()): LookContext => ({ db, logger: logs.logger, keys: hosted, camera: studio.socket, claude: outside.origin, signal: new AbortController().signal, clock: () => NOW, ...overrides });
const booksAt = (now: Date, logs = captureLogs()) => ({ db, logger: logs.logger, now });
const asked = () => outside.received().length;

interface Owned {
  workspaceId: string;
}
const site = () => `https://${randomUUID()}.example.com/`;
async function funded(credits = 1_000) {
  const { id } = await newWorkspace(db);
  if (credits > 0) await db.insert(creditEntries).values({ workspaceId: id, amount: credits, reason: 'test grant' });
  return id;
}
/** A business with a website on a workspace's list. */
async function listed({ workspaceId }: Owned, { website = site(), ...fields }: Partial<typeof businesses.$inferInsert> & { website?: string } = {}, lead: Partial<typeof workspaceBusinesses.$inferInsert> = {}) {
  await newLead(db, workspaceId, { website, websiteKind: 'own', ...fields }, lead);
  return website;
}
const ALL = { most: 200, search: '' };
const checkOf = async ({ workspaceId }: Owned) => single(await db.select().from(websiteChecks).where(eq(websiteChecks.workspaceId, workspaceId)));
const websiteOf = async (homepage: string) => (await db.select().from(websites).where(eq(websites.homepage, homepage)))[0];
const holds = ({ workspaceId }: Owned) => db.select({ amount: creditEntries.amount }).from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, CHECK_HOLD)));
const charges = ({ workspaceId }: Owned) => db.select({ amount: creditEntries.amount }).from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, CHECK_REASON)));
/** Takes the jobs queued for a workspace's check off the queue, and returns what they hold. */
const takenJobs = async ({ workspaceId }: Owned) => (await db.delete(jobs).where(and(eq(jobs.kind, CHECK_JOB), sql`${jobs.payload}->>'checkId' in (select id::text from website_checks where workspace_id = ${workspaceId})`)).returning()).map(({ payload }) => payload);
const retries = (homepage: string) => db.select({ runAt: jobs.runAt, payload: jobs.payload }).from(jobs).where(and(eq(jobs.kind, RETRY_JOB), sql`${jobs.payload}->>'homepage' = ${homepage}`));
/** Runs a workspace's check to its end, as the worker does, and returns how many jobs that took. */
async function runAll({ workspaceId }: Owned, context = contextOf()) {
  for (let count = 0; ; count += 1) {
    const [payload] = await takenJobs({ workspaceId });
    if (payload === undefined) return count;
    await runWebsiteCheck(context, payload);
  }
}

describe('a check of the websites on a list', () => {
  it('photographs each homepage once, keeps what Claude says of it, and takes a credit for each', async () => {
    const workspaceId = await funded();
    const homepage = site();
    await listed({ workspaceId }, { website: `${homepage}?from=maps#top`, reviews: 5 });
    await listed({ workspaceId }, { website: homepage, reviews: 1 });
    const other = await listed({ workspaceId }, { reviews: 9 });
    expect(await checkListed(contextOf(), workspaceId, ALL)).toEqual({ websites: 2 });
    expect(await holds({ workspaceId })).toEqual([{ amount: -2 }]);
    expect(await checksOf(db, captureLogs().logger, workspaceId, NOW)).toEqual({ latest: { total: 2, taken: 0, checked: 0, outcome: null }, left: 2 });
    await runAll({ workspaceId });
    expect(opened).toEqual([other, homepage]);
    expect(await websiteOf(homepage)).toMatchObject({ state: 'scored', score: 85, reasons: POOR.reasons, desktop: Buffer.concat([JPEG, Buffer.from('d')]), phone: Buffer.concat([JPEG, Buffer.from('p')]), checkedAt: NOW });
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'done', taken: 2, remaining: [], holdId: null });
    expect(await holds({ workspaceId })).toEqual([]);
    expect(await charges({ workspaceId })).toEqual([{ amount: -2 }]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toMatchObject([{ provider: 'websites', calls: 2, credits: 2, postsFetched: 0, day: '2982-12-22' }]);
    expect(await checksOf(db, captureLogs().logger, workspaceId, NOW)).toEqual({ latest: { total: 2, taken: 2, checked: 2, outcome: 'done' }, left: 0 });
  });

  it('charges only for the websites Claude judged, and gives the rest back, whatever is found', async () => {
    const kinds = {
      poor: [shown, POOR, 'scored'],
      sold: [shown, { page: 'lost', score: null, reasons: [] }, 'lost'],
      guarded: [shown, { page: 'blocked', score: null, reasons: [] }, 'blocked'],
      social: [() => shown('https://www.facebook.com/joes'), POOR, 'elsewhere'],
      sociallyGone: [() => closed('https://www.instagram.com/joes'), POOR, 'elsewhere'],
      closed: [closed, POOR, 'unreached']
    } as const;
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom(...(Object.keys(kinds) as (keyof typeof kinds)[])), { minLength: 1, maxLength: 6 }), async found => {
        const workspaceId = await funded();
        const homepages = await Promise.all(found.map((_, at) => listed({ workspaceId }, { reviews: 100 - at })));
        const kindOf = new Map(homepages.map((homepage, at) => [homepage, kinds[found[at]!]]));
        take = url => kindOf.get(url)![0](url);
        const judged = found.filter(kind => ['poor', 'sold', 'guarded'].includes(kind));
        for (const kind of judged) outside.answer(MESSAGES_PATH, claudeAnswer(kinds[kind][1]));
        await checkListed(contextOf(), workspaceId, ALL);
        const before = asked();
        await runAll({ workspaceId });
        expect(asked() - before).toBe(judged.length);
        expect(await creditBalance(db, workspaceId)).toBe(1_000 - judged.length);
        for (const homepage of homepages) {
          const { state, score, desktop } = (await websiteOf(homepage))!;
          expect(state).toBe(kindOf.get(homepage)![2]);
          expect(score).toBe(state === 'scored' ? 85 : null);
          expect(desktop === null).toBe(state === 'elsewhere' || state === 'unreached');
          expect(await retries(homepage)).toEqual(state === 'unreached' ? [{ runAt: later(DAY_MS), payload: { homepage, checkedAt: NOW.toISOString() } }] : []);
        }
      }),
      { numRuns: 12 }
    );
  });

  it('leaves out businesses that are closed, hidden, of another search, without a website of their own or checked lately', async () => {
    const [workspaceId, other] = [await funded(), await funded()];
    const [search, second] = [await newMapSearch(db, workspaceId), await newMapSearch(db, workspaceId)];
    const lately = await listed({ workspaceId }, {}, { searchId: search.id });
    const longAgo = await listed({ workspaceId }, {}, { searchId: search.id, status: 'contacted' });
    await db.insert(websites).values([
      { homepage: lately, state: 'down', reasons: [], checkedAt: later(1 - CHECKED_MS) },
      { homepage: longAgo, state: 'down', reasons: [], checkedAt: later(-CHECKED_MS) }
    ]);
    await listed({ workspaceId }, { closed: true }, { searchId: search.id });
    await listed({ workspaceId }, {}, { searchId: search.id, status: 'hidden' });
    await listed({ workspaceId }, { website: 'https://facebook.com/joes', websiteKind: 'page' }, { searchId: search.id });
    const inSecond = await listed({ workspaceId }, {}, { searchId: second.id });
    await listed({ workspaceId: other });
    expect(await checksOf(db, captureLogs().logger, workspaceId, NOW)).toEqual({ latest: null, left: 2 });
    expect(await checkListed(contextOf(), workspaceId, { most: 200, search: search.id })).toEqual({ websites: 1 });
    expect((await checkOf({ workspaceId })).remaining).toEqual([longAgo]);
    await runAll({ workspaceId });
    expect(await websiteOf(longAgo)).toMatchObject({ state: 'scored', checkedAt: NOW });
    expect(await checkListed(contextOf(), workspaceId, { most: 200, search: search.id })).toBe('nothing');
    expect(await checkListed(contextOf(), workspaceId, ALL)).toEqual({ websites: 1 });
    expect((await db.select().from(websiteChecks).where(and(eq(websiteChecks.workspaceId, workspaceId), sql`outcome is null`)))[0]!.remaining).toEqual([inSecond]);
  });

  it('checks no more than asked for, needs the credits for them, and runs one at a time', async () => {
    const workspaceId = await funded(2);
    for (let reviews = 1; reviews <= 3; reviews += 1) await listed({ workspaceId }, { reviews });
    expect(await checkListed(contextOf(), workspaceId, ALL)).toBe('no-credits');
    expect(await checkListed(contextOf(), workspaceId, { ...ALL, most: 2 })).toEqual({ websites: 2 });
    expect(await checkListed(contextOf(), workspaceId, { ...ALL, most: 1 })).toBe('busy');
    expect(await holds({ workspaceId })).toEqual([{ amount: -2 }]);
  });

  it('takes nothing for a website another workspace had checked meanwhile', async () => {
    const [first, second] = [await funded(), await funded()];
    const homepage = await listed({ workspaceId: first });
    const { id } = single(await db.select({ id: businesses.id }).from(businesses).where(eq(businesses.website, homepage)));
    await db.insert(workspaceBusinesses).values({ workspaceId: second, businessId: id });
    await checkListed(contextOf(), first, ALL);
    await checkListed(contextOf(), second, ALL);
    await runAll({ workspaceId: first });
    await runAll({ workspaceId: second });
    expect(opened).toEqual([homepage]);
    expect(await creditBalance(db, second)).toBe(1_000);
    expect(await checkOf({ workspaceId: second })).toMatchObject({ outcome: 'done', taken: 0, remaining: [] });
  });

  it('goes on in another job when its time is up, without opening a website twice', async () => {
    const workspaceId = await funded();
    const homepages = [await listed({ workspaceId }, { reviews: 3 }), await listed({ workspaceId }, { reviews: 2 }), await listed({ workspaceId }, { reviews: 1 })];
    await checkListed(contextOf(), workspaceId, ALL);
    let time = NOW.getTime();
    expect(await runAll({ workspaceId }, contextOf({ clock: () => new Date((time += SLICE_MS / 4)) }))).toBeGreaterThan(1);
    expect(opened).toEqual(homepages);
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'done', taken: 3 });
  });

  it('could not check a website whose pictures Claude turns down, which takes no credit', async () => {
    const workspaceId = await funded();
    const homepage = await listed({ workspaceId });
    outside.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal', content: [] }));
    await checkListed(contextOf(), workspaceId, ALL);
    const logs = captureLogs();
    await runAll({ workspaceId }, contextOf({}, logs));
    expect(await websiteOf(homepage)).toMatchObject({ state: 'blocked', score: null });
    expect(await creditBalance(db, workspaceId)).toBe(1_000);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Website not scored: Claude refused to look at it' }));
  });

  const serverError = () => ({ status: 500, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'api_error', message: 'no' } } });
  /** A check of websites whose businesses have so many reviews, in this order. */
  async function begun(...reviews: number[]) {
    const workspaceId = await funded();
    const homepages: string[] = [];
    for (const each of reviews) homepages.push(await listed({ workspaceId }, { reviews: each }));
    await checkListed(contextOf(), workspaceId, ALL);
    const logs = captureLogs();
    return { workspaceId, homepages, logs };
  }

  it('ends as failed when the browser’s container or Claude is gone, and keeps and charges what it got', async () => {
    for (const gone of ['browser', 'claude'] as const) {
      const { workspaceId, homepages: [good, bad], logs } = await begun(2, 1);
      const own = await startStudio(captureLogs().logger, async url => {
        if (gone === 'browser' && url === bad) own.close();
        return shown(url);
      });
      outside.answer(MESSAGES_PATH, claudeAnswer(POOR));
      if (gone === 'claude') outside.respond(MESSAGES_PATH, serverError);
      await expect(runAll({ workspaceId }, contextOf({ camera: own.socket }, logs))).rejects.toThrow();
      own.close();
      expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'failed', taken: 1, remaining: [bad], holdId: null });
      expect([(await websiteOf(good!))?.state, await websiteOf(bad!)]).toEqual(['scored', undefined]);
      expect(await creditBalance(db, workspaceId)).toBe(999);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Check of websites failed' }));
    }
  });

  it('gets past a website it cannot be done with, across jobs too, and leaves that one unchecked', async () => {
    for (const why of ['browser', 'answer', 'request'] as const) {
      const { workspaceId, homepages, logs } = await begun(4, 3, 2, 1);
      const [odd, ...others] = homepages;
      take = url => {
        if (why === 'browser' && url === odd) throw new Error('The browser tripped');
        return shown(url);
      };
      const answers = { browser: [], answer: Array(3).fill(claudeAnswer('?')), request: [{ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'no' } } }] }[why];
      for (const answer of answers) outside.answer(MESSAGES_PATH, answer);
      let time = NOW.getTime();
      expect(await runAll({ workspaceId }, contextOf({ clock: () => new Date((time += SLICE_MS / 4)) }, logs)), why).toBeGreaterThan(1);
      expect(opened.filter(url => url === odd), why).toHaveLength(1);
      expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'failed', taken: 3, remaining: [odd], holdId: null });
      expect(await websiteOf(odd!)).toBeUndefined();
      for (const other of others) expect(await websiteOf(other)).toMatchObject({ state: 'scored' });
      expect(await creditBalance(db, workspaceId)).toBe(997);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Website passed over: it could not be checked' }));
      opened = [];
    }
  });

  it('stops at the third website in one check that fails, since then more is wrong than a website', async () => {
    const { workspaceId, homepages, logs } = await begun(5, 4, 3, 2, 1);
    take = url => {
      if (url !== homepages[1]) throw new Error('The browser tripped');
      return shown(url);
    };
    await expect(runAll({ workspaceId }, contextOf({}, logs))).rejects.toThrow('The browser answered 500');
    expect(opened).toEqual(homepages.slice(0, 4));
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'failed', taken: 1 });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Check of websites failed' }));
  });

  it('forgets the pictures and the score of a website that shows none any more', async () => {
    for (const [now, state] of [[closed, 'unreached'], [() => closed('https://www.facebook.com/joes'), 'elsewhere']] as const) {
      const workspaceId = await funded();
      const homepage = await listed({ workspaceId });
      await db.insert(websites).values({ homepage, state: 'scored', score: 70, reasons: ['Old'], desktop: JPEG, phone: JPEG, checkedAt: later(-CHECKED_MS) });
      take = now;
      await checkListed(contextOf(), workspaceId, ALL);
      await runAll({ workspaceId });
      expect(await websiteOf(homepage)).toMatchObject({ state, score: null, reasons: [], desktop: null, phone: null, checkedAt: NOW });
    }
  });

  it('checks one anew that did not open and was not opened again when it should have been', async () => {
    const workspaceId = await funded();
    const [waiting, forgotten] = [await listed({ workspaceId }), await listed({ workspaceId })];
    await db.insert(websites).values([
      { homepage: waiting, state: 'unreached', reasons: [], checkedAt: later(1 - RETRIED_MS) },
      { homepage: forgotten, state: 'unreached', reasons: [], checkedAt: later(-RETRIED_MS) }
    ]);
    expect(await checkListed(contextOf(), workspaceId, ALL)).toEqual({ websites: 1 });
    expect((await checkOf({ workspaceId })).remaining).toEqual([forgotten]);
  });

  it('says when Claude turned down the key', async () => {
    const workspaceId = await funded();
    await listed({ workspaceId });
    await checkListed(contextOf(), workspaceId, ALL);
    outside.respond(MESSAGES_PATH, () => ({ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'bad key' } } }));
    await expect(runAll({ workspaceId })).rejects.toThrow();
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'key-refused', taken: 0 });
    expect(await creditBalance(db, workspaceId)).toBe(1_000);
  });

  it('runs on the workspace’s own key without credits, and stops when that key is gone', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    await db.update(workspaces).set({ lifetimeAt: NOW }).where(eq(workspaces.id, workspaceId));
    await listed({ workspaceId });
    expect(await checkListed(contextOf(), workspaceId, ALL)).toBe('no-key');
    await saveProviderKey(db, captureLogs().logger, sealKey, workspaceId, 'anthropic', { apiKey: 'own' }, NOW);
    expect(await checkListed(contextOf({ keys: { ...hosted, sealKey: Buffer.alloc(32, 8) } }), workspaceId, ALL)).toBe('unreadable-key');
    await checkListed(contextOf(), workspaceId, ALL);
    await runAll({ workspaceId });
    expect(outside.received().at(-1)!.headers.authorization).toBe('Bearer own');
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'done', taken: 0 });
    expect(await db.select().from(creditEntries).where(eq(creditEntries.workspaceId, workspaceId))).toEqual([]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toMatchObject([{ calls: 1, credits: 0 }]);
    // Off the lifetime plan, the app's key must not check for free what was begun on its own.
    await db.delete(websiteChecks).where(eq(websiteChecks.workspaceId, workspaceId));
    await listed({ workspaceId });
    await checkListed(contextOf(), workspaceId, ALL);
    await db.update(workspaces).set({ lifetimeAt: null }).where(eq(workspaces.id, workspaceId));
    const before = opened.length;
    await runAll({ workspaceId });
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'key-refused', taken: 0 });
    expect(opened).toHaveLength(before);
  });

  it('keeps nothing of a website once the check was ended meanwhile', async () => {
    const workspaceId = await funded();
    const homepage = await listed({ workspaceId });
    await checkListed(contextOf(), workspaceId, ALL);
    const { id } = await checkOf({ workspaceId });
    const [payload] = await takenJobs({ workspaceId });
    const ended: Promise<boolean>[] = [];
    const slow = await startStudio(captureLogs().logger, async url => {
      ended.push(endCheck(booksAt(NOW), id, 'lost'));
      await ended[0];
      return shown(url);
    });
    const logs = captureLogs();
    await runWebsiteCheck(contextOf({ camera: slow.socket }, logs), payload);
    slow.close();
    expect(await ended[0]).toBe(true);
    expect(await websiteOf(homepage)).toBeUndefined();
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'lost', taken: 0 });
    expect(await creditBalance(db, workspaceId)).toBe(1_000);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ checkId: id, msg: 'Check of websites stopped: it was ended meanwhile' }));
    expect(await endCheck(booksAt(NOW), id, 'done')).toBe(false);
  });

  it('is ended as lost once it stood still too long with no job left, and not before', async () => {
    const workspaceId = await funded();
    await listed({ workspaceId });
    await checkListed(contextOf(), workspaceId, ALL);
    const drop = (now: Date, logs = captureLogs()) => dropLostChecks(booksAt(now, logs), new AbortController().signal);
    await drop(later(LOST_MS));
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: null });
    await takenJobs({ workspaceId });
    await drop(later(LOST_MS - 1));
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: null });
    const logs = captureLogs();
    await drop(later(LOST_MS), logs);
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'lost' });
    expect(await holds({ workspaceId })).toEqual([]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'A check of websites was lost with its server; what it did not use is given back' }));
  });
});

describe('websites a user types in', () => {
  const namesOf = async ({ workspaceId }: Owned) => (await db.select({ name: businesses.name, source: businesses.source, website: businesses.website }).from(workspaceBusinesses).innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId)).where(eq(workspaceBusinesses.workspaceId, workspaceId))).toSorted((one, other) => (one.name < other.name ? -1 : 1));

  it('go on the list under their name, once, and are checked', async () => {
    const [workspaceId, other] = [await funded(), await funded()];
    const name = `${randomUUID()}.example.com`;
    const known = await listed({ workspaceId }, { name: 'Known from the map' });
    const homepages = [`https://www.${name}/`, known];
    expect(await checkTyped(contextOf(), workspaceId, homepages)).toEqual({ websites: 2 });
    expect(await namesOf({ workspaceId })).toEqual([{ name, source: 'typed', website: homepages[0] }, { name: 'Known from the map', source: 'google', website: known }].toSorted((one, two) => (one.name < two.name ? -1 : 1)));
    await runAll({ workspaceId });
    expect(new Set(opened)).toEqual(new Set(homepages));
    // Another workspace gets the same business, with what is known of its website.
    expect(await checkTyped(contextOf(), other, [homepages[0]!])).toEqual({ websites: 0 });
    expect(await namesOf({ workspaceId: other })).toEqual([{ name, source: 'typed', website: homepages[0] }]);
    expect(await db.select().from(websiteChecks).where(eq(websiteChecks.workspaceId, other))).toEqual([]);
    expect(await holds({ workspaceId: other })).toEqual([]);
  });

  it('come back to the list of new ones when they were hidden, or their business on the map has closed', async () => {
    const workspaceId = await funded();
    const [hidden, shut, contacted] = [await listed({ workspaceId }, {}, { status: 'hidden' }), await listed({ workspaceId }, { closed: true }), await listed({ workspaceId }, {}, { status: 'contacted' })];
    expect(await checkTyped(contextOf(), workspaceId, [hidden, shut, contacted])).toEqual({ websites: 3 });
    const rows = await db.select({ website: businesses.website, source: businesses.source, status: workspaceBusinesses.status }).from(workspaceBusinesses).innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId)).where(and(eq(workspaceBusinesses.workspaceId, workspaceId), eq(businesses.closed, false)));
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(expect.arrayContaining([{ website: hidden, source: 'google', status: 'new' }, { website: shut, source: 'typed', status: 'new' }, { website: contacted, source: 'google', status: 'contacted' }]));
  });

  it('are checked again once their last check is too old', async () => {
    const workspaceId = await funded();
    const [fresh, stale] = [site(), site()];
    await db.insert(websites).values([
      { homepage: fresh, state: 'down', reasons: [], checkedAt: later(1 - CHECKED_MS) },
      { homepage: stale, state: 'down', reasons: [], checkedAt: later(-CHECKED_MS) }
    ]);
    expect(await checkTyped(contextOf(), workspaceId, [fresh, stale])).toEqual({ websites: 1 });
    expect((await checkOf({ workspaceId })).remaining).toEqual([stale]);
  });

  it('are not added when no check of them can begin', async () => {
    const [poor, busy] = [await funded(0), await funded()];
    const logs = captureLogs();
    expect(await checkTyped(contextOf({}, logs), poor, [site()])).toBe('no-credits');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ why: 'no-credits', msg: 'Websites not added: no check of them can begin' }));
    const first = site();
    await checkTyped(contextOf(), busy, [first]);
    expect(await checkTyped(contextOf(), busy, [site()])).toBe('busy');
    expect(await namesOf({ workspaceId: poor })).toEqual([]);
    expect(await namesOf({ workspaceId: busy })).toMatchObject([{ website: first }]);
    expect(await holds({ workspaceId: busy })).toEqual([{ amount: -1 }]);
  });
});

describe('opening a homepage again', () => {
  const waiting = async (state: 'unreached' | 'down' = 'unreached') => {
    const homepage = site();
    await db.insert(websites).values({ homepage, state, reasons: [], checkedAt: NOW });
    return homepage;
  };
  const retry = (homepage: string, context: Partial<LookContext> = {}) => retryWebsite(contextOf({ clock: () => later(DAY_MS), ...context }), { homepage, checkedAt: NOW.toISOString() });

  it('says it is down when it does not open the next day either', async () => {
    const homepage = await waiting();
    take = closed;
    await retry(homepage);
    expect(await websiteOf(homepage)).toMatchObject({ state: 'down', checkedAt: later(DAY_MS) });
  });

  it('forgets it did not open when it opens now, so it can be checked, and asks Claude nothing', async () => {
    const homepage = await waiting();
    const before = asked();
    await retry(homepage);
    expect(await websiteOf(homepage)).toBeUndefined();
    expect(asked()).toBe(before);
  });

  it.each([['does not open', closed], ['opens', shown]])('leaves a website that was checked again since to the retry of that check, when it %s', async (_what, now) => {
    const homepage = await waiting();
    const checkedAt = later(RETRIED_MS + 1);
    await db.update(websites).set({ checkedAt }).where(eq(websites.homepage, homepage));
    take = now;
    await retry(homepage, { clock: () => later(RETRIED_MS + 2) });
    expect(await websiteOf(homepage)).toMatchObject({ state: 'unreached', checkedAt });
    expect(opened).toEqual([]);
  });

  it('says where it leads now', async () => {
    const homepage = await waiting();
    take = () => shown('https://www.facebook.com/joes');
    await retry(homepage);
    expect(await websiteOf(homepage)).toMatchObject({ state: 'elsewhere' });
  });

  it('does not open one that was checked meanwhile', async () => {
    const homepage = await waiting('down');
    await retry(homepage);
    expect(opened).toEqual([]);
    expect(await websiteOf(homepage)).toMatchObject({ state: 'down', checkedAt: NOW });
  });

  it('leaves it as it was when the browser fails, for the job to try again', async () => {
    const homepage = await waiting();
    take = () => {
      throw new Error('The browser crashed');
    };
    await expect(retry(homepage)).rejects.toThrow('The browser answered 500');
    expect(await websiteOf(homepage)).toMatchObject({ state: 'unreached' });
  });
});

describe('the worker’s jobs', () => {
  it('run a check, open a homepage again and end lost checks', async () => {
    const handlers = jobHandlers(db, { keys: hosted, endpoints: outside.endpoints, sources: {} as never, claude: outside.origin, camera: studio.socket }, NO_EMAILS, null);
    const run = (kind: string, payload: unknown) => handlers[kind]!(payload, { job: null as never, logger: captureLogs().logger, now: NOW, signal: new AbortController().signal });
    const workspaceId = await funded();
    const homepage = await listed({ workspaceId });
    await checkListed(contextOf({ clock: () => new Date() }), workspaceId, ALL);
    await run(CHECK_JOB, (await takenJobs({ workspaceId }))[0]);
    expect(await checkOf({ workspaceId })).toMatchObject({ outcome: 'done' });
    await db.update(websites).set({ state: 'unreached', score: null, desktop: null, phone: null, checkedAt: NOW }).where(eq(websites.homepage, homepage));
    take = closed;
    await run(RETRY_JOB, { homepage, checkedAt: NOW.toISOString() });
    expect(await websiteOf(homepage)).toMatchObject({ state: 'down' });
    const lost = await funded();
    await db.insert(websiteChecks).values({ workspaceId: lost, total: 1, remaining: [homepage], progressedAt: later(-LOST_MS) });
    await run('lost-website-checks', {});
    expect(await checkOf({ workspaceId: lost })).toMatchObject({ outcome: 'lost' });
  });
});

it('finds the homepage of a business as a check does, whatever its website’s address', async () => {
  await fc.assert(
    fc.asyncProperty(fc.webUrl({ withQueryParameters: true, withFragments: true }), async typed => {
      const website = new URL(typed).href;
      const { id, homepage } = await newBusiness(db, { website, websiteKind: 'own' });
      await db.delete(businesses).where(inArray(businesses.id, [id]));
      expect(homepage).toBe(homepageOf(website));
    }),
    { numRuns: 60 }
  );
});
