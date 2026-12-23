import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect } from 'vitest';
import type { Database, Queryable } from '../db/client.js';
import { jobs, jobSchedules, workerHeartbeats } from '../db/schema.js';

const DAY_MS = 86_400_000;

/**
 * A clock for tests of the queue: each call gives a moment one day before the one the previous call gave. Steps that
 * sweep the whole queue table, such as failing abandoned jobs or queueing due schedules, reach every row dated before
 * their own. So within a file a test only reaches rows of tests that already finished, and each file starts in its own
 * century, later than the files whose rows its sweeps may touch: queue 2700s, schedules 2500s, worker 2020s. The
 * worker's own heartbeats stay in the past, so the health check never takes them for a running worker, and after
 * 2000, where the retention tests sweep.
 */
export function earlierEachTime(start: Date): () => Date {
  let next = start.getTime();
  return () => {
    next -= DAY_MS;
    return new Date(next);
  };
}

/** A job kind no other test uses, so a test only ever claims its own jobs. */
export const uniqueKind = (): string => `test-${randomUUID()}`;

class RolledBack extends Error {}

/** Runs checks in a transaction, then undoes everything, so other tests never see its rows. */
export async function unseen(db: Database, check: (tx: Queryable) => Promise<void>): Promise<void> {
  await expect(
    db.transaction(async tx => {
      await check(tx);
      throw new RolledBack();
    })
  ).rejects.toBeInstanceOf(RolledBack);
}

/**
 * Locked in this order by every isolated test, so two of them never wait on each other. Schedules come before jobs
 * because queuing due schedules locks them in that order, so a worker doing that never deadlocks with an isolated test.
 */
const QUEUE_TABLES = [jobSchedules, jobs, workerHeartbeats] as const;

/**
 * Runs checks in a transaction that locks the queue tables against writes from other tests, empties the given ones,
 * runs the checks against only the test's own rows, then undoes everything. Other tests wait for it, and never see
 * its rows.
 */
export async function withOnlyOwnRows(db: Database, tables: readonly (typeof QUEUE_TABLES)[number][], check: (tx: Queryable) => Promise<void>): Promise<void> {
  await unseen(db, async tx => {
    for (const table of QUEUE_TABLES) await tx.execute(sql`lock table ${table} in exclusive mode`);
    for (const table of tables) await tx.delete(table);
    await check(tx);
  });
}
