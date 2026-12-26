import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import type { Queryable } from '../db/client.js';
import { creditEntries, workspaces } from '../db/schema.js';
import { DAY_MS } from '../search/window.js';
import { appConnection } from '../testing/database.js';
import { newWorkspace } from '../testing/finds.js';
import { unseen } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { HOLDS, creditBalance, creditsLeft, expirePlanCredits, grantMonth, grantPack, grantsOf, takeBack } from './credits.js';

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
const going = new AbortController().signal;
const quiet = () => captureLogs().logger;
const bought = (workspaceId: string, credits: number, source: string = randomUUID()) => ({ workspaceId, credits, source });
const spend = (workspaceId: string, credits: number, now: Date, on: Queryable = db) => on.insert(creditEntries).values({ workspaceId, amount: -credits, reason: 'test run', createdAt: now });
const amountsOf = async (workspaceId: string) => (await db.select({ amount: creditEntries.amount, reason: creditEntries.reason }).from(creditEntries).where(eq(creditEntries.workspaceId, workspaceId)).orderBy(creditEntries.createdAt, creditEntries.id)).map(({ amount, reason }) => [amount, reason]);

describe('credits', () => {
  it('spends plan credits before pack credits, starts each month at the plan’s own, and never lets a pack run out', async () => {
    const credits = fc.integer({ min: 1, max: 300 });
    const step = fc.oneof(
      fc.record({ kind: fc.constant('month' as const), credits }),
      // The invoice of a month that ends sooner than the newest, told of late.
      fc.record({ kind: fc.constant('late' as const), credits }),
      fc.record({ kind: fc.constant('pack' as const), credits }),
      fc.record({ kind: fc.constant('refund' as const), of: fc.nat({ max: 9 }) }),
      fc.record({ kind: fc.constant('spend' as const), credits, startedDaysAgo: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ kind: fc.constant('hold' as const), credits, reason: fc.constantFrom(...HOLDS) }),
      fc.record({ kind: fc.constant('settle' as const), charged: fc.boolean() }),
      fc.record({ kind: fc.constant('over' as const) })
    );
    await fc.assert(
      // Unseen, because the runner's tests give back every hold that belongs to no run.
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 10 }), steps =>
        unseen(db, async tx => {
          const { id } = await newWorkspace(tx);
          // What the workspace should hold: each month that is not over, soonest to end first, its packs, and what is held.
          let months: { end: number; left: number }[] = [];
          let packs: (ReturnType<typeof bought> & { left: number })[] = [];
          let holds: { id: string; credits: number }[] = [];
          const held = () => holds.reduce((sum, hold) => sum + hold.credits, 0);
          const leftIn = (lots: { left: number }[]) => lots.reduce((sum, lot) => sum + lot.left, 0);
          const take = (wanted: number) => {
            for (const lot of [...months, ...packs]) {
              const taken = Math.min(lot.left, wanted);
              lot.left -= taken;
              wanted -= taken;
            }
            expect(wanted).toBe(0);
          };
          for (const [day, each] of steps.entries()) {
            const now = at(day);
            if (each.kind === 'month' || each.kind === 'late') {
              const end = each.kind === 'late' ? day + 20 : day + 40;
              await grantMonth(tx, quiet(), bought(id, each.credits), at(end), now);
              // While a run holds credits, the months before this one are over but not taken back yet.
            const before = months.filter(month => month.end < end).map(month => ({ ...month, end: Math.min(month.end, day) }));
            months = [...(holds.length > 0 ? before : []), ...months.filter(month => month.end >= end), { end, left: each.credits }].sort((one, other) => one.end - other.end);
            } else if (each.kind === 'pack') {
              const paid = bought(id, each.credits);
              await tx.transaction(inner => grantPack(inner, quiet(), paid, now));
              packs = [...packs, { ...paid, left: each.credits }];
            } else if (each.kind === 'refund') {
              const paid = packs[each.of % packs.length];
              if (!paid) continue;
              // How many are left is known only once nothing is held, so the refund is tried again then.
              if (holds.length > 0) {
                await expect(tx.transaction(inner => takeBack(inner, quiet(), paid.source, now))).rejects.toThrow('are held');
                continue;
              }
              // What was used of it stays used, and no other pack makes up for it. Told of again, it takes nothing more.
              packs = packs.filter(other => other !== paid);
              for (let time = 0; time < 2; time += 1) await takeBack(tx, quiet(), paid.source, now);
            } else if (each.kind === 'over') {
              const [soonest] = months;
              if (soonest) await tx.update(creditEntries).set({ expiresAt: now }).where(and(eq(creditEntries.workspaceId, id), eq(creditEntries.expiresAt, at(soonest.end)), isNull(creditEntries.expiredAt)));
              await expirePlanCredits(tx, quiet(), now, going);
              // A month a run still holds credits of is over once the run is charged.
              if (holds.length === 0) months = months.slice(1).filter(month => month.end > day);
              else if (soonest) soonest.end = day;
            } else if (each.kind === 'settle') {
              const [hold] = holds;
              if (!hold) continue;
              holds = holds.slice(1);
              await tx.delete(creditEntries).where(eq(creditEntries.id, hold.id));
              if (each.charged) {
                await spend(id, hold.credits, now, tx);
                take(hold.credits);
              }
            } else if (each.credits <= leftIn(months) + leftIn(packs) - held()) {
              if (each.kind === 'hold') {
                const [hold] = await tx.insert(creditEntries).values({ workspaceId: id, amount: -each.credits, reason: each.reason, createdAt: now }).returning({ id: creditEntries.id });
                holds = [...holds, { id: hold!.id, credits: each.credits }];
              } else {
                // A run is charged as of its start, which can be before the month or pack it is paid from.
                await spend(id, each.credits, at(day - each.startedDaysAgo), tx);
                take(each.credits);
              }
            }
            const total = leftIn(months) + leftIn(packs) - held();
            expect(await creditsLeft(tx, id)).toEqual({ total, plan: Math.min(total, leftIn(months)) });
          }
        })
      ),
      { numRuns: 60 }
    );
  }, 30_000);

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
    await expirePlanCredits(db, quiet(), at(33), going);
    expect(await creditsLeft(db, id)).toEqual({ total: 1_800, plan: 1_800 });
  });

  it('takes back a refunded month’s own credits once nothing is held, and leaves the month after it', async () => {
    await unseen(db, async tx => {
      const { id } = await newWorkspace(tx);
      const [first, second] = [bought(id, 500), bought(id, 700)];
      await grantMonth(tx, quiet(), first, at(530), at(500));
      const [hold] = await tx.insert(creditEntries).values({ workspaceId: id, amount: -10, reason: 'search run hold', createdAt: at(501) }).returning({ id: creditEntries.id });
      const logs = captureLogs();
      await expect(takeBack(tx, logs.logger, first.source, at(501))).rejects.toThrow('10 of its workspace are held');
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, workspaceId: id, source: first.source, held: 10 }));
      expect(await creditBalance(tx, id)).toBe(490);
      await tx.delete(creditEntries).where(eq(creditEntries.id, hold!.id));
      await grantMonth(tx, quiet(), second, at(560), at(530));
      await takeBack(tx, quiet(), first.source, at(531));
      expect(await creditsLeft(tx, id)).toEqual({ total: 700, plan: 700 });
      await takeBack(tx, quiet(), second.source, at(531));
      expect(await creditsLeft(tx, id)).toEqual({ total: 0, plan: 0 });
    });
  });

  it('takes back only months that are over, to the moment, and says what it took', async () => {
    const [over, still] = [await newWorkspace(db), await newWorkspace(db)];
    await grantMonth(db, quiet(), bought(over.id, 500), at(100), at(70));
    await grantMonth(db, quiet(), bought(still.id, 500), new Date(at(100).getTime() + 1), at(70));
    await spend(over.id, 120, at(71));
    const logs = captureLogs();
    await expirePlanCredits(db, logs.logger, at(100), going);
    expect(await amountsOf(over.id)).toEqual([
      [500, 'monthly plan'],
      [-120, 'test run'],
      [-380, 'unused plan credits expired']
    ]);
    expect(await creditBalance(db, still.id)).toBe(500);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, workspaceId: over.id, expired: 380 }));
    expect(logs.lines()).not.toContainEqual(expect.objectContaining({ workspaceId: still.id }));
  });

  it.each(['reply idea hold', 'ordinary posts hold'])('leaves a month that is over until nothing of it is held any more as %s, and says so', async reason => {
    // Unseen, because other tests give back every hold as old as this one.
    await unseen(db, async tx => {
      const { id } = await newWorkspace(tx);
      await grantMonth(tx, quiet(), bought(id, 500), at(300), at(270));
      await tx.insert(creditEntries).values({ workspaceId: id, amount: -10, reason, createdAt: at(299) });
      const logs = captureLogs();
      await expirePlanCredits(tx, logs.logger, at(300), going);
      expect(await creditBalance(tx, id)).toBe(490);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, workspaceId: id, held: 10 }));
      await tx.delete(creditEntries).where(and(eq(creditEntries.workspaceId, id), eq(creditEntries.reason, reason)));
      await expirePlanCredits(tx, quiet(), at(300), going);
      expect(await creditBalance(tx, id)).toBe(0);
    });
  });

  it('lets a run that is on when the next month is paid take the month before’s credits', async () => {
    await unseen(db, async tx => {
      const { id } = await newWorkspace(tx);
      await grantMonth(tx, quiet(), bought(id, 500), at(331), at(300));
      const [hold] = await tx.insert(creditEntries).values({ workspaceId: id, amount: -10, reason: 'search run hold', createdAt: at(330) }).returning({ id: creditEntries.id });
      await grantMonth(tx, quiet(), bought(id, 500), at(361), at(330));
      await tx.delete(creditEntries).where(eq(creditEntries.id, hold!.id));
      await spend(id, 40, at(330), tx);
      await expirePlanCredits(tx, quiet(), at(330), going);
      expect(await creditsLeft(tx, id)).toEqual({ total: 500, plan: 500 });
    });
  });

  it('counts what an earlier month paid for once, though a run was on when the next month was paid', async () => {
    await unseen(db, async tx => {
      const { id } = await newWorkspace(tx);
      await tx.transaction(inner => grantPack(inner, quiet(), bought(id, 1_500), at(500)));
      await grantMonth(tx, quiet(), bought(id, 2_000), at(531), at(500));
      await spend(id, 1_500, at(501), tx);
      const [hold] = await tx.insert(creditEntries).values({ workspaceId: id, amount: -10, reason: 'search run hold', createdAt: at(530) }).returning({ id: creditEntries.id });
      await grantMonth(tx, quiet(), bought(id, 2_000), at(561), at(530));
      await tx.delete(creditEntries).where(eq(creditEntries.id, hold!.id));
      await spend(id, 30, at(530), tx);
      await expirePlanCredits(tx, quiet(), at(530), going);
      await spend(id, 1_000, at(540), tx);
      expect(await creditsLeft(tx, id)).toEqual({ total: 2_500, plan: 1_000 });
      await expirePlanCredits(tx, quiet(), at(561), going);
      expect(await creditsLeft(tx, id)).toEqual({ total: 1_500, plan: 0 });
    });
  });

  it('takes back no more than there is after an X search took the balance below nothing', async () => {
    const { id } = await newWorkspace(db);
    await grantMonth(db, quiet(), bought(id, 10), at(430), at(400));
    await spend(id, 15, at(401));
    expect(await creditsLeft(db, id)).toEqual({ total: -5, plan: 0 });
    await grantMonth(db, quiet(), bought(id, 100), at(460), at(430));
    expect(await creditsLeft(db, id)).toEqual({ total: 95, plan: 95 });
    await expirePlanCredits(db, quiet(), at(460), going);
    expect(await creditBalance(db, id)).toBe(0);
  });

  it('waits for a run that is taking credits before it works out what is left', async () => {
    const { id } = await newWorkspace(db);
    await grantMonth(db, quiet(), bought(id, 500), at(200), at(170));
    let expiring!: Promise<void>;
    await observer.db.transaction(async tx => {
      await tx.select().from(workspaces).where(eq(workspaces.id, id)).for('no key update');
      expiring = expirePlanCredits(db, quiet(), at(200), going);
      await expect.poll(() => sessionsWaitingForLock(db, 'clientsearch-credits-test', workspaces), { timeout: 4000 }).toBe(1);
      await tx.insert(creditEntries).values({ workspaceId: id, amount: -100, reason: 'test run', createdAt: at(199) });
    });
    await expiring;
    expect(await creditBalance(db, id)).toBe(0);
    expect(await amountsOf(id)).toContainEqual([-400, 'unused plan credits expired']);
  });

  it('lists a workspace’s own grants, latest first, and what a refund took back, but not what it spent', async () => {
    const [mine, other] = [await newWorkspace(db), await newWorkspace(db)];
    await db.transaction(tx => grantPack(tx, quiet(), bought(mine.id, 1_500), at(1)));
    await spend(mine.id, 10, at(2));
    await grantMonth(db, quiet(), bought(mine.id, 2_000), at(33), at(3));
    await db.transaction(tx => grantPack(tx, quiet(), bought(other.id, 5_000), at(4)));
    expect((await grantsOf(db, mine.id)).map(({ credits, expiresAt, addedAt }) => [credits, expiresAt, addedAt])).toEqual([
      [2_000, at(33), at(3)],
      [1_500, null, at(1)]
    ]);
    const [{ source }] = await db.select({ source: creditEntries.source }).from(creditEntries).where(and(eq(creditEntries.workspaceId, mine.id), eq(creditEntries.amount, 1_500))) as [{ source: string }];
    await db.transaction(tx => takeBack(tx, quiet(), source, at(5)));
    expect((await grantsOf(db, mine.id))[0]).toMatchObject({ credits: -1_490, reason: 'refund', expiresAt: null, addedAt: at(5) });
  });
});
