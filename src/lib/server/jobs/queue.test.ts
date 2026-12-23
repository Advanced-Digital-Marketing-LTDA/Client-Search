import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { jobs, jobSchedules } from '../db/schema.js';
import type { Queryable } from '../db/client.js';
import { appConnection } from '../testing/database.js';
import { earlierEachTime, uniqueKind, withOnlyOwnRows } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { claimJob, completeJob, DEFAULT_MAX_ATTEMPTS, enqueueJob, ERROR_TEXT_LIMIT, failAbandonedJobs, failJob, FIRST_RETRY_MS, LONGEST_RETRY_MS, reportUnhandledWork, retryDelayMs } from './queue.js';
import { saveSchedule } from './schedules.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const era = earlierEachTime(new Date('2799-01-01T00:00:00.000Z'));
const quiet = () => captureLogs().logger;
const MINUTE = 60_000;
const later = (at: Date, ms: number) => new Date(at.getTime() + ms);
const rowOf = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const claim = (kind: string, now: Date, workerId = 'worker-a', leaseMs = MINUTE, logger = quiet()) => claimJob(db, logger, { workerId, kinds: [kind], now, leaseMs });
const claimIn = (tx: Queryable, kind: string, now: Date, workerId: string) => claimJob(tx, quiet(), { workerId, kinds: [kind], now, leaseMs: MINUTE });
const rowIn = async (tx: Queryable, id: string) => (await tx.select().from(jobs).where(eq(jobs.id, id)))[0]!;

describe('retryDelayMs', () => {
  it('waits 30 seconds after the first attempt and doubles each time up to an hour', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map(retryDelayMs)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000]);
  });

  it('never waits less than before or more than the longest wait', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000 }), attempt => {
        expect(retryDelayMs(attempt + 1)).toBeGreaterThanOrEqual(retryDelayMs(attempt));
        expect(retryDelayMs(attempt)).toBeLessThanOrEqual(LONGEST_RETRY_MS);
        expect(retryDelayMs(attempt)).toBeGreaterThanOrEqual(FIRST_RETRY_MS);
      })
    );
  });
});

describe('enqueueJob', () => {
  it('queues a job to run at its time with the default number of attempts', async () => {
    const kind = uniqueKind();
    const runAt = era();
    const logs = captureLogs();
    const id = await enqueueJob(db, logs.logger, { kind, payload: { searchId: 'a' }, runAt });
    expect(await rowOf(id!)).toMatchObject({ kind, payload: { searchId: 'a' }, runAt, status: 'queued', attempts: 0, maxAttempts: DEFAULT_MAX_ATTEMPTS, dedupeKey: null, lockedBy: null, lockedUntil: null, finishedAt: null });
    expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Job queued', jobId: id, kind }]);
  });

  it('queues work with a dedupe key once, however often it is asked for', async () => {
    const kind = uniqueKind();
    const dedupeKey = `run:${kind}`;
    const runAt = era();
    const logs = captureLogs();
    const ids = await Promise.all([1, 2, 3].map(() => enqueueJob(db, logs.logger, { kind, payload: {}, runAt, dedupeKey, maxAttempts: 2 })));
    expect(ids.filter(id => id !== undefined)).toHaveLength(1);
    expect(await db.select({ maxAttempts: jobs.maxAttempts }).from(jobs).where(eq(jobs.kind, kind))).toEqual([{ maxAttempts: 2 }]);
    expect(logs.lines().filter(line => line.msg === 'Job not queued: one with this dedupe key already exists')).toMatchObject([
      { level: 20, kind, dedupeKey },
      { level: 20, kind, dedupeKey }
    ]);
  });
});

describe('claimJob', () => {
  it('takes the oldest due job of its kinds under a lease, and nothing that is not due or of another kind', async () => {
    const kind = uniqueKind();
    const now = era();
    const oldest = await enqueueJob(db, quiet(), { kind, payload: { n: 1 }, runAt: later(now, -2 * MINUTE) });
    const newer = await enqueueJob(db, quiet(), { kind, payload: { n: 2 }, runAt: later(now, -MINUTE) });
    await enqueueJob(db, quiet(), { kind, payload: { n: 3 }, runAt: later(now, 1) });
    await enqueueJob(db, quiet(), { kind: uniqueKind(), payload: {}, runAt: later(now, -3 * MINUTE) });
    const logs = captureLogs();
    const first = await claim(kind, now, 'worker-a', 5 * MINUTE, logs.logger);
    expect(first).toEqual({ id: oldest, kind, payload: { n: 1 }, attempt: 1, maxAttempts: DEFAULT_MAX_ATTEMPTS, lockedBy: 'worker-a', lockedUntil: later(now, 5 * MINUTE) });
    expect(await rowOf(oldest!)).toMatchObject({ status: 'running', attempts: 1, lockedBy: 'worker-a', lockedUntil: later(now, 5 * MINUTE) });
    expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Job claimed', jobId: oldest, attempt: 1 }]);
    expect((await claim(kind, now))?.id).toBe(newer);
    expect(await claim(kind, now)).toBeUndefined();
  });

  it('gives each of several workers asking at once a different job', async () => {
    const kind = uniqueKind();
    const now = era();
    const queued = await Promise.all([1, 2, 3].map(n => enqueueJob(db, quiet(), { kind, payload: { n }, runAt: later(now, -n) })));
    const claimed = await Promise.all(['a', 'b', 'c', 'd'].map(worker => claim(kind, now, worker)));
    expect(claimed.filter(job => job === undefined)).toHaveLength(1);
    expect(new Set(claimed.map(job => job?.id).filter(Boolean))).toEqual(new Set(queued));
  });

  it('skips a job another worker is in the middle of taking, rather than waiting for it', async () => {
    const kind = uniqueKind();
    const now = era();
    const held = (await enqueueJob(db, quiet(), { kind, payload: {}, runAt: later(now, -2) }))!;
    const free = (await enqueueJob(db, quiet(), { kind, payload: {}, runAt: later(now, -1) }))!;
    const other = appConnection();
    let release!: () => void;
    const releasing = new Promise<void>(resolve => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>(resolve => (locked = resolve));
    const holding = other.db.transaction(async tx => {
      await tx.select().from(jobs).where(eq(jobs.id, held)).for('update');
      locked();
      await releasing;
    });
    await isLocked;
    try {
      expect((await claim(kind, now))?.id).toBe(free);
    } finally {
      release();
      await holding;
      await other.pool.end();
    }
    expect((await claim(kind, now))?.id).toBe(held);
  });

  it('takes a job again once the lease of a worker that stopped runs out, and that worker can no longer finish it', async () => {
    const kind = uniqueKind();
    const now = era();
    await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now });
    const first = (await claim(kind, now, 'worker-a', MINUTE))!;
    expect(await claim(kind, later(now, MINUTE), 'worker-b')).toBeUndefined();
    const logs = captureLogs();
    const second = await claim(kind, later(now, MINUTE + 1), 'worker-b', MINUTE, logs.logger);
    expect(second).toMatchObject({ id: first.id, attempt: 2, lockedBy: 'worker-b' });
    expect(logs.lines()[0]).toMatchObject({ level: 40, msg: 'Job taken again: the worker running it stopped before its lease ran out', jobId: first.id, attempt: 2 });
    const lost = captureLogs();
    expect(await completeJob(db, lost.logger, first, later(now, 2 * MINUTE))).toBe(false);
    expect(lost.lines()).toMatchObject([{ level: 40, msg: 'Job finished after its lease was lost; another worker may run it again', jobId: first.id }]);
    expect(await rowOf(first.id)).toMatchObject({ status: 'running', lockedBy: 'worker-b' });
  });

  // Failing abandoned jobs reaches every file's rows, so these counts run with only this test's own jobs in view.
  it('does not take a job again after its last attempt; failing abandoned jobs marks it failed', async () => {
    await withOnlyOwnRows(db, [jobs], async tx => {
      const kind = uniqueKind();
      const now = era();
      const id = (await enqueueJob(tx, quiet(), { kind, payload: {}, runAt: now, maxAttempts: 1 }))!;
      await claimIn(tx, kind, now, 'worker-a');
      const after = later(now, 2 * MINUTE);
      expect(await claimIn(tx, kind, after, 'worker-b')).toBeUndefined();
      expect(await failAbandonedJobs(tx, quiet(), later(now, MINUTE))).toBe(0);
      const logs = captureLogs();
      expect(await failAbandonedJobs(tx, logs.logger, after)).toBe(1);
      expect(await rowIn(tx, id)).toMatchObject({ status: 'failed', lockedBy: null, lockedUntil: null, finishedAt: after, lastError: 'The worker running its last attempt stopped before finishing it' });
      expect(logs.lines()).toMatchObject([{ level: 50, msg: 'Job failed: the worker running its last attempt stopped', jobId: id, kind, attempts: 1 }]);
      expect(await failAbandonedJobs(tx, quiet(), after)).toBe(0);
    });
  });

  it('says the job was marked failed, not that it may run again, when its last attempt finishes after the sweep', async () => {
    await withOnlyOwnRows(db, [jobs], async tx => {
      const kind = uniqueKind();
      const now = era();
      await enqueueJob(tx, quiet(), { kind, payload: {}, runAt: now, maxAttempts: 1 });
      const job = (await claimIn(tx, kind, now, 'worker-a'))!;
      const after = later(now, 2 * MINUTE);
      expect(await failAbandonedJobs(tx, quiet(), after)).toBe(1);
      const done = captureLogs();
      expect(await completeJob(tx, done.logger, job, after)).toBe(false);
      expect(done.lines()).toMatchObject([{ level: 40, msg: 'Job finished after its last attempt ran past its lease and was marked failed', jobId: job.id, kind }]);
      const failed = captureLogs();
      expect(await failJob(tx, failed.logger, job, new Error('late'), after)).toBe('lost');
      expect(failed.lines()).toMatchObject([{ level: 50, msg: 'Job attempt failed after its last attempt ran past its lease and was marked failed', jobId: job.id, err: { message: 'late' } }]);
      expect(await rowIn(tx, job.id)).toMatchObject({ status: 'failed', lastError: 'The worker running its last attempt stopped before finishing it' });
      await tx.delete(jobs).where(eq(jobs.id, job.id));
      await expect(completeJob(tx, quiet(), job, after)).rejects.toThrow(`Job ${job.id} no longer exists, so how its attempt ended cannot be recorded`);
    });
  });

  it('leaves a job with attempts left to be taken again rather than failing it', async () => {
    await withOnlyOwnRows(db, [jobs], async tx => {
      const kind = uniqueKind();
      const now = era();
      const id = (await enqueueJob(tx, quiet(), { kind, payload: {}, runAt: now, maxAttempts: 2 }))!;
      await claimIn(tx, kind, now, 'worker-a');
      expect(await failAbandonedJobs(tx, quiet(), later(now, 2 * MINUTE))).toBe(0);
      expect(await rowIn(tx, id)).toMatchObject({ status: 'running', attempts: 1 });
    });
  });
});

describe('completeJob', () => {
  it('marks the job done and releases its lease', async () => {
    const kind = uniqueKind();
    const now = era();
    await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now });
    const job = (await claim(kind, now))!;
    const logs = captureLogs();
    expect(await completeJob(db, logs.logger, job, later(now, 5))).toBe(true);
    expect(await rowOf(job.id)).toMatchObject({ status: 'done', lockedBy: null, lockedUntil: null, finishedAt: later(now, 5) });
    expect(logs.lines()).toMatchObject([{ level: 30, msg: 'Job done', jobId: job.id, kind, attempt: 1 }]);
    expect(await completeJob(db, quiet(), job, later(now, 6))).toBe(false);
  });
});

describe('failJob', () => {
  it('queues the job again after a growing wait, then marks it failed on its last attempt', async () => {
    const kind = uniqueKind();
    const now = era();
    await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now, maxAttempts: 3 });
    const first = (await claim(kind, now))!;
    const logs = captureLogs();
    expect(await failJob(db, logs.logger, first, new Error('provider answered 502'), now)).toBe('retry');
    expect(await rowOf(first.id)).toMatchObject({ status: 'queued', runAt: later(now, 30_000), lastError: 'provider answered 502', lockedBy: null, lockedUntil: null, finishedAt: null });
    expect(logs.lines()).toMatchObject([{ level: 50, msg: 'Job attempt failed; it will run again', jobId: first.id, attempt: 1, maxAttempts: 3, retryAt: later(now, 30_000).toISOString(), err: { message: 'provider answered 502' } }]);
    expect(await claim(kind, later(now, 29_999))).toBeUndefined();
    const second = (await claim(kind, later(now, 30_000)))!;
    expect(await failJob(db, quiet(), second, { status: 502, body: 'bad gateway' }, later(now, 30_000))).toBe('retry');
    expect(await rowOf(first.id)).toMatchObject({ runAt: later(now, 90_000), lastError: "{ status: 502, body: 'bad gateway' }" });
    const third = (await claim(kind, later(now, 90_000)))!;
    const final = captureLogs();
    expect(await failJob(db, final.logger, third, new Error('x'.repeat(ERROR_TEXT_LIMIT + 1)), later(now, 90_001))).toBe('failed');
    expect(await rowOf(first.id)).toMatchObject({ status: 'failed', attempts: 3, finishedAt: later(now, 90_001), lastError: 'x'.repeat(ERROR_TEXT_LIMIT), lockedBy: null });
    expect(final.lines()).toMatchObject([{ level: 50, msg: 'Job failed on its last attempt', attempt: 3 }]);
  });

  it('changes nothing for a job whose lease another worker took', async () => {
    const kind = uniqueKind();
    const now = era();
    await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now });
    const first = (await claim(kind, now, 'worker-a', MINUTE))!;
    await claim(kind, later(now, MINUTE + 1), 'worker-b');
    const logs = captureLogs();
    expect(await failJob(db, logs.logger, first, new Error('late'), later(now, 2 * MINUTE))).toBe('lost');
    expect(await rowOf(first.id)).toMatchObject({ status: 'running', lockedBy: 'worker-b', lastError: null });
    expect(logs.lines()).toMatchObject([{ level: 50, msg: 'Job attempt failed after its lease was lost; another worker may run it again' }]);
  });
});

describe('reportUnhandledWork', () => {
  it('logs queued jobs and schedules of kinds the worker cannot run, and stays quiet about the rest', async () => {
    await withOnlyOwnRows(db, [jobs, jobSchedules], async tx => {
      const [handled, orphan, retired] = [uniqueKind(), uniqueKind(), uniqueKind()];
      const now = era();
      for (const kind of [handled, orphan, orphan]) await enqueueJob(tx, quiet(), { kind, payload: {}, runAt: now });
      const finished = (await enqueueJob(tx, quiet(), { kind: retired, payload: {}, runAt: now }))!;
      await tx.update(jobs).set({ status: 'done', finishedAt: now }).where(eq(jobs.id, finished));
      await saveSchedule(tx, quiet(), { key: `old-${retired}`, kind: retired, payload: {}, everySeconds: 60 }, now);
      await saveSchedule(tx, quiet(), { key: `new-${handled}`, kind: handled, payload: {}, everySeconds: 60 }, now);
      const logs = captureLogs();
      expect(await reportUnhandledWork(tx, logs.logger, [handled])).toEqual({ jobs: 2, schedules: 1 });
      expect(logs.lines()).toMatchObject([
        { level: 50, msg: 'Queued jobs of a kind no worker handles; they will not run', kind: orphan, waiting: 2 },
        { level: 50, msg: 'A schedule runs a kind no worker handles; its jobs will not run', schedule: `old-${retired}`, kind: retired },
        { level: 20, msg: 'Checked for work no worker handles', kinds: [handled], unhandledKinds: 1, unhandledSchedules: 1 }
      ]);
      expect(await reportUnhandledWork(tx, quiet(), [handled, orphan, retired])).toEqual({ jobs: 0, schedules: 0 });
      expect(await reportUnhandledWork(tx, quiet(), [])).toEqual({ jobs: 3, schedules: 2 });
    });
  });
});
