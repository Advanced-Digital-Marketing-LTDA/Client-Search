import { sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { REPLY_HOLD } from './billing/credits.js';
import { creditEntries, searches, searchUsageDays, usageDays } from './db/schema.js';
import { FREQUENCIES, FREQUENCY_MS } from './runner/plan.js';
import { countUsage } from './runner/runs.js';
import { appConnection } from './testing/database.js';
import { newWorkspace } from './testing/finds.js';
import { whileHeld } from './testing/locks.js';
import { captureLogs } from './testing/log-capture.js';
import { usageOf } from './usage.js';

const { db, pool } = appConnection();
const READER = 'clientsearch-usage-read';
const reading = appConnection(READER);
afterAll(() => Promise.all([pool.end(), reading.pool.end()]));

const NOW = new Date('2026-05-31T23:59:59.999Z');
const read = (workspaceId: string, now = NOW) => usageOf(db, captureLogs().logger, workspaceId, now);
type Day = typeof usageDays.$inferInsert;
const use = (workspaceId: string, days: Omit<Day, 'workspaceId'>[]) => db.insert(usageDays).values(days.map(day => ({ workspaceId, ...day })));
const search = (workspaceId: string, fields: Partial<typeof searches.$inferInsert> = {}) =>
  db
    .insert(searches)
    .values({ workspaceId, name: 'Pools', phrases: ['need a pool', 'pool builder'], exclusions: [], routes: [{ provider: 'perplexity', sites: ['reddit'] }], lookBack: '24h', frequency: '1d', ...fields })
    .returning({ id: searches.id })
    .then(([saved]) => saved!.id);

describe('usageOf', () => {
  it('adds up each engine’s days of this month in UTC, and the reply ideas written in it, of this workspace alone', async () => {
    const [{ id }, { id: other }] = [await newWorkspace(db), await newWorkspace(db)];
    await use(id, [
      { day: '2026-04-30', provider: 'brave', calls: 100, postsFetched: 0, credits: 200 },
      { day: '2026-05-01', provider: 'brave', calls: 3, postsFetched: 0, credits: 6 },
      { day: '2026-05-31', provider: 'brave', calls: 4, postsFetched: 0, credits: 8 },
      { day: '2026-05-31', provider: 'xai', calls: 2, postsFetched: 15, credits: 15 },
      { day: '2026-06-01', provider: 'brave', calls: 100, postsFetched: 0, credits: 200 }
    ]);
    await use(other, [{ day: '2026-05-31', provider: 'brave', calls: 50, postsFetched: 0, credits: 100 }]);
    const entry = (createdAt: string, reason = 'reply idea') => ({ workspaceId: id, amount: -1, reason, createdAt: new Date(createdAt) });
    await db.insert(creditEntries).values([entry('2026-04-30T23:59:59.999Z'), entry('2026-05-01T00:00:00.000Z'), entry('2026-05-31T23:59:59.999Z'), entry('2026-06-01T00:00:00.000Z'), entry('2026-05-15T00:00:00.000Z', REPLY_HOLD)]);
    expect(await read(id)).toMatchObject({
      month: new Date('2026-05-01T00:00:00.000Z'),
      engines: [
        { id: 'xai', name: 'xAI', searches: 2, posts: 15, credits: 15, expected: 0 },
        { id: 'brave', name: 'Brave', searches: 7, posts: 0, credits: 14, expected: 0 }
      ],
      replies: 2,
      searches: { used: 9, expected: 0 },
      credits: { total: 31, used: 14, expected: 0, perPost: 0 }
    });
    await use(id, [{ day: '2026-12-31', provider: 'exa', calls: 1, postsFetched: 0, credits: 3 }, { day: '2027-01-01', provider: 'exa', calls: 9, postsFetched: 0, credits: 27 }]);
    expect(await read(id, new Date('2026-12-31T12:00:00.000Z'))).toMatchObject({ month: new Date('2026-12-01T00:00:00.000Z'), engines: [{ id: 'exa', searches: 1 }], replies: 0, credits: { total: 3 } });
  });

  it('sets it beside what the running searches take in the whole month, a query two of them share once, without the paused ones', async () => {
    const { id } = await newWorkspace(db);
    await search(id);
    // Shares its first phrase with the one above.
    await search(id, { phrases: ['Need a  pool', 'pool repair'] });
    // Every site is one search on Brave, for each phrase.
    await search(id, { routes: [{ provider: 'brave', sites: ['reddit', 'upwork'] }, { provider: 'xai', sites: ['x'] }], frequency: '12h' });
    await search(id, { frequency: '15m', pausedAt: NOW });
    expect(await read(id, new Date('2026-06-02T00:00:00.000Z'))).toMatchObject({
      engines: [
        { id: 'perplexity', searches: 0, expected: 90 },
        { id: 'xai', searches: 0, expected: 120 },
        { id: 'brave', searches: 0, expected: 240 }
      ],
      searches: { used: 0, expected: 450 },
      credits: { used: 0, expected: 90 + 240 * 5, perPost: 5 },
      paused: 1
    });
    expect(await read(id)).toMatchObject({ searches: { expected: 465 }, credits: { expected: 1_333 } });
    // Each phrase is a search of Reddit, at 12 credits, and one of the open web, at 4.
    const { id: open } = await newWorkspace(db);
    await search(open, { routes: [{ provider: 'dataforseo', sites: ['reddit', 'web'] }] });
    expect(await read(open, new Date('2026-06-02T00:00:00.000Z'))).toMatchObject({ searches: { expected: 120 }, credits: { expected: 30 * 2 * (12 + 4) } });
    // A weekly search runs 4.29 times in 30 days: 8.57 searches of two phrases, 42.86 credits.
    const { id: weekly } = await newWorkspace(db);
    await search(weekly, { routes: [{ provider: 'brave', sites: ['reddit'] }], frequency: '7d' });
    expect(await read(weekly, new Date('2026-06-02T00:00:00.000Z'))).toMatchObject({ searches: { expected: 9 }, credits: { expected: 43 } });
  });

  it('splits this month between the searches that took it, and what deleted ones and searches for posts to answer took', async () => {
    const [{ id }, { id: other }] = [await newWorkspace(db), await newWorkspace(db)];
    const at = (minute: number) => ({ createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)) });
    const first = await search(id, { name: 'First', ...at(1) });
    // Its first phrase is the first search's too, so it is estimated and counted there.
    const second = await search(id, { name: 'Second', phrases: ['Need a  pool', 'pool repair'], ...at(2) });
    const paused = await search(id, { name: 'Paused', pausedAt: NOW, ...at(3) });
    await search(id, { name: 'Never ran', pausedAt: NOW, ...at(4) });
    const theirs = await search(other);
    await db.insert(searchUsageDays).values([
      { searchId: first, day: '2026-05-31', calls: 100, postsFetched: 0, credits: 100 },
      { searchId: first, day: '2026-06-01', calls: 5, postsFetched: 0, credits: 5 },
      { searchId: first, day: '2026-06-30', calls: 6, postsFetched: 2, credits: 8 },
      { searchId: first, day: '2026-07-01', calls: 100, postsFetched: 0, credits: 100 },
      { searchId: paused, day: '2026-06-02', calls: 3, postsFetched: 0, credits: 3 },
      { searchId: theirs, day: '2026-06-02', calls: 50, postsFetched: 0, credits: 50 }
    ]);
    await use(id, [{ day: '2026-06-03', provider: 'perplexity', calls: 18, postsFetched: 2, credits: 21 }]);
    const usage = await read(id, new Date('2026-06-30T12:00:00.000Z'));
    expect(usage.bySearch).toEqual([
      { id: first, name: 'First', paused: false, searches: 11, credits: 13, expected: 60 },
      { id: second, name: 'Second', paused: false, searches: 0, credits: 0, expected: 30 },
      { id: paused, name: 'Paused', paused: true, searches: 3, credits: 3, expected: 0 }
    ]);
    expect(usage.elsewhere).toEqual({ searches: 4, credits: 5 });
  });

  it('counts what map, Instagram and job searches and website checks took this month apart from engine searches, and in the credits used', async () => {
    const { id } = await newWorkspace(db);
    expect(await read(id)).toMatchObject({ maps: { calls: 0, credits: 0 }, credits: { total: 0 } });
    await use(id, [
      { day: '2026-04-30', provider: 'googlemaps', calls: 100, postsFetched: 0, credits: 100 },
      { day: '2026-05-02', provider: 'googlemaps', calls: 3, postsFetched: 0, credits: 75 },
      { day: '2026-05-03', provider: 'googlemaps', calls: 2, postsFetched: 0, credits: 70 },
      { day: '2026-05-03', provider: 'prismcrawl', calls: 6, postsFetched: 0, credits: 5 },
      { day: '2026-05-03', provider: 'openings', calls: 4, postsFetched: 0, credits: 2 },
      { day: '2026-05-03', provider: 'websites', calls: 9, postsFetched: 0, credits: 8 },
      { day: '2026-05-03', provider: 'exa', calls: 1, postsFetched: 0, credits: 3 }
    ]);
    const logs = captureLogs();
    expect(await usageOf(db, logs.logger, id, NOW)).toMatchObject({ maps: { calls: 5, credits: 145 }, instagram: { calls: 6, credits: 5 }, openings: { calls: 4, credits: 2 }, websites: { calls: 9, credits: 8 }, engines: [{ id: 'exa' }], elsewhere: { searches: 1, credits: 3 }, searches: { used: 1 }, credits: { total: 163, used: 3 } });
    expect(logs.lines().filter(({ level }) => Number(level) >= 40)).toEqual([]);
  });

  it('counts what an engine it no longer has took, and says so in the logs', async () => {
    const { id } = await newWorkspace(db);
    await use(id, [
      { day: '2026-05-02', provider: 'gone' as never, calls: 5, postsFetched: 0, credits: 10 },
      { day: '2026-05-02', provider: 'exa', calls: 1, postsFetched: 0, credits: 3 }
    ]);
    const logs = captureLogs();
    expect(await usageOf(db, logs.logger, id, NOW)).toMatchObject({ engines: [{ id: 'exa' }], searches: { used: 6 }, credits: { total: 13 } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, workspaceId: id, unknown: ['gone'] }));
    const known = captureLogs();
    await usageOf(db, known.logger, id, new Date('2026-06-02T00:00:00.000Z'));
    expect(known.lines().filter(({ level }) => Number(level) >= 40)).toEqual([]);
  });

  it('estimates each running search at its phrases and its schedule over the days the month has, whichever month', async () => {
    const saved = fc.record({ phrases: fc.integer({ min: 1, max: 4 }), frequency: fc.constantFrom(...FREQUENCIES), paused: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(saved, { minLength: 1, maxLength: 4 }), fc.integer({ min: 0, max: 47 }), async (list, month) => {
        const { id } = await newWorkspace(db);
        for (const [at, { phrases, frequency, paused }] of list.entries()) await search(id, { phrases: Array.from({ length: phrases }, (_, each) => `phrase ${at} ${each}`), frequency, pausedAt: paused ? NOW : null });
        const [start, end] = [Date.UTC(2026, month), Date.UTC(2026, month + 1)];
        const wanted = Math.round(list.filter(({ paused }) => !paused).reduce((sum, { phrases, frequency }) => sum + (phrases * (end - start)) / FREQUENCY_MS[frequency], 0));
        const usage = await read(id, new Date(start));
        expect([usage.searches.expected, usage.credits.expected]).toEqual([wanted, wanted]);
        expect(usage.bySearch.reduce((sum, { expected }) => sum + expected, 0)).toBe(wanted);
        expect(usage.paused).toBe(list.filter(({ paused }) => paused).length);
      }),
      { numRuns: 25 }
    );
  });

  it('counts a run that ends while it is read in every part of it or in none', async () => {
    const { id } = await newWorkspace(db);
    const searchId = await search(id);
    const used = { calls: 1, postsFetched: 0, credits: 1 };
    // The read has its totals and waits for what each search used when the run ends.
    const during = await whileHeld(db, {
      first: tx => tx.execute(sql`lock table ${searchUsageDays} in access exclusive mode`),
      waiter: READER,
      table: searchUsageDays,
      later: () => usageOf(reading.db, captureLogs().logger, id, NOW),
      then: async tx => {
        await countUsage(tx, id, 'perplexity', used, NOW);
        await tx.insert(searchUsageDays).values({ searchId, day: '2026-05-31', ...used });
      }
    });
    const none = { searches: 0, credits: 0 };
    expect(during).toMatchObject({ searches: { used: 0 }, bySearch: [none], elsewhere: none });
    expect(await read(id)).toMatchObject({ searches: { used: 1 }, bySearch: [{ searches: 1, credits: 1 }], elsewhere: none });
  });

  it('has totals that are the sums of its engines, whatever was used', async () => {
    const amounts = fc.record({ day: fc.integer({ min: 1, max: 31 }), provider: fc.constantFrom('perplexity' as const, 'exa' as const, 'xai' as const), calls: fc.integer({ min: 1, max: 9_999 }), postsFetched: fc.nat(9_999), credits: fc.nat(9_999) });
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(amounts, { maxLength: 12, selector: ({ day, provider }) => `${day} ${provider}` }), async days => {
        const { id } = await newWorkspace(db);
        if (days.length > 0) await use(id, days.map(each => ({ ...each, day: `2026-05-${String(each.day).padStart(2, '0')}` })));
        const usage = await read(id);
        const total = (of: 'calls' | 'credits') => days.reduce((sum, day) => sum + day[of], 0);
        expect([usage.searches.used, usage.credits.total]).toEqual([total('calls'), total('credits')]);
        for (const { id: engine, posts } of usage.engines) expect(posts).toBe(days.filter(({ provider }) => provider === engine).reduce((sum, { postsFetched }) => sum + postsFetched, 0));
        expect(usage.engines).toHaveLength(new Set(days.map(({ provider }) => provider)).size);
      }),
      { numRuns: 25 }
    );
  });
});
