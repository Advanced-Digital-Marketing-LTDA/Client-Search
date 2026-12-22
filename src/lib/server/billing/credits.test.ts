import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { creditEntries, workspaces } from '../db/schema.js';
import { DAY_MS } from '../search/window.js';
import { appConnection } from '../testing/database.js';
import { newWorkspace } from '../testing/finds.js';
import { captureLogs } from '../testing/log-capture.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { creditBalance, creditsLeft, expirePlanCredits, grantMonth, grantPack, grantsOf } from './credits.js';

const connection = appConnection('clientsearch-credits-test');
const { db, pool } = connection;
const observer = appConnection();
afterAll(async () => {
  await pool.end();
  await observer.pool.end();
});

// Taking back credits reaches every grant that ran out by its time, so this file's grants run out in the 1980s, before any other's.
const START = new Date('1980-01-01T00:00:00.000Z').getTime();
const at = (days: number) => new Date(START + days * DAY_MS);
const quiet = () => captureLogs().logger;
const bought = (workspaceId: string, credits: number, source: string = randomUUID()) => ({ workspaceId, credits, source });
const spend = (workspaceId: string, credits: number, now: Date) => db.insert(creditEntries).values({ workspaceId, amount: -credits, reason: 'test run', createdAt: now });
const amountsOf = async (workspaceId: string) => (await db.select({ amount: creditEntries.amount, reason: creditEntries.reason }).from(creditEntries).where(eq(creditEntries.workspaceId, workspaceId)).orderBy(creditEntries.createdAt, creditEntries.id)).map(({ amount, reason }) => [amount, reason]);

describe('credits', () => {
  it('spends plan credits before pack credits, starts each month at the plan’s own, and never lets a pack run out', async () => {
    const step = fc.oneof(
      fc.record({ kind: fc.constant('month' as const), credits: fc.integer({ min: 1, max: 300 }) }),
      fc.record({ kind: fc.constant('pack' as const), credits: fc.integer({ min: 1, max: 300 }) }),
      fc.record({ kind: fc.constant('spend' as const), credits: fc.integer({ min: 1, max: 400 }), startedDaysAgo: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ kind: fc.constant('over' as const), credits: fc.constant(0) })
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), async steps => {
        const { id } = await newWorkspace(db);
        // What the workspace should hold, kept as two purses.
        let [plan, pack] = [0, 0];
        for (const [day, each] of steps.entries()) {
          const { credits } = each;
          const now = at(day);
          if (each.kind === 'month') {
            // Paid 3 days before it ends, so that the next step can come before or after its end.
            await grantMonth(db, quiet(), bought(id, credits), at(day + 30), now);
            plan = credits;
          } else if (each.kind === 'pack') {
            await db.transaction(tx => grantPack(tx, quiet(), bought(id, credits), now));
            pack += credits;
          } else if (each.kind === 'over') {
            await db.update(creditEntries).set({ expiresAt: now }).where(and(eq(creditEntries.workspaceId, id), eq(creditEntries.reason, 'monthly plan'), isNull(creditEntries.expiredAt)));
            await expirePlanCredits(db, quiet(), now);
            plan = 0;
          } else if (each.kind === 'spend' && credits <= plan + pack) {
            // A run is charged as of its start, which can be before the month or pack it is paid from.
            await spend(id, credits, at(day - each.startedDaysAgo));
            const fromPlan = Math.min(plan, credits);
            [plan, pack] = [plan - fromPlan, pack - (credits - fromPlan)];
          }
          expect(await creditsLeft(db, id)).toEqual({ total: plan + pack, plan });
        }
      }),
      { numRuns: 40 }
    );
  });

  it('adds what one payment bought once, however often and however close together it is told of', async () => {
    const { id } = await newWorkspace(db);
    const [pack, month] = [bought(id, 1_500), bought(id, 2_000)];
    await Promise.all([0, 1, 2].map(() => db.transaction(tx => grantPack(tx, quiet(), pack, at(1)))));
    await Promise.all([0, 1, 2].map(() => grantMonth(db, quiet(), month, at(31), at(2))));
    expect(await amountsOf(id)).toEqual([
      [1_500, 'credit pack'],
      [2_000, 'monthly plan']
    ]);
  });

  it('keeps this month’s credits when the invoice of an earlier month is told of late', async () => {
    const { id } = await newWorkspace(db);
    await grantMonth(db, quiet(), bought(id, 2_000), at(61), at(31));
    await spend(id, 200, at(32));
    await grantMonth(db, quiet(), bought(id, 2_000), at(31), at(33));
    await expirePlanCredits(db, quiet(), at(33));
    expect(await creditsLeft(db, id)).toEqual({ total: 1_800, plan: 1_800 });
  });

  it('takes back only months that are over, to the moment, and says what it took', async () => {
    const [over, going] = [await newWorkspace(db), await newWorkspace(db)];
    await grantMonth(db, quiet(), bought(over.id, 500), at(100), at(70));
    await grantMonth(db, quiet(), bought(going.id, 500), new Date(at(100).getTime() + 1), at(70));
    await spend(over.id, 120, at(71));
    const logs = captureLogs();
    await expirePlanCredits(db, logs.logger, at(100));
    expect(await amountsOf(over.id)).toEqual([
      [500, 'monthly plan'],
      [-120, 'test run'],
      [-380, 'unused plan credits expired']
    ]);
    expect(await creditBalance(db, going.id)).toBe(500);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, workspaceId: over.id, expired: 380 }));
    expect(logs.lines()).not.toContainEqual(expect.objectContaining({ workspaceId: going.id }));
  });

  it('waits for a run that is taking credits before it works out what is left', async () => {
    const { id } = await newWorkspace(db);
    await grantMonth(db, quiet(), bought(id, 500), at(200), at(170));
    let expiring!: Promise<void>;
    await observer.db.transaction(async tx => {
      await tx.select().from(workspaces).where(eq(workspaces.id, id)).for('no key update');
      expiring = expirePlanCredits(db, quiet(), at(200));
      await expect.poll(() => sessionsWaitingForLock(db, 'clientsearch-credits-test', workspaces), { timeout: 4000 }).toBe(1);
      await tx.insert(creditEntries).values({ workspaceId: id, amount: -100, reason: 'test run', createdAt: at(199) });
    });
    await expiring;
    expect(await creditBalance(db, id)).toBe(0);
    expect(await amountsOf(id)).toContainEqual([-400, 'unused plan credits expired']);
  });

  it('lists a workspace’s own grants, latest first, and not what it spent', async () => {
    const [mine, other] = [await newWorkspace(db), await newWorkspace(db)];
    await db.transaction(tx => grantPack(tx, quiet(), bought(mine.id, 1_500), at(1)));
    await spend(mine.id, 10, at(2));
    await grantMonth(db, quiet(), bought(mine.id, 2_000), at(33), at(3));
    await db.transaction(tx => grantPack(tx, quiet(), bought(other.id, 5_000), at(4)));
    expect((await grantsOf(db, mine.id)).map(({ credits, expiresAt, addedAt }) => [credits, expiresAt, addedAt])).toEqual([
      [2_000, at(33), at(3)],
      [1_500, null, at(1)]
    ]);
  });
});
