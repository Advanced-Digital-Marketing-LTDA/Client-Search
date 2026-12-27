import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, notExists, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Logger } from 'pino';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { creditEntries, workspaces } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';
import { isLifetime } from '../providers/keys.js';

/** The reason of a month's credits of the monthly plan, of what was left of them when the month was over, and of a pack's. */
const PLAN_REASON = 'monthly plan';
const EXPIRED_REASON = 'unused plan credits expired';
const PACK_REASON = 'credit pack';
/** The reason of the credits a refunded payment takes back. */
const REFUND_REASON = 'refund';
/** The reasons of the credits set aside for a run, for a reply idea, for a search for ordinary posts, for a map search, for a search of Instagram, for a search for job openings, for a check of websites and for a look for new listings until each is done and charged. */
export const RUN_HOLD = 'search run hold';
export const REPLY_HOLD = 'reply idea hold';
export const POSTS_HOLD = 'ordinary posts hold';
export const MAP_HOLD = 'map search hold';
export const INSTAGRAM_HOLD = 'instagram search hold';
export const OPENINGS_HOLD = 'job search hold';
export const CHECK_HOLD = 'website check hold';
export const LOOK_HOLD = 'new listings hold';
export const HOLDS = [RUN_HOLD, REPLY_HOLD, POSTS_HOLD, MAP_HOLD, INSTAGRAM_HOLD, OPENINGS_HOLD, CHECK_HOLD, LOOK_HOLD] as const;
/** The holds that one charge, or none, takes the place of. */
export type SingleHold = Exclude<(typeof HOLDS)[number], typeof RUN_HOLD>;

/** A sum of credit entries, as a whole number. */
async function sumOf(db: Queryable, workspaceId: string, which?: SQL): Promise<number> {
  // A sum without grouping always returns one row.
  const { balance } = single(await db.select({ balance: sql<string>`coalesce(sum(${creditEntries.amount}), 0)` }).from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), which)));
  const value = Number(balance);
  if (!Number.isSafeInteger(value)) throw new Error(`Credit balance of workspace ${workspaceId} is not a whole number: ${balance}`);
  return value;
}

/** A workspace's credits: its grants less its charges. */
export const creditBalance = (db: Queryable, workspaceId: string): Promise<number> => sumOf(db, workspaceId);

/** What automatic top-up counts as a workspace's credits. A search for businesses or job openings, or a check of their websites, holds more than most take, so only what it took counts, once it ends. */
export const countsForTopUp = notInArray(creditEntries.reason, [MAP_HOLD, INSTAGRAM_HOLD, OPENINGS_HOLD, CHECK_HOLD, LOOK_HOLD]);
export const topUpBalance = (db: Queryable, workspaceId: string): Promise<number> => sumOf(db, workspaceId, countsForTopUp);

/** Sets credits aside for the given reason and returns the hold's id, or null, after logging, when the workspace has too few. The caller has locked its credits. */
export async function holdCredits(tx: Queryable, logger: Logger, { workspaceId, credits, reason }: { workspaceId: string; credits: number; reason: SingleHold }, now: Date): Promise<string | null> {
  const balance = await creditBalance(tx, workspaceId);
  if (balance < credits) {
    logger.info({ workspaceId, reason, credits, balance }, 'Credits not held: the workspace has too few');
    return null;
  }
  return single(await tx.insert(creditEntries).values({ workspaceId, amount: -credits, reason, createdAt: now }).returning({ id: creditEntries.id })).id;
}

/** Gives back the credits held for the given reason that `which` picks; what was charged is no longer held. Returns their workspaces. */
export async function releaseHeld(tx: Queryable, reason: SingleHold, which: SQL | undefined): Promise<string[]> {
  const released = await tx.delete(creditEntries).where(and(which, eq(creditEntries.reason, reason))).returning({ workspaceId: creditEntries.workspaceId });
  return released.map(({ workspaceId }) => workspaceId);
}

/** Makes every other change to a workspace's plan and credits, and every sales reply it marks done, wait until this transaction ends, as runs and reply ideas do. */
export const lockCredits = (tx: Queryable, workspaceId: string) => tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('no key update');

/** Holds a workspace, so it is not deleted and none of its reports is made meanwhile. Before anything of it, as everywhere, so this and the deletion of the account cannot deadlock. */
export const holdWorkspace = (tx: Queryable, workspaceId: string) => tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('key share');

/** A workspace's charges and what it holds for runs and reply ideas that are not done, in credits. */
async function charges(db: Queryable, workspaceId: string): Promise<{ charged: number; held: number }> {
  const isHold = inArray(creditEntries.reason, [...HOLDS]);
  const { charged, held } = single(
    await db
      .select({ charged: sql<string>`coalesce(-sum(${creditEntries.amount}) filter (where not ${isHold}), 0)`, held: sql<string>`coalesce(-sum(${creditEntries.amount}) filter (where ${isHold}), 0)` })
      .from(creditEntries)
      .where(and(eq(creditEntries.workspaceId, workspaceId), lt(creditEntries.amount, 0), notInArray(creditEntries.reason, [EXPIRED_REASON, REFUND_REASON])))
  );
  return { charged: Number(charged), held: Number(held) };
}

const expiring = (...which: (SQL | undefined)[]) => and(isNotNull(creditEntries.expiresAt), isNull(creditEntries.expiredAt), ...which);

/** Which of a workspace's charged credits a month paid for, as a stretch of their running total. */
type Paid = { from: number; to: number };
/** How many of the credits charged since a month was granted, at `since` of the running total, other months paid for. */
const paidByOthers = (since: number, others: readonly Paid[]) => others.reduce((sum, { from, to }) => sum + Math.max(0, to - Math.max(from, since)), 0);

/**
 * The months whose plan credits have not been taken back, soonest to run out first, and what was used of each and is
 * left. Charges come off them in that order. They are counted from the total, not by date: a run is charged as of its
 * start, which can be before the month's. What is held is still there.
 */
async function monthsOf(db: Queryable, workspaceId: string) {
  const grants = await db.select().from(creditEntries).where(expiring(eq(creditEntries.workspaceId, workspaceId))).orderBy(asc(creditEntries.expiresAt), asc(creditEntries.id));
  const { charged, held } = await charges(db, workspaceId);
  let there = (await creditBalance(db, workspaceId)) + held;
  const others: Paid[] = [];
  const months = grants.map(grant => {
    const chargedBefore = grant.chargedBefore!;
    const from = chargedBefore + paidByOthers(chargedBefore, others);
    const used = Math.min(grant.amount, Math.max(0, charged - from));
    const paid = { from, to: from + used };
    // A balance an X search took below nothing leaves less than was granted.
    const left = Math.max(0, Math.min(grant.amount - used, there));
    others.push(paid);
    there -= left;
    return { ...grant, chargedBefore, expiresAt: grant.expiresAt!, paid, left };
  });
  return { months, held };
}

/**
 * Takes back what is left of a workspace's plan credits of the months that are `over`, for the given reason. While it holds credits those
 * months only run out now: the worker takes them back once it is known what the run or reply idea that holds them took.
 * The caller has locked its credits.
 */
async function expire(tx: Queryable, logger: Logger, workspaceId: string, now: Date, over: (month: { id: string; expiresAt: Date }) => boolean, reason = EXPIRED_REASON): Promise<void> {
  const { months, held } = await monthsOf(tx, workspaceId);
  const ended = months.filter(over);
  if (held > 0 && ended.length > 0) {
    await tx.update(creditEntries).set({ expiresAt: sql`least(${creditEntries.expiresAt}, ${now})` }).where(inArray(creditEntries.id, ended.map(({ id }) => id)));
    logger.info({ workspaceId, held }, 'Plan credits not taken back yet: some are held');
    return;
  }
  for (const { id, left } of ended) {
    if (left > 0) await tx.insert(creditEntries).values({ workspaceId, amount: -left, reason, createdAt: now });
    await tx.update(creditEntries).set({ expiredAt: now }).where(eq(creditEntries.id, id));
    logger.info({ workspaceId, grantId: id, reason, expired: left }, 'Plan credits of a month that is over taken back');
  }
  // What the months that ended paid for is not taken off the others too.
  const paid = ended.map(month => month.paid);
  for (const { id, chargedBefore } of months.filter(month => !ended.includes(month))) {
    await tx.update(creditEntries).set({ chargedBefore: chargedBefore + paidByOthers(chargedBefore, paid) }).where(eq(creditEntries.id, id));
  }
}

/** How a payment is named where what it bought is kept. */
export const SOURCES = { checkout: (sessionId: string) => `checkout:${sessionId}`, invoice: (invoiceId: string) => `invoice:${invoiceId}`, payment: (paymentId: string) => `payment:${paymentId}` };

/** What a payment bought. */
interface Bought {
  workspaceId: string;
  credits: number;
  /** The payment, as one of `SOURCES`. */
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
  await tx.insert(creditEntries).values({ workspaceId, amount: credits, reason, source, expiresAt, chargedBefore: expiresAt === null ? null : (await charges(tx, workspaceId)).charged, createdAt: now });
  logger.info({ workspaceId, credits, source, expiresAt }, 'Credits added');
  if (await isLifetime(tx, logger, workspaceId)) logger.error({ workspaceId, source }, 'A workspace on the lifetime plan paid for credits it has no use for: refund it in Stripe');
}

/** Adds a pack's credits, which never expire. */
export const grantPack = (tx: Queryable, logger: Logger, pack: Bought, now: Date): Promise<void> => grant(tx, logger, pack, PACK_REASON, null, now);

/** Starts a paid month of the monthly plan: takes back what is left of the months before it and adds its credits, which run out at `expiresAt`. */
export const grantMonth = (db: Database, logger: Logger, month: Bought, expiresAt: Date, now: Date): Promise<void> =>
  db.transaction(tx => grant(tx, logger, month, PLAN_REASON, expiresAt, now, () => expire(tx, logger, month.workspaceId, now, month => month.expiresAt < expiresAt)));

/** Takes back what is left of every month's plan credits that ran out by now. One workspace that fails does not stop the others. */
export async function expirePlanCredits(db: Database, logger: Logger, now: Date, signal: AbortSignal): Promise<void> {
  const due = await db.selectDistinct({ workspaceId: creditEntries.workspaceId }).from(creditEntries).where(expiring(lte(creditEntries.expiresAt, now)));
  await eachAlone(logger, 'expire plan credits', due, signal, ({ workspaceId }) =>
    db.transaction(async tx => {
      await lockCredits(tx, workspaceId);
      await expire(tx, logger, workspaceId, now, month => month.expiresAt <= now);
    })
  );
}

/** What the entry that takes back a pack names as its source. */
const REFUND_OF = 'refund:';

/** How many credits are left of a pack, none once it was taken back. What the plan's credits did not pay for came off the packs, oldest first. */
async function leftOfPack(tx: Queryable, workspaceId: string, packId: string): Promise<number> {
  const refund = alias(creditEntries, 'refund');
  const takenBack = tx.select().from(refund).where(eq(refund.source, sql`${REFUND_OF} || ${creditEntries.source}`));
  const packs = await tx
    .select({ id: creditEntries.id, amount: creditEntries.amount })
    .from(creditEntries)
    .where(and(eq(creditEntries.workspaceId, workspaceId), gt(creditEntries.amount, 0), isNull(creditEntries.expiresAt), notExists(takenBack)))
    .orderBy(desc(creditEntries.createdAt), desc(creditEntries.id));
  const { total, plan } = await creditsLeft(tx, workspaceId);
  let there = Math.max(0, total - plan);
  for (const { id, amount } of packs) {
    const left = Math.min(amount, there);
    if (id === packId) return left;
    there -= left;
  }
  return 0;
}

/**
 * Takes back what is left of what a refunded payment, named by its source, gave, once however often it is told of.
 * Throws while credits are held, for how many are left is known only once the run or reply idea that holds them is
 * done; the worker then tries again.
 */
export async function takeBack(tx: Queryable, logger: Logger, source: string, now: Date): Promise<void> {
  const { id, workspaceId, amount, expiresAt } = single(await tx.select().from(creditEntries).where(eq(creditEntries.source, source)));
  await lockCredits(tx, workspaceId);
  const { held } = await charges(tx, workspaceId);
  if (held > 0) {
    logger.warn({ workspaceId, source, held }, 'Credits of a refunded payment not taken back yet: some are held');
    throw new Error(`Credits of ${source} cannot be taken back while ${held} of its workspace are held`);
  }
  if (expiresAt !== null) return expire(tx, logger, workspaceId, now, month => month.id === id, REFUND_REASON);
  const taken = await leftOfPack(tx, workspaceId, id);
  if (taken > 0) await tx.insert(creditEntries).values({ workspaceId, amount: -taken, reason: REFUND_REASON, source: `${REFUND_OF}${source}`, createdAt: now });
  logger.info({ workspaceId, source, credits: amount, taken }, 'Credits of a refunded pack taken back');
}

export interface CreditsLeft {
  total: number;
  /** How many of them are the monthly plan's, spent first. */
  plan: number;
}

/** A workspace's credits, and how many of them run out with the month. */
export async function creditsLeft(db: Queryable, workspaceId: string): Promise<CreditsLeft> {
  const { months } = await monthsOf(db, workspaceId);
  const total = await creditBalance(db, workspaceId);
  return { total, plan: Math.max(0, Math.min(total, months.reduce((sum, { left }) => sum + left, 0))) };
}

/** How many of a workspace's latest grants and refunds are listed. */
const GRANTS_SHOWN = 24;

/** The credits a workspace was given, with when each lot runs out, and those a refund took back, latest first. */
export const grantsOf = (db: Queryable, workspaceId: string) =>
  db
    .select({ id: creditEntries.id, credits: creditEntries.amount, reason: creditEntries.reason, addedAt: creditEntries.createdAt, expiresAt: creditEntries.expiresAt })
    .from(creditEntries)
    .where(and(eq(creditEntries.workspaceId, workspaceId), or(gt(creditEntries.amount, 0), eq(creditEntries.reason, REFUND_REASON))))
    .orderBy(desc(creditEntries.createdAt))
    .limit(GRANTS_SHOWN);
