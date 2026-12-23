import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import Stripe from 'stripe';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { checkouts } from '../db/schema.js';
import { enqueueJob } from '../jobs/queue.js';
import { whyUnread } from '../unread.js';
import { syncSubscription } from './accounts.js';
import { settleCheckout } from './checkouts.js';
import { settleInvoice } from './invoices.js';
import { chargeRefunded, disputeClosed } from './refunds.js';
import type { AskStripe } from './stripe.js';

/** The job that acts on one event Stripe sent. */
export const STRIPE_EVENT_JOB = 'stripe-event';
/** How many times an event is tried: over about a day, so one outlasts a long failure of Stripe or of the app. */
const EVENT_ATTEMPTS = 30;

type Act = (db: Database, ask: AskStripe, logger: Logger, id: string, now: Date) => Promise<unknown>;

const checkoutChanged: Act = async (db, ask, logger, sessionId, now) => {
  const [checkout] = await db.select().from(checkouts).where(eq(checkouts.sessionId, sessionId));
  if (checkout) await settleCheckout(db, ask, logger, checkout, now);
  else logger.info({ sessionId }, 'Stripe event left alone: its checkout is no workspace’s');
};
const subscriptionChanged: Act = (db, ask, logger, id, now) => syncSubscription(db, ask, logger, id, now);

/** The events ClientSearch acts on. Each only says what to look up, since events come late, twice and in any order. */
const ACTS = {
  'checkout.session.completed': checkoutChanged,
  'checkout.session.expired': checkoutChanged,
  'invoice.paid': settleInvoice,
  'customer.subscription.updated': subscriptionChanged,
  'customer.subscription.deleted': subscriptionChanged,
  'charge.refunded': chargeRefunded,
  'charge.dispute.closed': disputeClosed
} satisfies Record<string, Act>;
type EventType = keyof typeof ACTS;
export const EVENT_TYPES = Object.keys(ACTS) as [EventType, ...EventType[]];

const event = z.object({ id: z.string().min(1), type: z.string(), data: z.object({ object: z.object({ id: z.string().min(1) }) }) });
const payload = z.object({ type: z.enum(EVENT_TYPES), id: z.string().min(1) });

/**
 * Takes one event as Stripe sent it, checks that Stripe signed it, and queues it for the worker, once however often it
 * comes. The queue is its inbox: it holds only what the event is about, never the event. Returns whether the event is Stripe's.
 */
export async function receiveEvent(db: Database, logger: Logger, webhookSecret: string, body: string, signature: string | null, now: Date): Promise<boolean> {
  let sent: z.infer<typeof event>;
  try {
    sent = event.parse(Stripe.webhooks.constructEvent(body, signature ?? '', webhookSecret, undefined, undefined, now.getTime()));
  } catch (err) {
    // The library's error quotes the body, which holds what a customer typed.
    if (err instanceof Stripe.errors.StripeSignatureVerificationError) logger.warn({ signed: signature !== null }, 'Stripe event refused: its signature is missing, old or wrong');
    else logger.error({ reason: whyUnread(err) }, 'Stripe event refused: it cannot be read');
    return false;
  }
  const { id: eventId, type } = sent;
  const { data: about } = payload.safeParse({ type, id: sent.data.object.id });
  if (about) await enqueueJob(db, logger, { kind: STRIPE_EVENT_JOB, payload: about, runAt: now, dedupeKey: `${STRIPE_EVENT_JOB}:${eventId}`, maxAttempts: EVENT_ATTEMPTS });
  else logger.debug({ eventId, type }, 'Stripe event of a type nothing acts on');
  return true;
}

/** Acts on an event the queue holds. */
export async function actOnEvent(db: Database, ask: AskStripe, logger: Logger, job: unknown, now: Date): Promise<void> {
  const { type, id } = payload.parse(job);
  await ACTS[type](db, ask, logger, id, now);
}
