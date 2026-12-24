import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { jobs, jobSchedules, workerHeartbeats } from '../db/schema.js';
import { appConnection } from '../testing/database.js';
import { earlierEachTime, uniqueKind } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { claimJob, enqueueJob } from './queue.js';
import { runWorker, UNHANDLED_REPORT_MS, type JobContext, type JobHandler, type WorkerOptions } from './worker.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const era = earlierEachTime(new Date('2025-01-01T00:00:00.000Z'));
const quiet = () => captureLogs().logger;
const rowOf = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
/** A promise with its resolve function, for a handler to say it has started or for a test to let it finish. */
function signal<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => (resolve = done));
  return { promise, resolve };
}
/** Starts a worker on a fixed clock that polls often and beats rarely, unless the test says otherwise. */
function start(handlers: Record<string, JobHandler>, now: Date, overrides: Partial<WorkerOptions> = {}) {
  const stop = new AbortController();
  const logs = captureLogs('worker');
  const workerId = `worker-${crypto.randomUUID()}`;
  const running = runWorker({ db, logger: logs.logger, workerId, handlers, schedules: [], stop: stop.signal, clock: () => now, idlePollMs: 5, heartbeatMs: 60_000, ...overrides });
  return { running, stop: () => stop.abort(), logs, workerId };
}

describe('runWorker', () => {
  it('runs a due job with its payload, marks it done, records a heartbeat, and stops when told to', async () => {
    const kind = uniqueKind();
    const now = era();
    const id = (await enqueueJob(db, quiet(), { kind, payload: { searchId: 's1' }, runAt: now }))!;
    const seen = signal<{ payload: unknown; context: JobContext }>();
    const beats: Date[] = [];
    const worker = start({ [kind]: async (payload, context) => seen.resolve({ payload, context }) }, now, { onHeartbeat: at => beats.push(at) });
    const { payload, context } = await seen.promise;
    expect(payload).toEqual({ searchId: 's1' });
    expect(context.job).toMatchObject({ id, kind, attempt: 1, lockedBy: worker.workerId });
    expect(context.now).toEqual(now);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(context.signal.aborted).toBe(false);
    await expect.poll(async () => (await rowOf(id)).status).toBe('done');
    worker.stop();
    await worker.running;
    expect(beats).toEqual([now]);
    expect(await db.select().from(workerHeartbeats).where(eq(workerHeartbeats.workerId, worker.workerId))).toEqual([{ workerId: worker.workerId, startedAt: now, beatAt: now }]);
    const lines = worker.logs.lines();
    expect(lines[0]).toMatchObject({ level: 20, msg: 'Heartbeat recorded' });
    expect(lines).toContainEqual(expect.objectContaining({ level: 30, msg: 'Worker started', workerId: worker.workerId, kinds: [kind], schedules: [] }));
    expect(lines).toContainEqual(expect.objectContaining({ level: 20, msg: 'Job started', jobId: id, kind, attempt: 1 }));
    expect(lines.at(-1)).toMatchObject({ level: 30, msg: 'Worker stopped', workerId: worker.workerId });
  });

  it('picks up a job queued while it waits, and stops beating once stopped', async () => {
    const kind = uniqueKind();
    const now = era();
    const beats: Date[] = [];
    const ran = signal();
    const worker = start({ [kind]: async () => ran.resolve() }, now, { heartbeatMs: 10, onHeartbeat: at => beats.push(at) });
    await expect.poll(() => beats.length).toBeGreaterThan(2);
    await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now });
    await ran.promise;
    worker.stop();
    await worker.running;
    const stoppedAt = beats.length;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(beats).toHaveLength(stoppedAt);
  });

  it('says once an hour which queued jobs no worker handles, also those queued after it started', async () => {
    const base = era().getTime();
    let elapsed = 0;
    let polls = 0;
    const clock = () => {
      polls += 1;
      return new Date(base + elapsed);
    };
    const worker = start({}, new Date(base), { clock });
    await expect.poll(() => worker.logs.lines().some(line => line.msg === 'Worker started')).toBe(true);
    const orphan = uniqueKind();
    await enqueueJob(db, quiet(), { kind: orphan, payload: {}, runAt: new Date(base) });
    const reports = () => worker.logs.lines().filter(line => line.level === 50 && line.kind === orphan);
    const pollMore = async () => {
      const before = polls;
      await expect.poll(() => polls).toBeGreaterThan(before + 3);
    };
    elapsed = UNHANDLED_REPORT_MS - 1;
    await pollMore();
    expect(reports()).toEqual([]);
    for (const hours of [1, 2]) {
      elapsed = hours * UNHANDLED_REPORT_MS;
      await expect.poll(() => reports().length).toBe(hours);
      await pollMore();
      expect(reports()).toHaveLength(hours);
    }
    expect(reports()[0]).toMatchObject({ waiting: 1, msg: 'Queued jobs of a kind no worker handles; they will not run' });
    worker.stop();
    await worker.running;
    await db.delete(jobs).where(eq(jobs.kind, orphan));
  });

  it('waits for a heartbeat still being written before it says it stopped', async () => {
    const now = era();
    const beats: Date[] = [];
    const name = `worker-test-${crypto.randomUUID()}`;
    const own = appConnection(name);
    const worker = start({}, now, { db: own.db, heartbeatMs: 10, onHeartbeat: at => beats.push(at) });
    await expect.poll(() => beats.length).toBeGreaterThan(0);
    const holder = appConnection();
    const observer = appConnection();
    let commit!: () => void;
    const committing = new Promise<void>(resolve => (commit = resolve));
    const held = signal();
    const committed = holder.db.transaction(async tx => {
      await tx.select().from(workerHeartbeats).where(eq(workerHeartbeats.workerId, worker.workerId)).for('update');
      held.resolve();
      await committing;
    });
    await held.promise;
    try {
      await expect.poll(() => sessionsWaitingForLock(observer.db, name, workerHeartbeats)).toBe(1);
      // Many beat intervals later, still only the one beat waits: the others were skipped, not queued.
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(await sessionsWaitingForLock(observer.db, name, workerHeartbeats)).toBe(1);
      let stopped = false;
      void worker.running.then(() => (stopped = true));
      worker.stop();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(stopped).toBe(false);
      const before = beats.length;
      commit();
      await committed;
      await worker.running;
      expect(beats.length).toBeGreaterThan(before);
      expect(worker.logs.lines().at(-1)).toMatchObject({ msg: 'Worker stopped' });
    } finally {
      commit();
      await committed;
      await Promise.all([holder.pool.end(), observer.pool.end(), own.pool.end()]);
    }
  });

  it('waits its idle interval before it looks for work again', async () => {
    const kind = uniqueKind();
    const now = era();
    const worker = start({ [kind]: async () => {} }, now, { idlePollMs: 60_000 });
    await expect.poll(() => worker.logs.lines().some(line => line.msg === 'Worker started')).toBe(true);
    const id = (await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now }))!;
    await new Promise(resolve => setTimeout(resolve, 200));
    expect((await rowOf(id)).status).toBe('queued');
    worker.stop();
    await worker.running;
  });

  it('records a failing job for a retry and goes on to the next job', async () => {
    const kind = uniqueKind();
    const now = era();
    const failing = (await enqueueJob(db, quiet(), { kind, payload: { fail: true }, runAt: new Date(now.getTime() - 1) }))!;
    const next = (await enqueueJob(db, quiet(), { kind, payload: { fail: false }, runAt: now }))!;
    const done = signal();
    const worker = start(
      {
        [kind]: async payload => {
          if ((payload as { fail: boolean }).fail) throw new Error('search provider answered 500');
          done.resolve();
        }
      },
      now
    );
    await done.promise;
    await expect.poll(async () => (await rowOf(next)).status).toBe('done');
    worker.stop();
    await worker.running;
    expect(await rowOf(failing)).toMatchObject({ status: 'queued', attempts: 1, lastError: 'search provider answered 500', runAt: new Date(now.getTime() + 30_000) });
    expect(worker.logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Job attempt failed; it will run again', jobId: failing }));
  });

  it('finishes the job it is running before it stops', async () => {
    const kind = uniqueKind();
    const now = era();
    const id = (await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now }))!;
    const started = signal();
    const finish = signal();
    const worker = start(
      {
        [kind]: async () => {
          started.resolve();
          await finish.promise;
        }
      },
      now
    );
    await started.promise;
    worker.stop();
    let stopped = false;
    void worker.running.then(() => (stopped = true));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(stopped).toBe(false);
    finish.resolve();
    await worker.running;
    expect((await rowOf(id)).status).toBe('done');
  });

  it('stops a handler when its lease runs out, and records that attempt as failed', async () => {
    const kind = uniqueKind();
    const now = era();
    const id = (await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now }))!;
    const aborted = signal<unknown>();
    const worker = start(
      {
        [kind]: (_payload, { signal: lease }) =>
          new Promise((_resolve, reject) =>
            lease.addEventListener('abort', () => {
              aborted.resolve(lease.reason);
              reject(lease.reason);
            })
          )
      },
      now,
      { leaseMs: 30 }
    );
    expect(await aborted.promise).toMatchObject({ name: 'TimeoutError' });
    await expect.poll(async () => (await rowOf(id)).status).toBe('queued');
    worker.stop();
    await worker.running;
    expect((await rowOf(id)).lastError).toBe('The operation was aborted due to timeout');
  });

  it('saves its schedules and runs their work when due', async () => {
    const kind = uniqueKind();
    const now = era();
    const ran = signal<unknown>();
    const worker = start({ [kind]: async payload => ran.resolve(payload) }, now, { schedules: [{ key: kind, kind, payload: { sweep: true }, everySeconds: 600 }] });
    expect(await ran.promise).toEqual({ sweep: true });
    worker.stop();
    await worker.running;
    expect((await db.select().from(jobSchedules).where(eq(jobSchedules.key, kind)))[0]).toMatchObject({ kind, payload: { sweep: true }, everySeconds: 600 });
    expect(worker.logs.lines()).toContainEqual(expect.objectContaining({ msg: 'Worker started', schedules: [kind] }));
  });

  it('marks failed a job whose worker stopped during its last attempt', async () => {
    const kind = uniqueKind();
    const now = era();
    const id = (await enqueueJob(db, quiet(), { kind, payload: {}, runAt: new Date(now.getTime() - 120_000), maxAttempts: 1 }))!;
    await claimJob(db, quiet(), { workerId: 'stopped-worker', kinds: [kind], now: new Date(now.getTime() - 120_000), leaseMs: 60_000 });
    const worker = start({ [kind]: async () => undefined }, now);
    await expect.poll(async () => (await rowOf(id)).status).toBe('failed');
    worker.stop();
    await worker.running;
  });

  it('keeps beating while a job runs, and stops beating once a job hangs past its lease', async () => {
    const kind = uniqueKind();
    const base = era().getTime();
    // The test moves the worker's clock itself, so the lease runs out when the test says and not with the runner's speed.
    let elapsed = 0;
    const clock = () => new Date(base + elapsed);
    const id = (await enqueueJob(db, quiet(), { kind, payload: {}, runAt: new Date(base) }))!;
    const beats: Date[] = [];
    const hanging = signal();
    const release = signal();
    const worker = start(
      {
        [kind]: async () => {
          hanging.resolve();
          await release.promise;
        }
      },
      new Date(base),
      { clock, heartbeatMs: 10, leaseMs: 500, onHeartbeat: at => beats.push(at) }
    );
    await hanging.promise;
    const atStart = beats.length;
    await expect.poll(() => beats.length).toBeGreaterThan(atStart + 2);
    expect(worker.logs.lines().filter(line => String(line.msg).startsWith('Worker stuck'))).toEqual([]);
    elapsed = 501;
    await expect.poll(() => worker.logs.lines().filter(line => line.msg === 'Worker stuck: a job is still running after its lease ran out; heartbeats stop until it ends')).toHaveLength(1);
    // Only a beat already being written when the job ran out of lease may still land.
    const whenStuck = beats.length;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(beats.length).toBeLessThanOrEqual(whenStuck + 1);
    const { lockedUntil } = await rowOf(id);
    expect(beats.at(-1)!.getTime()).toBeLessThanOrEqual(lockedUntil!.getTime());
    expect(worker.logs.lines().filter(line => String(line.msg).startsWith('Worker stuck'))).toMatchObject([{ level: 50, workerId: worker.workerId, jobId: id, kind, lockedUntil: lockedUntil!.toISOString() }]);
    release.resolve();
    worker.stop();
    await worker.running;
  });

  it('keeps beating at the very moment a lease ends, since it has not run out yet', async () => {
    const kind = uniqueKind();
    const now = era();
    await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now });
    const beats: Date[] = [];
    const running = signal();
    const release = signal();
    const worker = start(
      {
        [kind]: async () => {
          running.resolve();
          await release.promise;
        }
      },
      now,
      { heartbeatMs: 10, leaseMs: 0, onHeartbeat: at => beats.push(at) }
    );
    await running.promise;
    const atStart = beats.length;
    await expect.poll(() => beats.length).toBeGreaterThan(atStart + 2);
    expect(worker.logs.lines().filter(line => String(line.msg).startsWith('Worker stuck'))).toEqual([]);
    release.resolve();
    worker.stop();
    await worker.running;
  });

  it('refuses to start with a schedule for work it has no handler for', async () => {
    const kind = uniqueKind();
    const worker = start({}, era(), { schedules: [{ key: kind, kind, payload: {}, everySeconds: 60 }] });
    await expect(worker.running).rejects.toThrow(`Schedule ${kind} runs ${kind}, which the worker has no handler for`);
    expect(await db.select().from(jobSchedules).where(eq(jobSchedules.key, kind))).toEqual([]);
  });

  it('stops with the error when the queue itself fails', async () => {
    const own = appConnection();
    const kind = uniqueKind();
    const now = era();
    await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now });
    const stop = new AbortController();
    const logs = captureLogs('worker');
    const running = runWorker({ db: own.db, logger: logs.logger, workerId: 'failing-queue', handlers: { [kind]: () => own.pool.end() }, schedules: [], stop: stop.signal, clock: () => now, idlePollMs: 5, heartbeatMs: 60_000 });
    await expect(running).rejects.toMatchObject({ cause: { message: 'Cannot use a pool after calling end on the pool' } });
    expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Worker stopped by a failure', workerId: 'failing-queue' });
  });

  it('stops with the error when its heartbeat fails', async () => {
    const own = appConnection();
    const stop = new AbortController();
    const logs = captureLogs('worker');
    const now = era();
    const beats: Date[] = [];
    const running = runWorker({
      db: own.db,
      logger: logs.logger,
      workerId: 'failing-heartbeat',
      handlers: {},
      schedules: [],
      stop: stop.signal,
      clock: () => now,
      idlePollMs: 60_000,
      heartbeatMs: 20,
      onHeartbeat: at => {
        beats.push(at);
        if (beats.length === 2) void own.pool.end();
      }
    });
    await expect(running).rejects.toMatchObject({ cause: { message: 'Cannot use a pool after calling end on the pool' } });
    const lines = logs.lines();
    expect(lines).toContainEqual(expect.objectContaining({ level: 50, msg: 'Heartbeat failed; stopping the worker', workerId: 'failing-heartbeat' }));
    expect(lines.at(-1)).toMatchObject({ level: 50, msg: 'Worker stopped by a failure' });
    expect(beats.length).toBeGreaterThanOrEqual(2);
  });

  it('tells the running job to stop and beats no more once a heartbeat fails', async () => {
    const own = appConnection();
    const kind = uniqueKind();
    const now = era();
    await enqueueJob(own.db, quiet(), { kind, payload: {}, runAt: now });
    const stop = new AbortController();
    const logs = captureLogs('worker');
    const told = signal<unknown>();
    const running = runWorker({
      db: own.db,
      logger: logs.logger,
      workerId: `failing-heartbeat-${kind}`,
      handlers: {
        [kind]: async (_payload, { signal: jobSignal }) => {
          // Started, so the pool can go; then wait to be told to stop, taking a while to clean up as a real job would.
          void own.pool.end();
          await new Promise(resolve => jobSignal.addEventListener('abort', resolve, { once: true }));
          told.resolve(jobSignal.reason);
          await new Promise(resolve => setTimeout(resolve, 100));
          throw jobSignal.reason;
        }
      },
      schedules: [],
      stop: stop.signal,
      clock: () => now,
      idlePollMs: 5,
      heartbeatMs: 10
    });
    expect(await told.promise).toMatchObject({ cause: { message: 'Cannot use a pool after calling end on the pool' } });
    await expect(running).rejects.toMatchObject({ cause: { message: 'Cannot use a pool after calling end on the pool' } });
    expect(logs.lines().filter(line => line.msg === 'Heartbeat failed; stopping the worker')).toHaveLength(1);
  });

  it('takes no new job when told to stop while it was queuing scheduled work', async () => {
    const kind = uniqueKind();
    const now = era();
    let ran = false;
    const name = `worker-test-${crypto.randomUUID()}`;
    const own = appConnection(name);
    const worker = start({ [kind]: async () => void (ran = true) }, now, { db: own.db, idlePollMs: 200 });
    await expect.poll(() => worker.logs.lines().some(line => line.msg === 'Worker started')).toBe(true);
    const holder = appConnection();
    const observer = appConnection();
    let commit!: () => void;
    const committing = new Promise<void>(resolve => (commit = resolve));
    const held = signal();
    // Holding the schedules table makes the worker's next look for due schedules wait, with the stop arriving meanwhile.
    const committed = holder.db.transaction(async tx => {
      await tx.execute(sql`lock table job_schedules in access exclusive mode`);
      held.resolve();
      await committing;
    });
    try {
      await held.promise;
      const id = (await enqueueJob(db, quiet(), { kind, payload: {}, runAt: now }))!;
      await expect.poll(() => sessionsWaitingForLock(observer.db, name, jobSchedules), { timeout: 2000 }).toBe(1);
      worker.stop();
      commit();
      await committed;
      await worker.running;
      expect(ran).toBe(false);
      expect((await rowOf(id)).status).toBe('queued');
    } finally {
      commit();
      await committed;
      await Promise.all([holder.pool.end(), observer.pool.end(), own.pool.end()]);
    }
  });
});
