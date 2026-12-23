import { and, eq, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { checkouts, creditEntries, topUps } from '../db/schema.js';
import { settleCheckout, type Checkout } from './checkouts.js';
import { lockCredits, SOURCES, takeBack } from './credits.js';
import { settleInvoice } from './invoices.js';
import { endLifetime } from './lifetime.js';
import type { AskStripe } from './stripe.js';
import { TOP_UP_MARK } from './top-up-charges.js';
import { settleTopUp, turnOffTopUps } from './top-ups.js';

const id = z.string().min(1);
const charge = z.object({ payment_intent: id.nullable(), refunded: z.boolean() });
const dispute = z.object({ status: z.string(), charge: id });
const sessions = z.object({ data: z.array(z.object({ id })) });
const payments = z.object({ data: z.array(z.object({ invoice: id })) });

/** Turns automatic top-up off before a refund takes its credits back, which can wait for those held, or it would buy them again at once. */
const stopBuying = (db: Database, logger: Logger, workspaceId: string) => turnOffTopUps(db, logger, workspaceId, 'a payment was refunded');

/** Takes back the credits of an automatic top-up, once, after adding them when that was not done yet. */
async function undoTopUp(db: Database, ask: AskStripe, logger: Logger, topUpId: string, paymentId: string, now: Date): Promise<void> {
  const [topUp] = await db.select().from(topUps).where(eq(topUps.id, topUpId));
  if (!topUp) return logger.info({ topUpId }, 'Refund changes nothing: its top-up is no workspace’s');
  const { workspaceId } = topUp;
  if (topUp.closedAt !== null && topUp.outcome !== 'paid') return logger.info({ topUpId, workspaceId, outcome: topUp.outcome }, 'Refund changes nothing: its top-up is not one that is paid');
  if (topUp.closedAt === null) await settleTopUp(db, ask, logger, topUp, now);
  if ((await db.$count(creditEntries, eq(creditEntries.source, SOURCES.payment(paymentId)))) === 0) return logger.info({ topUpId, workspaceId, paymentId }, 'Refund changes nothing: its payment gave no credits');
  await stopBuying(db, logger, workspaceId);
  await db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    const refunded = await tx.update(topUps).set({ outcome: 'refunded' }).where(and(eq(topUps.id, topUpId), eq(topUps.outcome, 'paid'))).returning({ id: topUps.id });
    if (refunded.length === 0) return logger.info({ topUpId, workspaceId }, 'Refund changes nothing: its top-up is not one that is paid');
    await takeBack(tx, logger, SOURCES.payment(paymentId), now);
    logger.info({ topUpId, workspaceId }, 'Refunded top-up taken back');
  });
}

/** Takes back a pack's credits or the lifetime plan, once, after giving what was not given yet. */
async function undoCheckout(db: Database, ask: AskStripe, logger: Logger, checkout: Checkout, now: Date): Promise<void> {
  const { id: checkoutId, workspaceId, sessionId, product } = checkout;
  const state = await settleCheckout(db, ask, logger, checkout, now);
  if (state.open || state.outcome !== 'paid') return logger.info({ checkoutId, workspaceId, open: state.open }, 'Refund changes nothing: its checkout is not one that is paid');
  await stopBuying(db, logger, workspaceId);
  await db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    const refunded = await tx.update(checkouts).set({ outcome: 'refunded' }).where(and(eq(checkouts.id, checkoutId), eq(checkouts.outcome, 'paid'))).returning({ id: checkouts.id });
    if (refunded.length === 0) return logger.info({ checkoutId, workspaceId }, 'Refund changes nothing: its checkout is not one that is paid');
    if (product === 'lifetime') await endLifetime(tx, logger, workspaceId, now);
    else await takeBack(tx, logger, SOURCES.checkout(sessionId!), now);
    logger.info({ checkoutId, workspaceId, product }, 'Refunded purchase taken back');
  });
}

/** Takes back the credits of a month of the plan, once. */
async function undoMonth(db: Database, logger: Logger, workspaceId: string, invoiceId: string, now: Date): Promise<void> {
  const source = SOURCES.invoice(invoiceId);
  const notRefunded = and(eq(creditEntries.source, source), isNull(creditEntries.refundedAt));
  if ((await db.$count(creditEntries, notRefunded)) === 0) return logger.info({ invoiceId, workspaceId }, 'Refund changes nothing: its month was refunded before');
  await stopBuying(db, logger, workspaceId);
  await db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    const refunded = await tx.update(creditEntries).set({ refundedAt: now }).where(notRefunded).returning({ id: creditEntries.id });
    if (refunded.length === 0) return logger.info({ invoiceId, workspaceId }, 'Refund changes nothing: its month was refunded before');
    await takeBack(tx, logger, source, now);
    logger.info({ invoiceId, workspaceId }, 'Refunded month taken back');
  });
}

/** Takes back what a payment that was returned to its buyer had bought. One that bought nothing here changes nothing. */
async function undoPayment(db: Database, ask: AskStripe, logger: Logger, paymentIntent: string | null, now: Date): Promise<void> {
  if (paymentIntent === null) return logger.info('Refund changes nothing: its charge is of no payment');
  const { metadata } = await ask(logger, 'read a payment', z.object({ metadata: z.record(z.string(), z.string()) }), stripe => stripe.paymentIntents.retrieve(paymentIntent));
  const topUp = z.uuid().safeParse(metadata[TOP_UP_MARK]);
  if (topUp.success) return undoTopUp(db, ask, logger, topUp.data, paymentIntent, now);
  const { data: [session] } = await ask(logger, 'find the checkout of a payment', sessions, stripe => stripe.checkout.sessions.list({ payment_intent: paymentIntent, limit: 1 }));
  const [checkout] = session ? await db.select().from(checkouts).where(eq(checkouts.sessionId, session.id)) : [];
  // The monthly plan's payments are its invoices'.
  if (checkout && checkout.product !== 'monthly') return undoCheckout(db, ask, logger, checkout, now);
  const { data: [payment] } = await ask(logger, 'find the invoice of a payment', payments, stripe => stripe.invoicePayments.list({ payment: { type: 'payment_intent', payment_intent: paymentIntent }, limit: 1 }));
  const workspaceId = payment ? await settleInvoice(db, ask, logger, payment.invoice, now) : null;
  if (!payment || workspaceId === null) return logger.info({ paymentIntent }, 'Refund changes nothing: its payment bought nothing here');
  await undoMonth(db, logger, workspaceId, payment.invoice, now);
}

/** Takes back what a charge that was refunded in full had bought. A refund in part takes back nothing. */
export async function chargeRefunded(db: Database, ask: AskStripe, logger: Logger, chargeId: string, now: Date): Promise<void> {
  const { payment_intent: paymentIntent, refunded } = await ask(logger, 'read a charge', charge, stripe => stripe.charges.retrieve(chargeId));
  if (refunded) await undoPayment(db, ask, logger, paymentIntent, now);
  else logger.warn({ chargeId }, 'Refund in part: what the payment bought stays');
}

/** Takes back what a charge its buyer's bank returned had bought. A dispute that was won changes nothing. */
export async function disputeClosed(db: Database, ask: AskStripe, logger: Logger, disputeId: string, now: Date): Promise<void> {
  const { status, charge: chargeId } = await ask(logger, 'read a dispute', dispute, stripe => stripe.disputes.retrieve(disputeId));
  logger.warn({ disputeId, chargeId, status }, 'Dispute closed');
  if (status !== 'lost') return;
  const { payment_intent: paymentIntent } = await ask(logger, 'read a charge', charge, stripe => stripe.charges.retrieve(chargeId));
  await undoPayment(db, ask, logger, paymentIntent, now);
}
