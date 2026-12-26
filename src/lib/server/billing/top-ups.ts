import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database, Queryable } from '../db/client.js';
import { billingAccounts, checkouts, creditEntries, topUps } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';
import { isLifetime } from '../providers/keys.js';
import { accountOf, type BillingAccount } from './accounts.js';
import { countsForTopUp, grantPack, lockCredits, SOURCES, topUpBalance } from './credits.js';
import type { Books, Desk } from './desk.js';
import { priceOf, PRODUCTS, type PackId } from './products.js';
import { chargeCard, endCharge, findCharge, paidInVain, savedCard, type Charged, type TopUpCharge } from './top-up-charges.js';

type TopUp = typeof topUps.$inferSelect;

/** When automatic top-up buys which pack, and how many a calendar month at most. */
export interface TopUpSettings {
  pack: PackId;
  below: number;
  most: number;
}

/** How long after a worker set out to charge a card Stripe may still make the charge: past the lease of its job and every request it sent. */
const CHARGING_MS = 15 * 60_000;

/** Turns automatic top-up on as the workspace last set it, or returns false when it has the lifetime plan. The caller has locked its credits. */
export async function startTopUps(tx: Queryable, logger: Logger, workspaceId: string, now: Date): Promise<boolean> {
  if (await isLifetime(tx, logger, workspaceId)) {
    logger.info({ workspaceId }, 'Automatic top-up stays off: the workspace has the lifetime plan');
    return false;
  }
  await tx.update(billingAccounts).set({ topUpSince: now }).where(and(eq(billingAccounts.workspaceId, workspaceId), isNull(billingAccounts.topUpSince)));
  logger.info({ workspaceId }, 'Automatic top-up is on');
  return true;
}

/** Turns automatic top-up off, keeping how it was set. */
export async function stopTopUps(tx: Queryable, logger: Logger, workspaceId: string, why: string): Promise<void> {
  const stopped = await tx.update(billingAccounts).set({ topUpSince: null }).where(and(eq(billingAccounts.workspaceId, workspaceId), isNotNull(billingAccounts.topUpSince))).returning({ id: billingAccounts.workspaceId });
  if (stopped.length > 0) logger.info({ workspaceId, why }, 'Automatic top-up is off');
}

/** Turns automatic top-up off at once, whatever else is done with the workspace's credits after. */
export const turnOffTopUps = (db: Database, logger: Logger, workspaceId: string, why: string): Promise<void> =>
  db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    await stopTopUps(tx, logger, workspaceId, why);
  });

const monthOf = (time: Date) => Date.UTC(time.getUTCFullYear(), time.getUTCMonth());
/** A workspace's top-ups of the calendar month, in UTC, of `now` that were paid. */
const paidThisMonth = (workspaceId: string, now: Date) => and(eq(topUps.workspaceId, workspaceId), gte(topUps.startedAt, new Date(monthOf(now))), inArray(topUps.outcome, ['paid', 'refunded']));

/** When the card was last refused, unless one was saved or charged since. */
export async function cardRefusedAt(db: Queryable, workspaceId: string): Promise<Date | null> {
  const [last] = await db.select({ outcome: topUps.outcome, closedAt: topUps.closedAt }).from(topUps).where(eq(topUps.workspaceId, workspaceId)).orderBy(desc(topUps.startedAt)).limit(1);
  if (last?.outcome !== 'failed') return null;
  const saved = await db.$count(checkouts, and(eq(checkouts.workspaceId, workspaceId), eq(checkouts.product, 'card'), eq(checkouts.outcome, 'paid'), gt(checkouts.closedAt, last.closedAt!)));
  return saved > 0 ? null : last.closedAt;
}

/** How automatic top-up stands for a workspace, how many packs it bought this month and whether it is buying one now. */
export async function topUpOf(db: Queryable, account: BillingAccount | null, now: Date) {
  if (account === null || account.topUpPack === null) return null;
  const { workspaceId, topUpPack: pack, topUpBelow: below, topUpMost: most, topUpSince: since } = account;
  const bought = await db.$count(topUps, paidThisMonth(workspaceId, now));
  const buying = (await db.$count(topUps, and(eq(topUps.workspaceId, workspaceId), isNull(topUps.closedAt)))) > 0;
  return { on: since !== null, pack, below: below!, most: most!, bought, buying, refusedAt: since === null ? await cardRefusedAt(db, workspaceId) : null };
}

/** The pack a workspace is to be topped up with now, or null, after logging why: its automatic top-up is off, it holds credits enough or it bought its most this month. */
async function packNeeded({ db, logger, now }: Books, workspaceId: string): Promise<PackId | null> {
  const account = await accountOf(db, workspaceId);
  const no = (why: string) => {
    logger.info({ workspaceId, why }, 'Not topped up');
    return null;
  };
  if (!account?.topUpSince || (await isLifetime(db, logger, workspaceId))) return no('automatic top-up is off');
  if ((await topUpBalance(db, workspaceId)) >= account.topUpBelow!) return no('it has credits enough');
  if ((await db.$count(topUps, paidThisMonth(workspaceId, now))) >= account.topUpMost!) return no('it bought its most this month');
  return account.topUpPack!;
}

/** Records a top-up when the workspace needs one. */
const begin = ({ db, logger, now }: Desk, workspaceId: string): Promise<TopUp | null> =>
  db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    const pack = await packNeeded({ db: tx, logger, now }, workspaceId);
    if (pack === null) return null;
    const [topUp] = await tx.insert(topUps).values({ workspaceId, pack, startedAt: now }).onConflictDoNothing().returning();
    if (topUp) return topUp;
    logger.info({ workspaceId }, 'Top-up not begun: another worker is buying one');
    return null;
  });

/** Closes a top-up in a transaction that has locked its workspace's credits. Returns false when it was closed before or is gone with its workspace. */
async function close({ db, logger, now }: Books, { id: topUpId, workspaceId, pack }: TopUp, outcome: NonNullable<TopUp['outcome']>): Promise<boolean> {
  const closed = await db.update(topUps).set({ outcome, closedAt: now }).where(and(eq(topUps.id, topUpId), isNull(topUps.closedAt))).returning({ id: topUps.id });
  if (closed.length > 0) logger.info({ topUpId, workspaceId, pack, outcome }, 'Top-up closed');
  return closed.length > 0;
}

/** Closes a top-up whose card was refused, or is gone. It is not charged again until the user turns automatic top-up on again. */
async function refuse(books: Books, topUp: TopUp, { paymentId, status }: { paymentId: string | null; status: string }): Promise<void> {
  const { id: topUpId, workspaceId } = topUp;
  if (!(await close(books, topUp, 'failed'))) return;
  books.logger.warn({ topUpId, workspaceId, paymentId, status }, 'Top-up not paid: the card was refused or there is none');
  await stopTopUps(books.db, books.logger, workspaceId, 'its card was refused');
}

/** Whether a top-up is still to be bought: its month is not over, and its workspace still needs that pack. */
const stillNeeded = async (books: Books, { workspaceId, pack, startedAt }: TopUp) => monthOf(startedAt) === monthOf(books.now) && (await packNeeded(books, workspaceId)) === pack;

/** When a worker set out to charge a card, or null when none did or its charge can no longer be on its way. */
const underWay = (chargingAt: Date | null, now: Date) => (chargingAt !== null && now.getTime() - chargingAt.getTime() < CHARGING_MS ? chargingAt : null);

/** Closes a top-up that is not to be charged, or leaves it open for the next run while another worker may be charging it. */
async function leaveUncharged(books: Books, topUp: TopUp, { needed, chargingAt }: { needed: boolean; chargingAt: Date | null }): Promise<null> {
  if (chargingAt !== null) books.logger.info({ topUpId: topUp.id, workspaceId: topUp.workspaceId, chargingAt }, 'Top-up left open: its card may be being charged');
  else if (needed) await refuse(books, topUp, { paymentId: null, status: 'no card' });
  else await close(books, topUp, 'expired');
  return null;
}

/**
 * Settles, right before the card would be charged, that it is to be, and returns when a worker set out to do that:
 * another one's time when that may be charging it still, for Stripe then takes both for one request. A top-up not needed
 * any more, begun in a month that is over or with no card to charge returns null and is left uncharged.
 */
const setOut = ({ db, logger, now }: Desk, topUp: TopUp, card: string | null): Promise<Date | null> =>
  db.transaction(async tx => {
    const { id: topUpId, workspaceId } = topUp;
    const books = { db: tx, logger, now };
    await lockCredits(tx, workspaceId);
    const [open] = await tx.select({ chargingAt: topUps.chargingAt }).from(topUps).where(and(eq(topUps.id, topUpId), isNull(topUps.closedAt)));
    if (!open) {
      logger.info({ topUpId, workspaceId }, 'Top-up not charged: another worker closed it');
      return null;
    }
    const chargingAt = underWay(open.chargingAt, now);
    const needed = await stillNeeded(books, topUp);
    if (!needed || card === null) return leaveUncharged(books, topUp, { needed, chargingAt });
    if (chargingAt !== null) return chargingAt;
    await tx.update(topUps).set({ chargingAt: now }).where(eq(topUps.id, topUpId));
    return now;
  });

/** Adds the credits of a top-up that was paid, once. One closed as anything else meanwhile, or gone with its workspace, is for a person to refund. */
const give = ({ db, logger, now }: Desk, topUp: TopUp, paymentId: string): Promise<void> =>
  db.transaction(async tx => {
    const { id: topUpId, workspaceId, pack } = topUp;
    await lockCredits(tx, workspaceId);
    if (await close({ db: tx, logger, now }, topUp, 'paid')) return grantPack(tx, logger, { workspaceId, credits: PRODUCTS[pack].credits, source: SOURCES.payment(paymentId) }, now);
    const [was] = await tx.select({ outcome: topUps.outcome }).from(topUps).where(eq(topUps.id, topUpId));
    if (was?.outcome === 'paid' || was?.outcome === 'refunded') logger.debug({ topUpId, workspaceId }, 'Top-up settled before');
    else paidInVain(logger, topUpId, paymentId);
  });

/** Charges the workspace's saved card for a top-up, or returns null when it is not to be charged. Throws, after logging, while Stripe's own price for the pack is not what the app says it costs. */
async function charge(desk: Desk, topUp: TopUp, charged: Charged): Promise<TopUpCharge | null> {
  const { ask, logger } = desk;
  await priceOf(ask, logger, topUp.pack);
  const { card, email } = await savedCard(ask, logger, charged.customerId);
  const chargingAt = await setOut(desk, topUp, card);
  return chargingAt === null ? null : chargeCard(ask, logger, charged, { card: card!, email, pack: topUp.pack, chargingAt });
}

/** Ends a charge that was not paid and closes its top-up: as refused, or as not needed any more when it was still being paid. */
async function endUnpaid(desk: Desk, topUp: TopUp, unpaid: TopUpCharge): Promise<void> {
  const { db, ask, logger, now } = desk;
  const { id: paymentId, status } = unpaid;
  await endCharge(ask, logger, unpaid);
  await db.transaction(async tx => {
    const books = { db: tx, logger, now };
    await lockCredits(tx, topUp.workspaceId);
    if (status === 'processing') await close(books, topUp, 'expired');
    else await refuse(books, topUp, { paymentId, status });
  });
}

/**
 * Charges the workspace's saved card for a top-up and adds the pack's credits, both once: a charge made before, by a
 * worker that stopped or lost Stripe's answer, is found by its mark. One not charged yet that is not needed any more is
 * closed, and one still being paid is ended once the workspace has the lifetime plan. Throws, after logging, when Stripe
 * can't say how the charge went; the next run looks again.
 */
export async function settleTopUp(desk: Desk, topUp: TopUp): Promise<void> {
  const { db, ask, logger } = desk;
  const { id: topUpId, workspaceId, startedAt } = topUp;
  const account = await accountOf(db, workspaceId);
  if (account === null) return logger.info({ topUpId, workspaceId }, 'Top-up left alone: its workspace was deleted');
  const charged = { topUpId, customerId: account.customerId, startedAt };
  const made = (await findCharge(ask, logger, charged)) ?? (await charge(desk, topUp, charged));
  if (made === null) return;
  if (made.status === 'succeeded') return give(desk, topUp, made.id);
  if (made.status === 'processing' && !(await isLifetime(db, logger, workspaceId))) return logger.info({ topUpId, workspaceId, paymentId: made.id }, 'Top-up is being paid');
  await endUnpaid(desk, topUp, made);
}

/** Tops up every workspace that turned it on and has fewer credits than it set, and settles the top-ups still open. One that fails does not stop the others. */
export async function topUpCredits(desk: Desk, signal: AbortSignal): Promise<void> {
  const { db, logger } = desk;
  const open = await db.select().from(topUps).where(isNull(topUps.closedAt));
  const balance = db.select({ total: sql`coalesce(sum(${creditEntries.amount}), 0)` }).from(creditEntries).where(and(eq(creditEntries.workspaceId, billingAccounts.workspaceId), countsForTopUp));
  const low = await db.select({ workspaceId: billingAccounts.workspaceId }).from(billingAccounts).where(and(isNotNull(billingAccounts.topUpSince), lt(sql`(${balance})`, billingAccounts.topUpBelow)));
  const started = new Set(open.map(({ workspaceId }) => workspaceId));
  const due = [...open.map(topUp => ({ workspaceId: topUp.workspaceId, topUp })), ...low.filter(({ workspaceId }) => !started.has(workspaceId)).map(({ workspaceId }) => ({ workspaceId, topUp: null }))];
  await eachAlone(logger, 'top up a workspace', due, signal, async ({ workspaceId, topUp }) => {
    const going = topUp ?? (await begin(desk, workspaceId));
    if (going) await settleTopUp(desk, going);
  });
}
