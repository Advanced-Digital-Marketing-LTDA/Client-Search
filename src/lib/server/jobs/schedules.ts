import { eq, lte } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { jobSchedules } from '../db/schema.js';
import { enqueueJob } from './queue.js';

export interface Schedule {
  key: string;
  kind: string;
  payload: unknown;
  everySeconds: number;
}

/**
 * The first run time after `now` on a schedule that was due at `due` and repeats every `everyMs`. Runs missed while
 * no worker was running are skipped rather than queued, so a worker that comes back runs the work once, not once per
 * missed interval.
 */
export function nextRunAfter(due: Date, everyMs: number, now: Date): Date {
  if (!Number.isInteger(everyMs) || everyMs <= 0) throw new Error(`A schedule interval must be a positive whole number of milliseconds, not ${everyMs}`);
  const late = now.getTime() - due.getTime();
  const steps = late < 0 ? 1 : Math.floor(late / everyMs) + 1;
  return new Date(due.getTime() + steps * everyMs);
}

/** Adds a schedule, first due at `firstRunAt`, or updates its work and interval while keeping when it is next due. */
export async function saveSchedule(db: Queryable, logger: Logger, schedule: Schedule, firstRunAt: Date): Promise<void> {
  await db
    .insert(jobSchedules)
    .values({ ...schedule, nextRunAt: firstRunAt })
    .onConflictDoUpdate({ target: jobSchedules.key, set: { kind: schedule.kind, payload: schedule.payload, everySeconds: schedule.everySeconds } });
  logger.debug({ schedule: schedule.key, kind: schedule.kind, everySeconds: schedule.everySeconds }, 'Schedule saved');
}

/**
 * Queues one job for every schedule that is due and moves each schedule to its next run. Workers running this at the
 * same time skip each other's schedules, and each run's job has a dedupe key, so a run is never queued twice. Returns
 * how many jobs were queued.
 */
export async function enqueueDueSchedules(db: Queryable, logger: Logger, now: Date): Promise<number> {
  return db.transaction(async tx => {
    const due = await tx.select().from(jobSchedules).where(lte(jobSchedules.nextRunAt, now)).for('update', { skipLocked: true });
    let queued = 0;
    for (const schedule of due) {
      const dedupeKey = `schedule:${schedule.key}:${schedule.nextRunAt.toISOString()}`;
      if (await enqueueJob(tx, logger, { kind: schedule.kind, payload: schedule.payload, runAt: schedule.nextRunAt, dedupeKey })) queued += 1;
      const everyMs = schedule.everySeconds * 1000;
      const next = nextRunAfter(schedule.nextRunAt, everyMs, now);
      const skipped = Math.round((next.getTime() - schedule.nextRunAt.getTime()) / everyMs) - 1;
      await tx.update(jobSchedules).set({ nextRunAt: next }).where(eq(jobSchedules.key, schedule.key));
      if (skipped > 0) logger.warn({ schedule: schedule.key, skipped, nextRunAt: next }, 'Schedule missed runs while no worker was running; they were skipped');
      logger.debug({ schedule: schedule.key, nextRunAt: next }, 'Schedule moved to its next run');
    }
    return queued;
  });
}
