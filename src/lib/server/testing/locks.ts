import { sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { lockUser } from '../auth/users.js';
import type { Database, Queryable } from '../db/client.js';

/** Opens a transaction that holds the account's lock, for another operation to run against, until `commit` is called. */
export async function openAccountLock(db: Database, userId: string) {
  let commit!: () => void;
  const committing = new Promise<void>(resolve => (commit = resolve));
  let held!: (tx: Queryable) => void;
  const isHeld = new Promise<Queryable>(resolve => (held = resolve));
  const committed = db.transaction(async tx => {
    await lockUser(tx, userId);
    held(tx);
    await committing;
  });
  return {
    tx: await isHeld,
    commit: () => {
      commit();
      return committed;
    }
  };
}

/**
 * Waits until a query on the users table is waiting for a lock, or until `done` says the operation already finished.
 * `observer` must be a pool of its own, so the check never queues behind the connections a test holds.
 */
export function untilBlockedOrDone(observer: Database, done: () => boolean) {
  return untilBlockedOnOrDone(observer, 'users', done);
}

/** As `untilBlockedOrDone`, for a query on any one table. */
export function untilBlockedOnOrDone(observer: Database, table: string, done: () => boolean) {
  const pattern = `%"${table}"%`;
  return expect
    .poll(async () => done() || (await observer.execute<{ waiting: number }>(sql`select count(*)::int as waiting from pg_stat_activity where wait_event_type = 'Lock' and query ilike ${pattern}`)).rows[0]!.waiting > 0, { timeout: 5000 })
    .toBe(true);
}
