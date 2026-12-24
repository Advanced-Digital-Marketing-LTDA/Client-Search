import { and, eq, isNotNull, isNull, notExists, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { LIFETIME_PLACES } from '../../pricing.js';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { billingAccounts, checkouts, lifetimePlaces, workspaces } from '../db/schema.js';
import { moveSearches } from '../runner/searches.js';
import { subscribed } from './accounts.js';
import { queueEnd } from './end.js';
import { stopTopUps } from './top-ups.js';

/** How many lifetime plans are neither bought nor held by a checkout that is open. */
export const placesLeft = async (db: Queryable): Promise<number> => LIFETIME_PLACES - (await db.$count(lifetimePlaces));

/** How many lifetime plans are left, and whether the workspace has or holds one. */
export async function placesFor(db: Queryable, workspaceId: string): Promise<{ places: number; holdsPlace: boolean }> {
  return { places: await placesLeft(db), holdsPlace: (await db.$count(lifetimePlaces, eq(lifetimePlaces.workspaceId, workspaceId))) > 0 };
}

/** Holds the lowest free place for a workspace, for its checkout to pay. Returns false when every place is taken. */
export async function holdPlace(tx: Queryable, logger: Logger, workspaceId: string): Promise<boolean> {
  // One at a time, so two checkouts never find the same place free. Others still read the places meanwhile.
  await tx.execute(sql`lock table ${lifetimePlaces} in share row exclusive mode`);
  const free = sql`select ${workspaceId}::uuid, place from generate_series(1, ${LIFETIME_PLACES}::int) as place where not exists (select 1 from ${lifetimePlaces} where number = place) order by place limit 1`;
  const { rowCount } = await tx.execute(sql`insert into ${lifetimePlaces} (workspace_id, number) ${free}`);
  logger.info({ workspaceId, held: rowCount === 1 }, rowCount === 1 ? 'Lifetime place held' : 'Lifetime place not held: all are taken');
  return rowCount === 1;
}

/** Frees the place of a workspace that did not pay for it, once its checkout ended unpaid or its payment was refunded. */
export async function freePlace(tx: Queryable, logger: Logger, workspaceId: string): Promise<void> {
  const unsold = notExists(tx.select().from(checkouts).where(and(eq(checkouts.workspaceId, workspaceId), eq(checkouts.product, 'lifetime'), eq(checkouts.outcome, 'paid'))));
  const freed = await tx.delete(lifetimePlaces).where(and(eq(lifetimePlaces.workspaceId, workspaceId), unsold)).returning({ number: lifetimePlaces.number });
  if (freed.length > 0) logger.info({ workspaceId, place: freed[0]!.number }, 'Lifetime place freed');
}

/**
 * Gives a workspace the lifetime plan it paid for, or gets free: moves its searches to its own keys and has the worker end what
 * Stripe would still charge it for, its monthly plan and its open checkouts, of which one that paid for this plan is none. Its automatic top-up is off from then on.
 * One that has it already is left as it is. Returns whether it started.
 */
export async function startLifetime(tx: Queryable, logger: Logger, workspaceId: string, now: Date): Promise<boolean> {
  const started = await tx.update(workspaces).set({ lifetimeAt: now }).where(and(eq(workspaces.id, workspaceId), isNull(workspaces.lifetimeAt))).returning({ id: workspaces.id });
  if (started.length === 0) {
    logger.debug({ workspaceId }, 'Lifetime plan not started: the workspace has it already');
    return false;
  }
  await moveSearches(tx, logger, workspaceId, true, now);
  await stopTopUps(tx, logger, workspaceId, 'it has the lifetime plan');
  // Locked, so a subscription being brought up to date either is seen here or sees the lifetime plan.
  const [account = null] = await tx.select().from(billingAccounts).where(eq(billingAccounts.workspaceId, workspaceId)).for('update');
  const open = await tx.select({ sessionId: checkouts.sessionId }).from(checkouts).where(and(eq(checkouts.workspaceId, workspaceId), isNull(checkouts.closedAt), isNotNull(checkouts.sessionId)));
  const subscriptionIds = subscribed(account) ? [account!.subscriptionId!] : [];
  if (open.length + subscriptionIds.length > 0) await queueEnd(tx, logger, { sessionIds: open.map(({ sessionId }) => sessionId!), subscriptionIds }, now);
  logger.info({ workspaceId, subscriptionIds, checkouts: open.length }, 'Lifetime plan started');
  return true;
}

/** Takes the lifetime plan back from a workspace whose payment was refunded: its searches run on the app's keys and credits again. */
export async function endLifetime(tx: Queryable, logger: Logger, workspaceId: string, now: Date): Promise<void> {
  single(await tx.update(workspaces).set({ lifetimeAt: null }).where(eq(workspaces.id, workspaceId)).returning({ id: workspaces.id }));
  await freePlace(tx, logger, workspaceId);
  await moveSearches(tx, logger, workspaceId, false, now);
  logger.info({ workspaceId }, 'Lifetime plan ended');
}
