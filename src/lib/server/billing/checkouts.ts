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
import type { Desk } from './desk.js';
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
async function close(db: Database, logger: Logger, checkout: Checkout, outcome: NonNullable<Checkout['outcome']>, now: Date, give: (tx: Queryable) => Promise<unknown> = async () => {}): Promise<CheckoutState> {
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

/** Has Stripe charge the card saved in a checkout from now on, unless the checkout was closed meanwhile: its user may have changed to another card since. */
async function keepCard(db: Database, ask: AskStripe, logger: Logger, { id: checkoutId, workspaceId }: Checkout, setupId: string): Promise<void> {
  const { payment_method: card } = await ask(logger, 'read a saved card', z.object({ payment_method: z.string().min(1) }), stripe => stripe.setupIntents.retrieve(setupId));
  const account = await accountOf(db, workspaceId);
  if (account === null) return logger.info({ workspaceId }, 'Saved card left alone: its workspace was deleted');
  if ((await db.$count(checkouts, and(eq(checkouts.id, checkoutId), isNull(checkouts.closedAt)))) === 0) return logger.info({ checkoutId, workspaceId }, 'Saved card left alone: its checkout was closed meanwhile');
  await ask(logger, 'keep a card', z.object({ id: z.string() }), stripe => stripe.customers.update(account.customerId, { invoice_settings: { default_payment_method: card } }));
}

/** How a checkout stands that Stripe gave no id for: still opening, or lost once every request for one is over. */
async function settleUnnamed(db: Database, logger: Logger, checkout: Checkout, now: Date): Promise<CheckoutState> {
  if (now.getTime() - checkout.startedAt.getTime() < LOST_MS) return { open: true, url: null };
  logger.warn({ checkoutId: checkout.id, workspaceId: checkout.workspaceId }, 'Checkout lost: its server stopped before Stripe opened it');
  return close(db, logger, checkout, 'failed', now);
}

/** Starts the monthly plan a checkout paid for, with its first month's credits. Throws, after logging, when Stripe names no paid month. */
async function startPlan(db: Database, ask: AskStripe, logger: Logger, { id: checkoutId, workspaceId }: Checkout, { subscription, invoice }: Pick<z.infer<typeof session>, 'subscription' | 'invoice'>, now: Date): Promise<void> {
  if (subscription === null || invoice === null) throw new Error(`Checkout ${checkoutId} of the monthly plan has no subscription or invoice`);
  await syncSubscription(db, ask, logger, subscription, now);
  if ((await settleInvoice(db, ask, logger, invoice, now)) !== null) return;
  logger.error({ checkoutId, workspaceId, invoiceId: invoice }, 'Checkout complete but its invoice paid for no month');
  throw new StripeFailed(`Checkout ${checkoutId} is complete but its invoice paid for no month`, undefined);
}

/** Gives a workspace what a complete checkout paid for, and closes it. Throws, after logging, when it was not paid. */
async function settlePaid(db: Database, ask: AskStripe, logger: Logger, checkout: Checkout & { sessionId: string }, { payment_status: payment, ...paid }: z.infer<typeof session>, now: Date): Promise<CheckoutState> {
  const { id: checkoutId, workspaceId, sessionId, product } = checkout;
  if (payment === 'unpaid') {
    logger.error({ checkoutId, workspaceId, payment }, 'Checkout complete but not paid');
    throw new StripeFailed(`Checkout ${checkoutId} is complete but not paid`, undefined);
  }
  if (product === 'card') {
    if (paid.setup_intent === null) {
      logger.error({ checkoutId, workspaceId }, 'Checkout complete but Stripe names no card it saved');
      throw new StripeFailed(`Checkout ${checkoutId} saved no card`, undefined);
    }
    await keepCard(db, ask, logger, checkout, paid.setup_intent);
    return close(db, logger, checkout, 'paid', now, tx => startTopUps(tx, logger, workspaceId, now));
  }
  const { kind, credits } = PRODUCTS[product];
  if (kind === 'lifetime') return close(db, logger, checkout, 'paid', now, tx => startLifetime(tx, logger, workspaceId, now));
  if (kind === 'monthly') {
    await startPlan(db, ask, logger, checkout, paid, now);
    return close(db, logger, checkout, 'paid', now);
  }
  return close(db, logger, checkout, 'paid', now, tx => grantPack(tx, logger, { workspaceId, credits, source: SOURCES.checkout(sessionId) }, now));
}

/**
 * Looks up in Stripe how a checkout went and gives its workspace what it paid for. Stripe's message, the user coming
 * back and the worker all call it, in any order and at once: what a payment bought is given once.
 */
export async function settleCheckout(db: Database, ask: AskStripe, logger: Logger, checkout: Checkout, now: Date): Promise<CheckoutState> {
  const { sessionId } = checkout;
  if (checkout.outcome !== null) return { open: false, outcome: checkout.outcome };
  if (sessionId === null) return settleUnnamed(db, logger, checkout, now);
  const found = await ask(logger, 'read a checkout', session, stripe => stripe.checkout.sessions.retrieve(sessionId));
  if (found.status === 'open') return { open: true, url: found.url };
  if (found.status === 'expired') return close(db, logger, checkout, 'expired', now);
  return settlePaid(db, ask, logger, { ...checkout, sessionId }, found, now);
}

/** What Stripe calls a checkout for each kind of purchase. */
const MODES = { monthly: 'subscription', lifetime: 'payment', pack: 'payment', card: 'setup' } as const;

export type CheckoutStart = URL | 'subscribed' | 'lifetime' | 'sold-out' | 'opening';
const NOT_OPENED: Record<Exclude<CheckoutStart, URL>, string> = {
  subscribed: 'You already have the monthly plan.',
  lifetime: 'You have the lifetime plan. Its searches run on your own provider keys and use no credits.',
  'sold-out': 'Every lifetime place is taken.',
  opening: 'A checkout for this is opening already. Try again in five minutes.'
};
/** What the user is told when a checkout was not opened. */
export const whyNotOpened = (why: Exclude<CheckoutStart, URL>) => NOT_OPENED[why];

/** Whose checkout it is and what it is for. */
interface Buying {
  workspaceId: string;
  product: Purchase;
}

/** The plan that keeps a workspace from buying a product, after logging, or null when none does. */
async function planAgainst(db: Queryable, logger: Logger, { workspaceId, product }: Buying): Promise<'lifetime' | 'subscribed' | null> {
  const refused = (plan: 'lifetime' | 'subscribed') => {
    logger.info({ workspaceId, product, plan }, 'Checkout not opened: the workspace has a plan');
    return plan;
  };
  if (await isLifetime(db, logger, workspaceId)) return refused('lifetime');
  if (kindOf(product) !== 'monthly') return null;
  return subscribed(await accountOf(db, workspaceId)) ? refused('subscribed') : null;
}

/** Records a checkout that is about to be opened, with the place one for the lifetime plan holds, or says why it cannot be. */
function recordCheckout(db: Database, logger: Logger, buying: Buying, now: Date): Promise<Checkout | Exclude<CheckoutStart, URL>> {
  const { workspaceId, product } = buying;
  return db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    const [inserted] = await tx.insert(checkouts).values({ workspaceId, product, startedAt: now }).onConflictDoNothing().returning();
    if (!inserted) {
      logger.info({ workspaceId, product }, 'Checkout not opened: another one for the same product is opening');
      return 'opening';
    }
    // Another checkout can have been paid and closed since the plan was looked for; from here on this one is the only one open.
    const refused = (await planAgainst(tx, logger, buying)) ?? (product !== 'lifetime' || (await holdPlace(tx, logger, workspaceId)) ? null : 'sold-out');
    if (refused === null) return inserted;
    await tx.delete(checkouts).where(eq(checkouts.id, inserted.id));
    return refused;
  });
}

/** Asks Stripe to open a recorded checkout for a customer, at a price unless it only saves a card. */
function openInStripe(ask: AskStripe, logger: Logger, origin: string, { id: checkoutId, product }: Checkout, { customer, price }: { customer: string; price: string | null }, now: Date): Promise<z.infer<typeof opened>> {
  const back = new URL(BILLING_PATH, origin);
  const paid = new URL(back);
  paid.searchParams.set(CHECKOUT_PARAM, checkoutId);
  return ask(logger, 'open a checkout', opened, stripe =>
    stripe.checkout.sessions.create(
      {
        mode: MODES[kindOf(product)],
        customer,
        client_reference_id: checkoutId,
        ...(price === null ? {} : { line_items: [{ price, quantity: 1 }] }),
        // A card pays at once, so no checkout is complete before its money is there.
        allowed_payment_method_types: ['card'],
        success_url: paid.toString(),
        cancel_url: back.toString(),
        expires_at: Math.floor((now.getTime() + OPEN_MS) / 1000)
      },
      { idempotencyKey: checkoutId }
    )
  );
}

/** Records the id Stripe gave a checkout. Returns the plan its workspace got meanwhile that rules it out, after queueing its end, or null. */
function nameCheckout(db: Database, logger: Logger, checkout: Checkout, sessionId: string, now: Date): Promise<'lifetime' | 'subscribed' | null> {
  return db.transaction(async tx => {
    await lockCredits(tx, checkout.workspaceId);
    // With its account deleted meanwhile there is no row, and its address is given to no one.
    single(await tx.update(checkouts).set({ sessionId }).where(eq(checkouts.id, checkout.id)).returning({ id: checkouts.id }));
    const refused = await planAgainst(tx, logger, checkout);
    if (refused) await queueEnd(tx, logger, { sessionIds: [sessionId] }, now);
    return refused;
  });
}

/** The address of the checkout a workspace has open for a product, 'opening' while it has none yet, or null when none is open. */
async function openAlready({ db, ask, logger, now }: Desk, { workspaceId, product }: Buying): Promise<URL | 'opening' | null> {
  const [earlier] = await db.select().from(checkouts).where(and(eq(checkouts.workspaceId, workspaceId), eq(checkouts.product, product), isNull(checkouts.closedAt)));
  if (!earlier) return null;
  const state = await settleCheckout(db, ask, logger, earlier, now);
  return state.open ? (state.url ?? 'opening') : null;
}

/**
 * Opens Stripe's checkout for a product, or to save a card, or the one the workspace already has open for it, and returns its address.
 * A workspace with a monthly plan cannot buy another, and one with the lifetime plan nothing at all. A checkout for the
 * lifetime plan holds a place while it is open. It is recorded before Stripe is asked for it. Throws, after
 * logging, a StripeFailed or a PriceUnfit when Stripe does not open it.
 */
export async function startCheckout(db: Database, ask: AskStripe, logger: Logger, origin: string, buyer: { workspaceId: string; email: string }, product: Purchase, now: Date): Promise<CheckoutStart> {
  const { workspaceId, email } = buyer;
  const already = await openAlready({ db, ask, logger, now }, { workspaceId, product });
  if (already) return already;
  const before = await planAgainst(db, logger, { workspaceId, product });
  if (before) return before;
  const price = product === 'card' ? null : await priceOf(ask, logger, product);
  const customer = await customerOf(db, ask, logger, workspaceId, email, now);
  const checkout = await recordCheckout(db, logger, { workspaceId, product }, now);
  if (typeof checkout === 'string') return checkout;
  try {
    const { id: sessionId, url } = await openInStripe(ask, logger, origin, checkout, { customer, price }, now);
    const meanwhile = await nameCheckout(db, logger, checkout, sessionId, now);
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
