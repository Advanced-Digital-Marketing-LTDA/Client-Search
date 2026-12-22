import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Database, Queryable } from '../db/client.js';
import { billingAccounts, checkouts, creditEntries, topUps } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';
import { isLifetime } from '../providers/keys.js';
import { accountOf, type BillingAccount } from './accounts.js';
import { creditBalance, grantPack, lockCredits, SOURCES } from './credits.js';
import { PRODUCTS, type PackId } from './products.js';
import { StripeFailed, type AskStripe } from './stripe.js';

type TopUp = typeof topUps.$inferSelect;

/** When automatic top-up buys which pack, and how many a calendar month at most. */
export interface TopUpSettings {
  pack: PackId;
  below: number;
  most: number;
}

/** What a charge of a top-up is marked with in Stripe: the top-up's id. */
export const TOP_UP_MARK = 'clientsearch_top_up';
/** How much earlier than ours Stripe's clock may say a charge was made. */
const CLOCK_MS = 5 * 60_000;

const id = z.string().min(1);
const customer = z.object({ email: z.string().nullable(), invoice_settings: z.object({ default_payment_method: id.nullable() }) });
const payment = z.object({ id, status: id, metadata: z.record(z.string(), z.string()) });

/** The card Stripe charges for a customer by default, or null when it keeps none, and the address their receipts go to. */
export async function savedCard(ask: AskStripe, logger: Logger, customerId: string): Promise<{ card: string | null; email: string | null }> {
  const { email, invoice_settings: settings } = await ask(logger, 'read a customer', customer, stripe => stripe.customers.retrieve(customerId));
  return { card: settings.default_payment_method, email };
}

/** Turns automatic top-up on as the workspace last set it, unless it has the lifetime plan. The caller has locked its credits. */
export async function startTopUps(tx: Queryable, logger: Logger, workspaceId: string, now: Date): Promise<void> {
  if (await isLifetime(tx, logger, workspaceId)) return logger.info({ workspaceId }, 'Automatic top-up stays off: the workspace has the lifetime plan');
  await tx.update(billingAccounts).set({ topUpSince: now }).where(and(eq(billingAccounts.workspaceId, workspaceId), isNull(billingAccounts.topUpSince)));
  logger.info({ workspaceId }, 'Automatic top-up is on');
}

/** Turns automatic top-up off, keeping how it was set. */
export async function stopTopUps(tx: Queryable, logger: Logger, workspaceId: string, why: string): Promise<void> {
  const stopped = await tx.update(billingAccounts).set({ topUpSince: null }).where(and(eq(billingAccounts.workspaceId, workspaceId), isNotNull(billingAccounts.topUpSince))).returning({ id: billingAccounts.workspaceId });
  if (stopped.length > 0) logger.info({ workspaceId, why }, 'Automatic top-up is off');
}

/** How many packs automatic top-up bought or is buying in the calendar month, in UTC, of `now`. */
const boughtThisMonth = (db: Queryable, workspaceId: string, now: Date) =>
  db.$count(topUps, and(eq(topUps.workspaceId, workspaceId), gte(topUps.startedAt, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth()))), or(isNull(topUps.outcome), inArray(topUps.outcome, ['paid', 'refunded']))));

/** When the card was last refused, unless one was saved or charged since. */
export async function cardRefusedAt(db: Queryable, workspaceId: string): Promise<Date | null> {
  const [last] = await db.select({ outcome: topUps.outcome, closedAt: topUps.closedAt }).from(topUps).where(eq(topUps.workspaceId, workspaceId)).orderBy(desc(topUps.startedAt)).limit(1);
  if (last?.outcome !== 'failed') return null;
  const saved = await db.$count(checkouts, and(eq(checkouts.workspaceId, workspaceId), eq(checkouts.product, 'card'), eq(checkouts.outcome, 'paid'), gt(checkouts.closedAt, last.closedAt!)));
  return saved > 0 ? null : last.closedAt;
}

/** How automatic top-up stands for a workspace. */
export async function topUpOf(db: Queryable, account: BillingAccount | null, now: Date) {
  if (account === null || account.topUpPack === null) return null;
  const { workspaceId, topUpPack: pack, topUpBelow: below, topUpMost: most, topUpSince: since } = account;
  return { on: since !== null, pack, below: below!, most: most!, bought: await boughtThisMonth(db, workspaceId, now), refusedAt: since === null ? await cardRefusedAt(db, workspaceId) : null };
}

/** The pack a workspace is to be topped up with now, or null when its automatic top-up is off or it holds credits enough. */
async function packNeeded(db: Queryable, logger: Logger, workspaceId: string): Promise<{ pack: PackId; most: number } | null> {
  const account = await accountOf(db, workspaceId);
  if (!account || account.topUpSince === null || (await isLifetime(db, logger, workspaceId))) return null;
  return (await creditBalance(db, workspaceId)) < account.topUpBelow! ? { pack: account.topUpPack!, most: account.topUpMost! } : null;
}

/** Records a top-up when the workspace needs one and has not bought its most this month. */
const begin = (db: Database, logger: Logger, workspaceId: string, now: Date): Promise<TopUp | null> =>
  db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    const needed = await packNeeded(tx, logger, workspaceId);
    if (needed === null) return null;
    const bought = await boughtThisMonth(tx, workspaceId, now);
    if (bought >= needed.most) {
      logger.info({ workspaceId, bought }, 'Not topped up: the workspace bought its most this month');
      return null;
    }
    const [topUp = null] = await tx.insert(topUps).values({ workspaceId, pack: needed.pack, startedAt: now }).onConflictDoNothing().returning();
    return topUp;
  });

/** Closes a top-up and then runs `give`. Returns false when it was closed before or is gone with its workspace. */
const close = (db: Database, logger: Logger, { id: topUpId, workspaceId, pack }: TopUp, outcome: NonNullable<TopUp['outcome']>, now: Date, give: (tx: Queryable) => Promise<void> = async () => {}): Promise<boolean> =>
  db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    const closed = await tx.update(topUps).set({ outcome, closedAt: now }).where(and(eq(topUps.id, topUpId), isNull(topUps.closedAt))).returning({ id: topUps.id });
    if (closed.length === 0) return false;
    await give(tx);
    logger.info({ topUpId, workspaceId, pack, outcome }, 'Top-up closed');
    return true;
  });

/** A card that is refused, or gone, is not charged again until the user turns automatic top-up on again. */
async function refused(db: Database, logger: Logger, topUp: TopUp, status: string, now: Date): Promise<void> {
  const { id: topUpId, workspaceId } = topUp;
  logger.warn({ topUpId, workspaceId, status }, 'Top-up not paid: the card was refused or there is none');
  await close(db, logger, topUp, 'failed', now, tx => stopTopUps(tx, logger, workspaceId, 'its card was refused'));
}

/**
 * Charges the workspace's saved card for a top-up and adds the pack's credits, both once: a charge made before, by a
 * worker that stopped or lost Stripe's answer, is found by its mark. One not charged yet that is not needed any more is
 * closed. Throws, after logging, when Stripe can't say how the charge went; the next run then looks again.
 */
export async function settleTopUp(db: Database, ask: AskStripe, logger: Logger, topUp: TopUp, now: Date): Promise<void> {
  const { id: topUpId, workspaceId, pack, startedAt } = topUp;
  const account = await accountOf(db, workspaceId);
  if (account === null) return logger.info({ topUpId, workspaceId }, 'Top-up left alone: its workspace was deleted');
  const { customerId } = account;
  const find = async () => {
    const created = { gte: Math.floor((startedAt.getTime() - CLOCK_MS) / 1000) };
    const { data } = await ask(logger, 'find the charge of a top-up', z.object({ data: z.array(payment) }), stripe => stripe.paymentIntents.list({ customer: customerId, created, limit: 100 }));
    return data.find(({ metadata }) => metadata[TOP_UP_MARK] === topUpId);
  };
  let charge = await find();
  if (!charge) {
    if ((await packNeeded(db, logger, workspaceId))?.pack !== pack) return void (await close(db, logger, topUp, 'expired', now));
    const { card, email } = await savedCard(ask, logger, customerId);
    if (card === null) return refused(db, logger, topUp, 'no card', now);
    const { cents, credits } = PRODUCTS[pack];
    try {
      charge = await ask(logger, 'charge a top-up', payment, stripe =>
        stripe.paymentIntents.create(
          {
            amount: cents,
            currency: 'usd',
            customer: customerId,
            payment_method: card,
            allowed_payment_method_types: ['card'],
            off_session: true,
            confirm: true,
            description: `ClientSearch: ${credits.toLocaleString('en')} credits, bought by automatic top-up`,
            // Stripe emails a receipt, so no one is charged without word of it.
            ...(email === null ? {} : { receipt_email: email }),
            metadata: { [TOP_UP_MARK]: topUpId }
          },
          { idempotencyKey: `top-up:${topUpId}` }
        )
      );
    } catch (err) {
      if (!(err instanceof StripeFailed)) throw err;
      // Stripe answers a refused card with an error, and keeps the charge that says so.
      charge = await find();
      if (!charge) throw err;
    }
  }
  const { id: paymentId, status } = charge;
  if (status === 'processing') return logger.info({ topUpId, workspaceId, paymentId }, 'Top-up is being paid');
  if (status !== 'succeeded') {
    // Ended, so that it can never be paid later.
    if (status !== 'canceled') await ask(logger, 'end the charge of a top-up', payment, stripe => stripe.paymentIntents.cancel(paymentId));
    return refused(db, logger, topUp, status, now);
  }
  const paid = await close(db, logger, topUp, 'paid', now, tx => grantPack(tx, logger, { workspaceId, credits: PRODUCTS[pack].credits, source: SOURCES.payment(paymentId) }, now));
  if (!paid && (await accountOf(db, workspaceId)) === null) logger.error({ topUpId, workspaceId, paymentId }, 'A top-up was paid as its account was deleted: refund it in Stripe');
}

/** Tops up every workspace that turned it on and has fewer credits than it set, and settles the top-ups still open. One that fails does not stop the others. */
export async function topUpCredits(db: Database, ask: AskStripe, logger: Logger, now: Date, signal: AbortSignal): Promise<void> {
  const open = await db.select().from(topUps).where(isNull(topUps.closedAt));
  const balance = db.select({ total: sql`coalesce(sum(${creditEntries.amount}), 0)` }).from(creditEntries).where(eq(creditEntries.workspaceId, billingAccounts.workspaceId));
  const low = await db.select({ workspaceId: billingAccounts.workspaceId }).from(billingAccounts).where(and(isNotNull(billingAccounts.topUpSince), lt(sql`(${balance})`, billingAccounts.topUpBelow)));
  const started = new Set(open.map(({ workspaceId }) => workspaceId));
  const due = [...open.map(topUp => ({ workspaceId: topUp.workspaceId, topUp })), ...low.filter(({ workspaceId }) => !started.has(workspaceId)).map(({ workspaceId }) => ({ workspaceId, topUp: null }))];
  await eachAlone(logger, 'top up a workspace', due, signal, async ({ workspaceId, topUp }) => {
    const going = topUp ?? (await begin(db, logger, workspaceId, now));
    if (going) await settleTopUp(db, ask, logger, going, now);
  });
}
