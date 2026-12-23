import { getTableName, sql, type Table } from 'drizzle-orm';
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
  return expect
    .poll(async () => done() || (await observer.execute<{ waiting: number }>(sql`select count(*)::int as waiting from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%"users"%'`)).rows[0]!.waiting > 0, { timeout: 5000 })
    .toBe(true);
}

/**
 * How many sessions of the pool named `applicationName` are waiting for a lock in a query on `table`. Counting only
 * that table keeps out the same pool's waits behind other tests' locks on other tables. `observer` must be a pool of
 * its own.
 */
export async function sessionsWaitingForLock(observer: Database, applicationName: string, table: Table): Promise<number> {
  const onTable = '%"' + getTableName(table) + '"%';
  const waiting = await observer.execute<{ waiting: number }>(
    sql`select count(*)::int as waiting from pg_stat_activity where application_name = ${applicationName} and wait_event_type = 'Lock' and query like ${onTable}`
  );
  return waiting.rows[0]!.waiting;
}

/** What happens while a transaction holds what another operation waits for. */
interface Held<T> {
  /** What the transaction does before `later` starts. */
  first: (tx: Queryable) => Promise<unknown>;
  /** The name of the pool `later` runs on. */
  waiter: string;
  /** The table in whose query `later` waits. */
  table: Table;
  later: () => Promise<T>;
  /** What the transaction does while `later` waits, before it commits. */
  then?: (tx: Queryable) => Promise<unknown>;
}

/** Starts `later` while a transaction holds what `first` did, waits until it waits for that, does `then`, commits, and returns what `later` came to. */
export async function whileHeld<T>(db: Database, { first, waiter, table, later, then }: Held<T>): Promise<T> {
  let running!: Promise<T>;
  await db.transaction(async tx => {
    await first(tx);
    running = later();
    await expect.poll(() => sessionsWaitingForLock(db, waiter, table), { timeout: 4000 }).toBe(1);
    await then?.(tx);
  });
  return running;
}
