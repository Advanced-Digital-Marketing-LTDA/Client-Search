import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';
import type { Database } from '../db/client.js';
import { HEARTBEAT_MS, recordHeartbeat } from './heartbeat.js';
import { claimJob, completeJob, failAbandonedJobs, failJob, reportUnhandledWork, type ClaimedJob } from './queue.js';
import { enqueueDueSchedules, saveSchedule, type Schedule } from './schedules.js';

/** How long a worker holds a job before another may take it; a handler is stopped when its job's lease runs out. */
export const LEASE_MS = 5 * 60_000;
/** How long the worker waits before looking again when no job is due. */
export const IDLE_POLL_MS = 5_000;
/** How often the worker says which queued work no worker handles. */
export const UNHANDLED_REPORT_MS = 3_600_000;

export interface JobContext {
  job: ClaimedJob;
  logger: Logger;
  /** The worker's clock when the job started; jobs read the time from here, never from the system clock. */
  now: Date;
  /** Aborts when the job's lease runs out, after which another worker may take the job. */
  signal: AbortSignal;
}

/** Runs one job. It must be safe to run again for the same job, because a job whose lease is lost runs twice. */
export type JobHandler = (payload: unknown, context: JobContext) => Promise<void>;

export interface WorkerOptions {
  db: Database;
  logger: Logger;
  workerId: string;
  handlers: Readonly<Record<string, JobHandler>>;
  schedules: readonly Schedule[];
  /** Stops the worker once the job it is running, if any, is finished. */
  stop: AbortSignal;
  clock: () => Date;
  idlePollMs?: number;
  heartbeatMs?: number;
  leaseMs?: number;
  /** Told the time of each heartbeat the worker records, for its own health check. */
  onHeartbeat?: (at: Date) => void;
}

/**
 * Runs jobs until `stop` aborts, then returns once the current job is finished. A failing job is recorded and retried
 * without stopping the worker; a failure of the queue itself, such as the database not answering, stops the worker by
 * rejecting, so the process exits and is restarted.
 */
export async function runWorker(options: WorkerOptions): Promise<void> {
  const { db, logger, workerId, handlers, stop, clock } = options;
  const leaseMs = options.leaseMs ?? LEASE_MS;
  const idlePollMs = options.idlePollMs ?? IDLE_POLL_MS;
  const kinds = Object.keys(handlers);
  const startedAt = clock();
  const worker = { workerId, startedAt };
  for (const schedule of options.schedules) {
    if (!handlers[schedule.kind]) throw new Error(`Schedule ${schedule.key} runs ${schedule.kind}, which the worker has no handler for`);
  }

  const beat = async (at: Date) => {
    await recordHeartbeat(db, logger, worker, at);
    options.onHeartbeat?.(at);
  };
  await beat(startedAt);
  for (const schedule of options.schedules) await saveSchedule(db, logger, schedule, startedAt);
  const reportUnhandled = unhandledReports(db, logger, kinds);
  await reportUnhandled(startedAt);
  logger.info({ workerId, kinds, schedules: options.schedules.map(schedule => schedule.key) }, 'Worker started');

  // The job being run, so a handler that hangs past its lease stops the heartbeat and the health checks fail.
  let running: ClaimedJob | undefined;
  let reportedStuck: ClaimedJob | undefined;
  // A heartbeat that fails stops the worker, so its failure is never only a line in the logs.
  const broken = new AbortController();
  let beatInFlight: Promise<void> | undefined;
  const beating = setInterval(() => {
    // A worker whose heartbeat failed is stopping: a later beat would make it look alive.
    if (broken.signal.aborted) return;
    const at = clock();
    if (running && at > running.lockedUntil) {
      if (reportedStuck !== running) logger.error({ workerId, jobId: running.id, kind: running.kind, lockedUntil: running.lockedUntil }, 'Worker stuck: a job is still running after its lease ran out; heartbeats stop until it ends');
      reportedStuck = running;
      return;
    }
    // One beat at a time: a slow database skips beats rather than queuing stale ones. The worker waits for the one
    // still being written before it says it stopped.
    if (beatInFlight) return;
    beatInFlight = beat(at)
      .catch((err: unknown) => {
        logger.error({ err, workerId }, 'Heartbeat failed; stopping the worker');
        broken.abort(err);
      })
      .finally(() => (beatInFlight = undefined));
  }, options.heartbeatMs ?? HEARTBEAT_MS);
  const idle = AbortSignal.any([stop, broken.signal]);
  try {
    try {
      while (!idle.aborted) {
        const now = clock();
        await failAbandonedJobs(db, logger, now);
        await enqueueDueSchedules(db, logger, now);
        await reportUnhandled(now);
        // A stop that came while the queue was busy takes effect before any new job is taken.
        if (idle.aborted) break;
        const job = await claimJob(db, logger, { workerId, kinds, now, leaseMs });
        if (job) {
          running = job;
          await runJob(db, logger, handlers[job.kind]!, job, clock, broken.signal);
          running = undefined;
        } else await idleFor(idlePollMs, idle);
      }
    } finally {
      clearInterval(beating);
      await beatInFlight;
    }
    if (broken.signal.aborted) throw broken.signal.reason;
  } catch (err) {
    logger.error({ err, workerId }, 'Worker stopped by a failure');
    throw err;
  }
  logger.info({ workerId }, 'Worker stopped');
}

/** Reports the work no worker handles the first time it is called, and then again once every `UNHANDLED_REPORT_MS`. */
function unhandledReports(db: Database, logger: Logger, kinds: readonly string[]): (now: Date) => Promise<void> {
  let next = -Infinity;
  return async now => {
    if (now.getTime() < next) return;
    await reportUnhandledWork(db, logger, kinds);
    next = now.getTime() + UNHANDLED_REPORT_MS;
  };
}

/** Waits before looking for work again, ending early, without an error, when the worker is told to stop. */
async function idleFor(ms: number, signal: AbortSignal): Promise<void> {
  await sleep(ms, undefined, { signal }).catch(unlessAborted(signal));
}

// Stryker disable BlockStatement,ConditionalExpression: the timer rejects only when the signal aborts, so swallowing every error behaves the same.
/** Rethrows an error, unless it is only `signal` aborting. */
const unlessAborted =
  (signal: AbortSignal) =>
  (err: unknown): void => {
    if (!signal.aborted) throw err;
  };
// Stryker restore BlockStatement,ConditionalExpression

/**
 * Runs one claimed job and records how it ended. A handler failure is recorded on the job, not thrown. The handler is
 * told to stop when its lease runs out or when the worker breaks.
 */
async function runJob(db: Database, logger: Logger, handler: JobHandler, job: ClaimedJob, clock: () => Date, broken: AbortSignal): Promise<void> {
  const jobLogger = logger.child({ jobId: job.id, kind: job.kind, attempt: job.attempt });
  const now = clock();
  const signal = AbortSignal.any([broken, AbortSignal.timeout(Math.max(0, job.lockedUntil.getTime() - now.getTime()))]);
  jobLogger.debug('Job started');
  try {
    await handler(job.payload, { job, logger: jobLogger, now, signal });
  } catch (err) {
    await failJob(db, logger, job, err, clock());
    return;
  }
  await completeJob(db, logger, job, clock());
}
