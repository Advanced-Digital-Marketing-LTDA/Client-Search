import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';
import type { Database } from '../db/client.js';
import { HEARTBEAT_MS, recordHeartbeat } from './heartbeat.js';
import { claimJob, completeJob, failAbandonedJobs, failJob, type ClaimedJob } from './queue.js';
import { enqueueDueSchedules, saveSchedule, type Schedule } from './schedules.js';

/** How long a worker holds a job before another may take it; a handler is stopped when its job's lease runs out. */
export const LEASE_MS = 5 * 60_000;
/** How long the worker waits before looking again when no job is due. */
export const IDLE_POLL_MS = 5_000;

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
  clock?: () => Date;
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
  const { db, logger, workerId, handlers, stop } = options;
  const clock = options.clock ?? (() => new Date());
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
  logger.info({ workerId, kinds, schedules: options.schedules.map(schedule => schedule.key) }, 'Worker started');

  // A heartbeat that fails stops the worker, so its failure is never only a line in the logs.
  const broken = new AbortController();
  const beating = setInterval(() => {
    beat(clock()).catch((err: unknown) => {
      logger.error({ err, workerId }, 'Heartbeat failed; stopping the worker');
      broken.abort(err);
    });
  }, options.heartbeatMs ?? HEARTBEAT_MS);
  const idle = AbortSignal.any([stop, broken.signal]);
  try {
    while (!idle.aborted) {
      const now = clock();
      await failAbandonedJobs(db, logger, now);
      await enqueueDueSchedules(db, logger, now);
      const job = await claimJob(db, logger, { workerId, kinds, now, leaseMs });
      if (job) await runJob(db, logger, handlers[job.kind]!, job, clock);
      else await idleFor(idlePollMs, idle);
    }
    if (broken.signal.aborted) throw broken.signal.reason;
  } catch (err) {
    logger.error({ err, workerId }, 'Worker stopped by a failure');
    throw err;
  } finally {
    clearInterval(beating);
  }
  logger.info({ workerId }, 'Worker stopped');
}

// Stryker disable BlockStatement: the timer rejects only when the signal aborts, so an emptied catch block behaves the same.
/** Waits before looking for work again, ending early, without an error, when the worker is told to stop. */
async function idleFor(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, { signal });
  } catch (err) {
    // Stryker disable next-line ConditionalExpression: as above, a rethrow of any other error is unreachable.
    if (!signal.aborted) throw err;
  }
}
// Stryker restore BlockStatement

/** Runs one claimed job and records how it ended. A handler failure is recorded on the job, not thrown. */
async function runJob(db: Database, logger: Logger, handler: JobHandler, job: ClaimedJob, clock: () => Date): Promise<void> {
  const jobLogger = logger.child({ jobId: job.id, kind: job.kind, attempt: job.attempt });
  const now = clock();
  const signal = AbortSignal.timeout(Math.max(0, job.lockedUntil.getTime() - now.getTime()));
  jobLogger.debug('Job started');
  try {
    await handler(job.payload, { job, logger: jobLogger, now, signal });
  } catch (err) {
    await failJob(db, logger, job, err, clock());
    return;
  }
  await completeJob(db, logger, job, clock());
}
