import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { jobs, jobSchedules } from '../db/schema.js';
import type { Queryable } from '../db/client.js';
import { appConnection } from '../testing/database.js';
import { earlierEachTime, uniqueKind, withOnlyOwnRows } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { enqueueJob } from './queue.js';
import { enqueueDueSchedules, nextRunAfter, saveSchedule } from './schedules.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const era = earlierEachTime(new Date('2599-01-01T00:00:00.000Z'));
const quiet = () => captureLogs().logger;
const HOUR = 3_600_000;
const later = (at: Date, ms: number) => new Date(at.getTime() + ms);
const scheduleOf = async (key: string) => (await db.select().from(jobSchedules).where(eq(jobSchedules.key, key)))[0]!;
const jobsOf = (kind: string) => db.select({ runAt: jobs.runAt, payload: jobs.payload, dedupeKey: jobs.dedupeKey }).from(jobs).where(eq(jobs.kind, kind)).orderBy(jobs.runAt);

describe('nextRunAfter', () => {
  it('is one interval on when on time, and skips the runs missed while late', () => {
    const due = new Date('2030-01-01T00:00:00.000Z');
    expect(nextRunAfter(due, HOUR, due)).toEqual(later(due, HOUR));
    expect(nextRunAfter(due, HOUR, later(due, -5))).toEqual(later(due, HOUR));
    expect(nextRunAfter(due, HOUR, later(due, HOUR - 1))).toEqual(later(due, HOUR));
    expect(nextRunAfter(due, HOUR, later(due, HOUR))).toEqual(later(due, 2 * HOUR));
    expect(nextRunAfter(due, HOUR, later(due, 5.5 * HOUR))).toEqual(later(due, 6 * HOUR));
  });

  it('always lands after now, within one interval of it, on the schedule’s own beat', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 4_000_000_000_000 }), fc.integer({ min: 1, max: 7 * 24 * HOUR }), fc.integer({ min: -30 * 24 * HOUR, max: 365 * 24 * HOUR }), (dueMs, everyMs, lateMs) => {
        const due = new Date(dueMs);
        const now = new Date(dueMs + lateMs);
        const next = nextRunAfter(due, everyMs, now).getTime();
        expect(next).toBeGreaterThan(now.getTime());
        expect(next).toBeGreaterThan(dueMs);
        expect(next - Math.max(now.getTime(), dueMs)).toBeLessThanOrEqual(everyMs);
        expect((next - dueMs) % everyMs).toBe(0);
      })
    );
  });

  it('refuses an interval that is not a positive whole number of milliseconds', () => {
    const due = new Date('2030-01-01T00:00:00.000Z');
    expect(() => nextRunAfter(due, 0, due)).toThrow('A schedule interval must be a positive whole number of milliseconds, not 0');
    expect(() => nextRunAfter(due, -HOUR, due)).toThrow('not -3600000');
    expect(() => nextRunAfter(due, 1.5, due)).toThrow('not 1.5');
  });
});

describe('saveSchedule', () => {
  it('adds a schedule, then changes its work and interval without moving its next run', async () => {
    const kind = uniqueKind();
    const first = era();
    const logs = captureLogs();
    await saveSchedule(db, logs.logger, { key: kind, kind, payload: { n: 1 }, everySeconds: 60 }, first);
    expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Schedule saved', schedule: kind, everySeconds: 60 }]);
    await saveSchedule(db, quiet(), { key: kind, kind: `${kind}-2`, payload: { n: 2 }, everySeconds: 120 }, later(first, HOUR));
    expect(await scheduleOf(kind)).toEqual({ key: kind, kind: `${kind}-2`, payload: { n: 2 }, everySeconds: 120, nextRunAt: first });
  });
});

describe('enqueueDueSchedules', () => {
  const scheduleIn = async (tx: Queryable, key: string) => (await tx.select().from(jobSchedules).where(eq(jobSchedules.key, key)))[0]!;
  const jobsIn = (tx: Queryable, kind: string) => tx.select({ runAt: jobs.runAt, payload: jobs.payload, dedupeKey: jobs.dedupeKey }).from(jobs).where(eq(jobs.kind, kind)).orderBy(jobs.runAt);

  it('queues one job per due run and moves the schedule on, leaving schedules not yet due alone', async () => {
    await withOnlyOwnRows(db, [jobSchedules], async tx => {
      const kind = uniqueKind();
      const due = era();
      await saveSchedule(tx, quiet(), { key: kind, kind, payload: { search: 'a' }, everySeconds: 3600 }, due);
      await saveSchedule(tx, quiet(), { key: `${kind}-later`, kind, payload: { search: 'b' }, everySeconds: 3600 }, later(due, HOUR));
      const logs = captureLogs();
      expect(await enqueueDueSchedules(tx, logs.logger, due)).toBe(1);
      expect(await jobsIn(tx, kind)).toEqual([{ runAt: due, payload: { search: 'a' }, dedupeKey: `schedule:${kind}:${due.toISOString()}` }]);
      expect((await scheduleIn(tx, kind)).nextRunAt).toEqual(later(due, HOUR));
      expect((await scheduleIn(tx, `${kind}-later`)).nextRunAt).toEqual(later(due, HOUR));
      expect(logs.lines().filter(line => line.schedule === kind)).toMatchObject([{ level: 20, msg: 'Schedule moved to its next run', nextRunAt: later(due, HOUR).toISOString() }]);
      expect(await enqueueDueSchedules(tx, quiet(), later(due, HOUR - 1))).toBe(0);
      expect(await enqueueDueSchedules(tx, quiet(), later(due, HOUR))).toBe(2);
    });
  });

  it('runs a late schedule once and says how many runs it skipped', async () => {
    const kind = uniqueKind();
    const due = era();
    await saveSchedule(db, quiet(), { key: kind, kind, payload: {}, everySeconds: 3600 }, due);
    const logs = captureLogs();
    await enqueueDueSchedules(db, logs.logger, later(due, 3.5 * HOUR));
    expect(await jobsOf(kind)).toHaveLength(1);
    expect((await scheduleOf(kind)).nextRunAt).toEqual(later(due, 4 * HOUR));
    expect(logs.lines().filter(line => line.schedule === kind)).toMatchObject([
      { level: 40, msg: 'Schedule missed runs while no worker was running; they were skipped', skipped: 3, nextRunAt: later(due, 4 * HOUR).toISOString() },
      { level: 20, msg: 'Schedule moved to its next run' }
    ]);
  });

  it('queues each run once when several workers look at the same time', async () => {
    const kind = uniqueKind();
    const due = era();
    await saveSchedule(db, quiet(), { key: kind, kind, payload: {}, everySeconds: 3600 }, due);
    await Promise.all([1, 2, 3, 4].map(() => enqueueDueSchedules(db, quiet(), due)));
    expect(await jobsOf(kind)).toHaveLength(1);
    expect((await scheduleOf(kind)).nextRunAt).toEqual(later(due, HOUR));
  });

  it('skips a schedule another worker is queuing instead of waiting for it', { timeout: 15_000 }, async () => {
    const kind = uniqueKind();
    const due = era();
    await saveSchedule(db, quiet(), { key: kind, kind, payload: {}, everySeconds: 3600 }, due);
    const other = appConnection();
    let release!: () => void;
    const releasing = new Promise<void>(resolve => (release = resolve));
    let held!: () => void;
    const isHeld = new Promise<void>(resolve => (held = resolve));
    const holding = other.db.transaction(async tx => {
      await tx.select().from(jobSchedules).where(eq(jobSchedules.key, kind)).for('update');
      held();
      await releasing;
    });
    try {
      await isHeld;
      // Waiting on the held row would last until it is released; the deadline leaves room for other files' isolated tests,
      // which hold the queue tables for a moment.
      const timedOut = new Promise<'waited'>(resolve => setTimeout(() => resolve('waited'), 10_000));
      await expect(Promise.race([enqueueDueSchedules(db, quiet(), due).then(() => 'skipped'), timedOut])).resolves.toBe('skipped');
      expect(await jobsOf(kind)).toEqual([]);
      expect((await scheduleOf(kind)).nextRunAt).toEqual(due);
    } finally {
      release();
      await holding;
      await other.pool.end();
    }
  });

  it('does not count a run whose job already exists', async () => {
    await withOnlyOwnRows(db, [jobSchedules], async tx => {
      const kind = uniqueKind();
      const due = era();
      await saveSchedule(tx, quiet(), { key: kind, kind, payload: {}, everySeconds: 3600 }, due);
      expect(await enqueueDueSchedules(tx, quiet(), due)).toBe(1);
      await tx.update(jobSchedules).set({ nextRunAt: due }).where(eq(jobSchedules.key, kind));
      expect(await enqueueDueSchedules(tx, quiet(), due)).toBe(0);
      expect(await jobsIn(tx, kind)).toHaveLength(1);
      expect((await scheduleIn(tx, kind)).nextRunAt).toEqual(later(due, HOUR));
    });
  });
});

describe('isolated queue tests', () => {
  it('let a worker that holds its schedules finish queuing their jobs, instead of deadlocking with it', async () => {
    const name = `clientsearch-test-${randomUUID()}`;
    const isolated = appConnection(name);
    const observer = appConnection();
    try {
      let insert!: () => void;
      const inserting = new Promise<void>(resolve => (insert = resolve));
      let held!: () => void;
      const holding = new Promise<void>(resolve => (held = resolve));
      // The same locks as queuing due schedules: the schedules it read first, then a new job.
      const queuing = db.transaction(async tx => {
        await tx.select().from(jobSchedules).where(sql`false`).for('update', { skipLocked: true });
        held();
        await inserting;
        await enqueueJob(tx, quiet(), { kind: uniqueKind(), payload: {}, runAt: era() });
      });
      await holding;
      const isolating = withOnlyOwnRows(isolated.db, [], async () => {});
      await expect.poll(() => sessionsWaitingForLock(observer.db, name, jobSchedules), { timeout: 5000 }).toBe(1);
      insert();
      await Promise.all([queuing, isolating]);
    } finally {
      await isolated.pool.end();
      await observer.pool.end();
    }
  });
});
