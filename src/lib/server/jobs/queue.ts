import { inspect } from 'node:util';
import { and, count, eq, inArray, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { jobs, jobSchedules } from '../db/schema.js';

/** How many times a job runs before it is marked failed, unless its kind asks for another number. */
export const DEFAULT_MAX_ATTEMPTS = 5;
/** The wait before the first retry; each later retry waits twice as long as the one before. */
export const FIRST_RETRY_MS = 30_000;
/** The longest wait between two attempts. */
export const LONGEST_RETRY_MS = 3_600_000;
/** The most of an error message kept on the job row; the full error is in the logs. */
export const ERROR_TEXT_LIMIT = 2_000;

export interface NewJob {
  kind: string;
  payload: unknown;
  runAt: Date;
  /** Makes a second enqueue of the same work a no-op, such as one run of a schedule. */
  dedupeKey?: string;
  maxAttempts?: number;
}

export interface ClaimedJob {
  id: string;
  kind: string;
  payload: unknown;
  /** This attempt's number, counting from 1. */
  attempt: number;
  maxAttempts: number;
  lockedBy: string;
  lockedUntil: Date;
}

/** The wait before retrying a job whose attempt number `attempt` (from 1) just failed. */
export function retryDelayMs(attempt: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** (attempt - 1), LONGEST_RETRY_MS);
}

/** Adds a job to the queue. Returns its id, or undefined when a job with the same dedupe key already exists. */
export async function enqueueJob(db: Queryable, logger: Logger, job: NewJob): Promise<string | undefined> {
  const [row] = await db
    .insert(jobs)
    .values({ kind: job.kind, payload: job.payload, runAt: job.runAt, dedupeKey: job.dedupeKey ?? null, maxAttempts: job.maxAttempts ?? DEFAULT_MAX_ATTEMPTS })
    .onConflictDoNothing()
    .returning({ id: jobs.id });
  if (row) logger.debug({ jobId: row.id, kind: job.kind, runAt: job.runAt, dedupeKey: job.dedupeKey }, 'Job queued');
  else logger.debug({ kind: job.kind, dedupeKey: job.dedupeKey }, 'Job not queued: one with this dedupe key already exists');
  return row?.id;
}

/**
 * Takes the oldest due job of one of the given kinds under a lease until `now + leaseMs`, skipping jobs other workers
 * hold. A running job whose lease ran out is taken again, because the worker that held it stopped before finishing.
 */
export async function claimJob(db: Queryable, logger: Logger, worker: { workerId: string; kinds: readonly string[]; now: Date; leaseMs: number }): Promise<ClaimedJob | undefined> {
  const { workerId, kinds, now } = worker;
  const due = db.$with('due').as(
    db
      .select({ id: jobs.id, was: jobs.status })
      .from(jobs)
      .where(
        and(
          inArray(jobs.kind, [...kinds]),
          lt(jobs.attempts, jobs.maxAttempts),
          or(and(eq(jobs.status, 'queued'), lte(jobs.runAt, now)), and(eq(jobs.status, 'running'), lt(jobs.lockedUntil, now)))
        )
      )
      .orderBy(jobs.runAt)
      .limit(1)
      .for('update', { skipLocked: true })
  );
  const [row] = await db
    .with(due)
    .update(jobs)
    .set({ status: 'running', lockedBy: workerId, lockedUntil: new Date(now.getTime() + worker.leaseMs), attempts: sql`${jobs.attempts} + 1` })
    .from(due)
    .where(eq(jobs.id, due.id))
    .returning({ id: jobs.id, kind: jobs.kind, payload: jobs.payload, attempt: jobs.attempts, maxAttempts: jobs.maxAttempts, lockedUntil: jobs.lockedUntil, was: due.was });
  if (!row) return undefined;
  const { was, lockedUntil, ...job } = row;
  if (was === 'running') logger.warn({ jobId: job.id, kind: job.kind, attempt: job.attempt }, 'Job taken again: the worker running it stopped before its lease ran out');
  logger.debug({ jobId: job.id, kind: job.kind, attempt: job.attempt, lockedUntil }, 'Job claimed');
  return { ...job, lockedBy: workerId, lockedUntil: lockedUntil! };
}

/**
 * Marks failed every running job whose lease ran out on its last attempt: the worker running it stopped, and no
 * attempt is left to take it again. Returns how many were marked.
 */
export async function failAbandonedJobs(db: Queryable, logger: Logger, now: Date): Promise<number> {
  const failed = await db
    .update(jobs)
    .set({ status: 'failed', lockedBy: null, lockedUntil: null, finishedAt: now, lastError: 'The worker running its last attempt stopped before finishing it' })
    .where(and(eq(jobs.status, 'running'), lt(jobs.lockedUntil, now), sql`${jobs.attempts} >= ${jobs.maxAttempts}`))
    .returning({ id: jobs.id, kind: jobs.kind, attempts: jobs.attempts });
  for (const job of failed) logger.error({ jobId: job.id, kind: job.kind, attempts: job.attempts }, 'Job failed: the worker running its last attempt stopped');
  return failed.length;
}

/** Where a job is still this worker's: running, and leased to it. */
const heldBy = (job: ClaimedJob) => and(eq(jobs.id, job.id), eq(jobs.status, 'running'), eq(jobs.lockedBy, job.lockedBy));

/**
 * Whether a job that is no longer this worker's was marked failed when its last attempt ran past its lease, rather
 * than taken by another worker. A job that no longer exists at all is an error.
 */
async function markedFailed(db: Queryable, job: ClaimedJob): Promise<boolean> {
  const row = (await db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, job.id)))[0];
  if (!row) throw new Error(`Job ${job.id} no longer exists, so how its attempt ended cannot be recorded`);
  return row.status === 'failed';
}

/** Marks a job done. Returns false, and logs why, when the job is no longer this worker's. */
export async function completeJob(db: Queryable, logger: Logger, job: ClaimedJob, now: Date): Promise<boolean> {
  const done = await db.update(jobs).set({ status: 'done', lockedBy: null, lockedUntil: null, finishedAt: now }).where(heldBy(job)).returning({ id: jobs.id });
  if (done.length === 0) {
    const fields = { jobId: job.id, kind: job.kind, attempt: job.attempt };
    if (await markedFailed(db, job)) logger.warn(fields, 'Job finished after its last attempt ran past its lease and was marked failed');
    else logger.warn(fields, 'Job finished after its lease was lost; another worker may run it again');
    return false;
  }
  logger.info({ jobId: job.id, kind: job.kind, attempt: job.attempt }, 'Job done');
  return true;
}

/**
 * Records a failed attempt: the job goes back in the queue after a growing wait, or is marked failed on its last
 * attempt. Returns what happened, or 'lost', logging why, when the job is no longer this worker's.
 */
export async function failJob(db: Queryable, logger: Logger, job: ClaimedJob, err: unknown, now: Date): Promise<'retry' | 'failed' | 'lost'> {
  const lastError = (err instanceof Error ? err.message : inspect(err)).slice(0, ERROR_TEXT_LIMIT);
  const final = job.attempt >= job.maxAttempts;
  const changed = await db
    .update(jobs)
    .set(
      final
        ? { status: 'failed', lockedBy: null, lockedUntil: null, finishedAt: now, lastError }
        : { status: 'queued', lockedBy: null, lockedUntil: null, runAt: new Date(now.getTime() + retryDelayMs(job.attempt)), lastError }
    )
    .where(heldBy(job))
    .returning({ id: jobs.id, runAt: jobs.runAt });
  const fields = { err, jobId: job.id, kind: job.kind, attempt: job.attempt, maxAttempts: job.maxAttempts };
  if (changed.length === 0) {
    if (await markedFailed(db, job)) logger.error(fields, 'Job attempt failed after its last attempt ran past its lease and was marked failed');
    else logger.error(fields, 'Job attempt failed after its lease was lost; another worker may run it again');
    return 'lost';
  }
  if (final) {
    logger.error(fields, 'Job failed on its last attempt');
    return 'failed';
  }
  logger.error({ ...fields, retryAt: changed[0]!.runAt }, 'Job attempt failed; it will run again');
  return 'retry';
}

/**
 * Logs, as errors, queued jobs and schedules of kinds this worker has no handler for: no worker takes them, so they
 * would otherwise wait unseen. Returns how many of each it found.
 */
export async function reportUnhandledWork(db: Queryable, logger: Logger, kinds: readonly string[]): Promise<{ jobs: number; schedules: number }> {
  const queued = await db
    .select({ kind: jobs.kind, count: count() })
    .from(jobs)
    .where(and(eq(jobs.status, 'queued'), notInArray(jobs.kind, [...kinds])))
    .groupBy(jobs.kind);
  const scheduled = await db.select({ key: jobSchedules.key, kind: jobSchedules.kind }).from(jobSchedules).where(notInArray(jobSchedules.kind, [...kinds]));
  for (const { kind, count: waiting } of queued) logger.error({ kind, waiting }, 'Queued jobs of a kind no worker handles; they will not run');
  for (const { key, kind } of scheduled) logger.error({ schedule: key, kind }, 'A schedule runs a kind no worker handles; its jobs will not run');
  logger.debug({ kinds, unhandledKinds: queued.length, unhandledSchedules: scheduled.length }, 'Checked for work no worker handles');
  return { jobs: queued.reduce((sum, row) => sum + row.count, 0), schedules: scheduled.length };
}
