import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { REPLY_HOLD } from './billing/credits.js';
import { creditEntries, searches, usageDays } from './db/schema.js';
import { FREQUENCIES, FREQUENCY_MS } from './runner/plan.js';
import { appConnection } from './testing/database.js';
import { newWorkspace } from './testing/finds.js';
import { captureLogs } from './testing/log-capture.js';
import { usageOf } from './usage.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const NOW = new Date('2026-05-31T23:59:59.999Z');
const read = (workspaceId: string, now = NOW) => usageOf(db, captureLogs().logger, workspaceId, now);
type Day = typeof usageDays.$inferInsert;
const use = (workspaceId: string, days: Omit<Day, 'workspaceId'>[]) => db.insert(usageDays).values(days.map(day => ({ workspaceId, ...day })));
const search = (workspaceId: string, fields: Partial<typeof searches.$inferInsert> = {}) =>
  db.insert(searches).values({ workspaceId, name: 'Pools', phrases: ['need a pool', 'pool builder'], exclusions: [], routes: [{ provider: 'perplexity', sites: ['reddit'] }], lookBack: '24h', frequency: '1d', ...fields });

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
      credits: { used: 0, expected: 90 + 480, perPost: 1 },
      paused: 1
    });
    expect(await read(id)).toMatchObject({ searches: { expected: 465 }, credits: { expected: 589 } });
    // A weekly search runs 4.29 times in 30 days: 8.57 searches of two phrases, 17.14 credits.
    const { id: weekly } = await newWorkspace(db);
    await search(weekly, { routes: [{ provider: 'brave', sites: ['reddit'] }], frequency: '7d' });
    expect(await read(weekly, new Date('2026-06-02T00:00:00.000Z'))).toMatchObject({ searches: { expected: 9 }, credits: { expected: 17 } });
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
        expect(usage.paused).toBe(list.filter(({ paused }) => paused).length);
      }),
      { numRuns: 25 }
    );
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
