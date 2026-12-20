import { randomUUID } from 'node:crypto';
import type { PgTable } from 'drizzle-orm/pg-core';
import { expect } from 'vitest';
import type { Database, Queryable } from '../db/client.js';

const DAY_MS = 86_400_000;

/**
 * A clock for tests of the queue: each call gives a moment one day before the one the previous call gave. Steps that
 * sweep the whole queue table, such as failing abandoned jobs or queueing due schedules, reach every row dated before
 * their own. So within a file a test only reaches rows of tests that already finished, and each file starts in its own
 * century, later than the files whose rows its sweeps may touch: queue 2700s, schedules 2500s, worker 2300s.
 */
export function earlierEachTime(start: Date): () => Date {
  let next = start.getTime();
  return () => new Date((next -= DAY_MS));
}

/** A job kind no other test uses, so a test only ever claims its own jobs. */
export const uniqueKind = (): string => `test-${randomUUID()}`;

class RolledBack extends Error {}

/**
 * Runs checks in a transaction that first empties the given tables, so steps that read the whole table see only the
 * test's own rows, then undoes everything. Other tests never see the transaction's rows.
 */
export async function withOnlyOwnRows(db: Database, tables: readonly PgTable[], check: (tx: Queryable) => Promise<void>): Promise<void> {
  await expect(
    db.transaction(async tx => {
      for (const table of tables) await tx.delete(table);
      await check(tx);
      throw new RolledBack();
    })
  ).rejects.toBeInstanceOf(RolledBack);
}
