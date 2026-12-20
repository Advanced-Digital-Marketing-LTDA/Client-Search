import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { jobs, jobSchedules, workerHeartbeats } from '../db/schema.js';
import { appConnection } from '../testing/database.js';
import { earlierEachTime, uniqueKind } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { enqueueJob } from './queue.js';
import { runWorker, type JobContext, type JobHandler, type WorkerOptions } from './worker.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const era = earlierEachTime(new Date('2399-01-01T00:00:00.000Z'));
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
    expect(lines[0]).toMatchObject({ level: 10, msg: 'Heartbeat recorded' });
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
  }, 2_000);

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
    expect((await rowOf(id)).lastError).toMatch(/timed? ?out/i);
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
    await expect(running).rejects.toThrow();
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
    await expect(running).rejects.toThrow();
    const lines = logs.lines();
    expect(lines).toContainEqual(expect.objectContaining({ level: 50, msg: 'Heartbeat failed; stopping the worker', workerId: 'failing-heartbeat' }));
    expect(lines.at(-1)).toMatchObject({ level: 50, msg: 'Worker stopped by a failure' });
    expect(beats.length).toBeGreaterThanOrEqual(2);
  });
});
