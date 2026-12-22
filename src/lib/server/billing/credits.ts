import { and, asc, desc, eq, gt, isNotNull, isNull, lt, lte, ne, sql, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { creditEntries, workspaces } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';

/** The reason of a month's credits of the monthly plan, of what was left of them when the month was over, and of a pack's. */
const PLAN_REASON = 'monthly plan';
const EXPIRED_REASON = 'unused plan credits expired';
const PACK_REASON = 'credit pack';

/** A workspace's credits: its grants less its charges. */
export async function creditBalance(db: Queryable, workspaceId: string): Promise<number> {
  // A sum without grouping always returns one row.
  const { balance } = single(await db.select({ balance: sql<string>`coalesce(sum(${creditEntries.amount}), 0)` }).from(creditEntries).where(eq(creditEntries.workspaceId, workspaceId)));
  const value = Number(balance);
  if (!Number.isSafeInteger(value)) throw new Error(`Credit balance of workspace ${workspaceId} is not a whole number: ${balance}`);
  return value;
}

/** Makes every other change to a workspace's credits wait until this transaction ends, as runs and reply ideas do. */
const lockCredits = (tx: Queryable, workspaceId: string) => tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('no key update');

/** What a workspace has been charged in all, for runs and reply ideas. */
async function charged(db: Queryable, workspaceId: string): Promise<number> {
  const { total } = single(
    await db
      .select({ total: sql<string>`coalesce(-sum(${creditEntries.amount}), 0)` })
      .from(creditEntries)
      .where(and(eq(creditEntries.workspaceId, workspaceId), lt(creditEntries.amount, 0), ne(creditEntries.reason, EXPIRED_REASON)))
  );
  return Number(total);
}

/**
 * What is left of a month's plan credits. They are spent first, so it is what the workspace has not been charged since it
 * got them. Counted from the total, not by date: a run is charged as of its start, which can be before the month's.
 */
async function unspent(db: Queryable, { workspaceId, amount, chargedBefore }: typeof creditEntries.$inferSelect): Promise<number> {
  // Below nothing when a run held credits before the month and gave them back in it.
  const spent = Math.max(0, (await charged(db, workspaceId)) - chargedBefore!);
  return Math.max(0, Math.min(amount - spent, await creditBalance(db, workspaceId)));
}

const expiring = (...which: (SQL | undefined)[]) => and(isNotNull(creditEntries.expiresAt), isNull(creditEntries.expiredAt), ...which);

/** Takes back what is left of a workspace's plan credits of the months `which` names. The caller has locked its credits. */
async function expire(tx: Queryable, logger: Logger, workspaceId: string, now: Date, which: SQL): Promise<void> {
  for (const grant of await tx.select().from(creditEntries).where(expiring(eq(creditEntries.workspaceId, workspaceId), which)).orderBy(asc(creditEntries.createdAt))) {
    const left = await unspent(tx, grant);
    if (left > 0) await tx.insert(creditEntries).values({ workspaceId, amount: -left, reason: EXPIRED_REASON, createdAt: now });
    await tx.update(creditEntries).set({ expiredAt: now }).where(eq(creditEntries.id, grant.id));
    logger.info({ workspaceId, grantId: grant.id, expired: left }, 'Plan credits of a month that is over taken back');
  }
}

/** What a payment bought. */
interface Bought {
  workspaceId: string;
  credits: number;
  /** The payment, as Stripe names it. */
  source: string;
}

/** Adds what a payment bought, once however often it is told of, and lets `before` run first when it is new. */
async function grant(tx: Queryable, logger: Logger, { workspaceId, credits, source }: Bought, reason: string, expiresAt: Date | null, now: Date, before: () => Promise<void> = async () => {}): Promise<void> {
  await lockCredits(tx, workspaceId);
  if ((await tx.select({ id: creditEntries.id }).from(creditEntries).where(eq(creditEntries.source, source))).length > 0) {
    logger.debug({ workspaceId, source }, 'Credits not added: this payment’s were added before');
    return;
  }
  await before();
  await tx.insert(creditEntries).values({ workspaceId, amount: credits, reason, source, expiresAt, chargedBefore: expiresAt === null ? null : await charged(tx, workspaceId), createdAt: now });
  logger.info({ workspaceId, credits, source, expiresAt }, 'Credits added');
}

/** Adds a pack's credits, which never expire. */
export const grantPack = (tx: Queryable, logger: Logger, pack: Bought, now: Date): Promise<void> => grant(tx, logger, pack, PACK_REASON, null, now);

/** Starts a paid month of the monthly plan: takes back what is left of the months before it and adds its credits, which run out at `expiresAt`. */
export const grantMonth = (db: Database, logger: Logger, month: Bought, expiresAt: Date, now: Date): Promise<void> =>
  db.transaction(tx => grant(tx, logger, month, PLAN_REASON, expiresAt, now, () => expire(tx, logger, month.workspaceId, now, lt(creditEntries.expiresAt, expiresAt))));

/** Takes back what is left of every month's plan credits that ran out by now. One workspace that fails does not stop the others. */
export async function expirePlanCredits(db: Database, logger: Logger, now: Date): Promise<void> {
  const over = lte(creditEntries.expiresAt, now);
  const due = await db.selectDistinct({ workspaceId: creditEntries.workspaceId }).from(creditEntries).where(expiring(over));
  await eachAlone(logger, 'expire plan credits', due, ({ workspaceId }) =>
    db.transaction(async tx => {
      await lockCredits(tx, workspaceId);
      await expire(tx, logger, workspaceId, now, over);
    })
  );
}

export interface CreditsLeft {
  total: number;
  /** How many of them are the monthly plan's, spent first. */
  plan: number;
}

/** A workspace's credits, and how many of them run out with the month. */
export async function creditsLeft(db: Queryable, workspaceId: string): Promise<CreditsLeft> {
  const [month] = await db.select().from(creditEntries).where(expiring(eq(creditEntries.workspaceId, workspaceId))).orderBy(desc(creditEntries.expiresAt)).limit(1);
  return { total: await creditBalance(db, workspaceId), plan: month ? await unspent(db, month) : 0 };
}

/** How many of a workspace's latest grants are listed. */
const GRANTS_SHOWN = 24;

/** The credits a workspace was given, latest first, and when each lot runs out. */
export const grantsOf = (db: Queryable, workspaceId: string) =>
  db
    .select({ id: creditEntries.id, credits: creditEntries.amount, reason: creditEntries.reason, addedAt: creditEntries.createdAt, expiresAt: creditEntries.expiresAt })
    .from(creditEntries)
    .where(and(eq(creditEntries.workspaceId, workspaceId), gt(creditEntries.amount, 0)))
    .orderBy(desc(creditEntries.createdAt))
    .limit(GRANTS_SHOWN);
