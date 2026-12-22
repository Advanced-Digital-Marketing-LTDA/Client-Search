import { and, eq, isNull, lte } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { checkouts } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';
import { isLifetime } from '../providers/keys.js';
import { accountOf, customerOf, subscribed, syncSubscription } from './accounts.js';
import { grantPack, lockCredits, SOURCES } from './credits.js';
import { queueEnd } from './end.js';
import { settleInvoice } from './invoices.js';
import { freePlace, holdPlace, startLifetime } from './lifetime.js';
import { kindOf, priceOf, PRODUCTS, type Purchase } from './products.js';
import { StripeFailed, type AskStripe } from './stripe.js';
import { startTopUps } from './top-ups.js';

export type Checkout = typeof checkouts.$inferSelect;

/** Where the user comes back to from Stripe's pages. */
export const BILLING_PATH = '/settings/billing';
/** The query setting that names the checkout the user comes back from. */
export const CHECKOUT_PARAM = 'checkout';

const MINUTE_MS = 60_000;
/** How long a checkout stays open to pay. */
const OPEN_MS = 60 * MINUTE_MS;
/** How long after its start a checkout Stripe gave no id for was lost: past every request for one. */
const LOST_MS = 5 * MINUTE_MS;

const address = z.url().transform(url => new URL(url));
const opened = z.object({ id: z.string().min(1), url: address });
const session = z.object({
  status: z.enum(['open', 'complete', 'expired']),
  payment_status: z.string(),
  url: address.nullable(),
  subscription: z.string().nullable(),
  invoice: z.string().nullable(),
  setup_intent: z.string().nullable()
});

/** How a checkout stands: still open to pay, at its address in Stripe when it has one, or how it ended. */
export type CheckoutState = { open: true; url: URL | null } | { open: false; outcome: NonNullable<Checkout['outcome']> };

/** One of a workspace's checkouts, or null when it has none by that id. */
export async function checkoutOf(db: Database, workspaceId: string, id: string): Promise<Checkout | null> {
  return (await db.select().from(checkouts).where(and(eq(checkouts.id, id), eq(checkouts.workspaceId, workspaceId))))[0] ?? null;
}

/** Closes a checkout and then runs `give`, unless it was closed meanwhile. One for the lifetime plan that was not paid frees its place. */
async function close(db: Database, logger: Logger, checkout: Checkout, outcome: NonNullable<Checkout['outcome']>, now: Date, give: (tx: Queryable) => Promise<void> = async () => {}): Promise<CheckoutState> {
  const { id: checkoutId, workspaceId, product } = checkout;
  await db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    const closed = await tx.update(checkouts).set({ outcome, closedAt: now }).where(and(eq(checkouts.id, checkoutId), isNull(checkouts.closedAt))).returning({ id: checkouts.id });
    if (closed.length === 0) return;
    if (product === 'lifetime' && outcome !== 'paid') await freePlace(tx, logger, workspaceId);
    await give(tx);
    logger.info({ checkoutId, workspaceId, product, outcome }, 'Checkout closed');
  });
  return { open: false, outcome };
}

/** Has Stripe charge the card saved in a checkout from now on. */
async function keepCard(db: Database, ask: AskStripe, logger: Logger, workspaceId: string, setupId: string): Promise<void> {
  const { payment_method: card } = await ask(logger, 'read a saved card', z.object({ payment_method: z.string().min(1) }), stripe => stripe.setupIntents.retrieve(setupId));
  const account = await accountOf(db, workspaceId);
  if (account === null) return logger.info({ workspaceId }, 'Saved card left alone: its workspace was deleted');
  await ask(logger, 'keep a card', z.object({ id: z.string() }), stripe => stripe.customers.update(account.customerId, { invoice_settings: { default_payment_method: card } }));
}

/**
 * Looks up in Stripe how a checkout went and gives its workspace what it paid for. Stripe's message, the user coming
 * back and the worker all call it, in any order and at once: what a payment bought is given once.
 */
export async function settleCheckout(db: Database, ask: AskStripe, logger: Logger, checkout: Checkout, now: Date): Promise<CheckoutState> {
  const { id: checkoutId, workspaceId, sessionId, product } = checkout;
  if (checkout.outcome !== null) return { open: false, outcome: checkout.outcome };
  if (sessionId === null) {
    if (now.getTime() - checkout.startedAt.getTime() < LOST_MS) return { open: true, url: null };
    logger.warn({ checkoutId, workspaceId }, 'Checkout lost: its server stopped before Stripe opened it');
    return close(db, logger, checkout, 'failed', now);
  }
  const { status, payment_status: payment, url, ...paid } = await ask(logger, 'read a checkout', session, stripe => stripe.checkout.sessions.retrieve(sessionId));
  if (status === 'open') return { open: true, url };
  if (status === 'expired') return close(db, logger, checkout, 'expired', now);
  if (payment === 'unpaid') {
    logger.error({ checkoutId, workspaceId, payment }, 'Checkout complete but not paid');
    throw new StripeFailed(`Checkout ${checkoutId} is complete but not paid`, undefined);
  }
  if (product === 'card') {
    if (paid.setup_intent === null) throw new Error(`Checkout ${checkoutId} saved no card`);
    await keepCard(db, ask, logger, workspaceId, paid.setup_intent);
    return close(db, logger, checkout, 'paid', now, tx => startTopUps(tx, logger, workspaceId, now));
  }
  const { kind, credits } = PRODUCTS[product];
  if (kind === 'lifetime') return close(db, logger, checkout, 'paid', now, tx => startLifetime(tx, logger, workspaceId, now));
  if (kind === 'monthly') {
    if (paid.subscription === null || paid.invoice === null) throw new Error(`Checkout ${checkoutId} of the monthly plan has no subscription or invoice`);
    await syncSubscription(db, ask, logger, paid.subscription, now);
    if ((await settleInvoice(db, ask, logger, paid.invoice, now)) === null) {
      logger.error({ checkoutId, workspaceId, invoiceId: paid.invoice }, 'Checkout complete but its invoice paid for no month');
      throw new StripeFailed(`Checkout ${checkoutId} is complete but its invoice paid for no month`, undefined);
    }
    return close(db, logger, checkout, 'paid', now);
  }
  return close(db, logger, checkout, 'paid', now, tx => grantPack(tx, logger, { workspaceId, credits, source: SOURCES.checkout(sessionId) }, now));
}

/** What Stripe calls a checkout for each kind of purchase. */
const MODES = { monthly: 'subscription', lifetime: 'payment', pack: 'payment', card: 'setup' } as const;

export type CheckoutStart = URL | 'subscribed' | 'lifetime' | 'sold-out' | 'opening';

/**
 * Opens Stripe's checkout for a product, or to save a card, or the one the workspace already has open for it, and returns its address.
 * A workspace with a monthly plan cannot buy another, and one with the lifetime plan nothing at all. A checkout for the
 * lifetime plan holds a place while it is open. It is recorded before Stripe is asked for it. Throws, after
 * logging, a StripeFailed or a PriceUnfit when Stripe does not open it.
 */
export async function startCheckout(db: Database, ask: AskStripe, logger: Logger, origin: string, buyer: { workspaceId: string; email: string }, product: Purchase, now: Date): Promise<CheckoutStart> {
  const { workspaceId, email } = buyer;
  const [earlier] = await db.select().from(checkouts).where(and(eq(checkouts.workspaceId, workspaceId), eq(checkouts.product, product), isNull(checkouts.closedAt)));
  if (earlier) {
    const state = await settleCheckout(db, ask, logger, earlier, now);
    if (state.open) return state.url ?? 'opening';
  }
  const kind = kindOf(product);
  const refusal = async (on: Queryable) => {
    const plan = (await isLifetime(on, logger, workspaceId)) ? 'lifetime' : kind === 'monthly' && subscribed(await accountOf(on, workspaceId)) ? 'subscribed' : null;
    if (plan) logger.info({ workspaceId, product, plan }, 'Checkout not opened: the workspace has a plan');
    return plan;
  };
  const before = await refusal(db);
  if (before) return before;
  const items = product === 'card' ? {} : { line_items: [{ price: await priceOf(ask, logger, product), quantity: 1 }] };
  const customer = await customerOf(db, ask, logger, workspaceId, email, now);
  const checkout = await db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    const [inserted] = await tx.insert(checkouts).values({ workspaceId, product, startedAt: now }).onConflictDoNothing().returning();
    if (!inserted) {
      logger.info({ workspaceId, product }, 'Checkout not opened: another one for the same product is opening');
      return 'opening';
    }
    // Another checkout can have been paid and closed since the plan was looked for; from here on this one is the only one open.
    const refused = (await refusal(tx)) ?? (product !== 'lifetime' || (await holdPlace(tx, logger, workspaceId)) ? null : 'sold-out');
    if (refused === null) return inserted;
    await tx.delete(checkouts).where(eq(checkouts.id, inserted.id));
    return refused;
  });
  if (typeof checkout === 'string') return checkout;
  const back = new URL(BILLING_PATH, origin);
  const paid = new URL(back);
  paid.searchParams.set(CHECKOUT_PARAM, checkout.id);
  try {
    const { id: sessionId, url } = await ask(logger, 'open a checkout', opened, stripe =>
      stripe.checkout.sessions.create(
        {
          mode: MODES[kind],
          customer,
          client_reference_id: checkout.id,
          ...items,
          // A card pays at once, so no checkout is complete before its money is there.
          allowed_payment_method_types: ['card'],
          success_url: paid.toString(),
          cancel_url: back.toString(),
          expires_at: Math.floor((now.getTime() + OPEN_MS) / 1000)
        },
        { idempotencyKey: checkout.id }
      )
    );
    const meanwhile = await db.transaction(async tx => {
      await lockCredits(tx, workspaceId);
      // With its account deleted meanwhile there is no row, and its address is given to no one.
      single(await tx.update(checkouts).set({ sessionId }).where(eq(checkouts.id, checkout.id)).returning({ id: checkouts.id }));
      const refused = await refusal(tx);
      if (refused) await queueEnd(tx, logger, { sessionIds: [sessionId] }, now);
      return refused;
    });
    if (meanwhile) return meanwhile;
    logger.info({ checkoutId: checkout.id, workspaceId, product }, 'Checkout opened');
    return url;
  } catch (err) {
    logger.error({ err, checkoutId: checkout.id, workspaceId, product }, 'Checkout could not be opened');
    // No one was given its address, so no one can pay it.
    await close(db, logger, checkout, 'failed', now);
    throw err;
  }
}

/** Settles the checkouts that should be over by now but are still open here, such as one whose message from Stripe never came. */
export async function settleOldCheckouts(db: Database, ask: AskStripe, logger: Logger, now: Date, signal: AbortSignal): Promise<void> {
  const open = await db.select().from(checkouts).where(and(isNull(checkouts.closedAt), lte(checkouts.startedAt, new Date(now.getTime() - LOST_MS))));
  await eachAlone(logger, 'settle a checkout', open, signal, checkout => settleCheckout(db, ask, logger, checkout, now));
}
