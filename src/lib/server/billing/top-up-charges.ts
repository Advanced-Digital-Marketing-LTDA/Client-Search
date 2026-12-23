import type { Logger } from 'pino';
import { z } from 'zod';
import { PRODUCTS, type PackId } from './products.js';
import { StripeFailed, type AskStripe } from './stripe.js';

/** What a charge of a top-up is marked with in Stripe: the top-up's id. */
export const TOP_UP_MARK = 'clientsearch_top_up';
/** How much earlier than ours Stripe's clock may say a charge was made. */
const CLOCK_MS = 5 * 60_000;

const id = z.string().min(1);
const customer = z.object({ email: z.string().nullable(), invoice_settings: z.object({ default_payment_method: z.object({ id, type: z.string() }).nullable() }) });
const payment = z.object({ id, status: id, metadata: z.record(z.string(), z.string()) });
export type TopUpCharge = z.infer<typeof payment>;

/** A top-up and the customer in Stripe it charges. */
export interface Charged {
  topUpId: string;
  customerId: string;
  startedAt: Date;
}

/** The card Stripe charges for a customer by default, or null when it keeps none or what it keeps is no card, and the address their receipts go to. */
export async function savedCard(ask: AskStripe, logger: Logger, customerId: string): Promise<{ card: string | null; email: string | null }> {
  const { email, invoice_settings: settings } = await ask(logger, 'read a customer', customer, stripe => stripe.customers.retrieve(customerId, { expand: ['invoice_settings.default_payment_method'] }));
  const kept = settings.default_payment_method;
  return { card: kept?.type === 'card' ? kept.id : null, email };
}

/** The charge Stripe made for a top-up, found by its mark, or null when it made none. */
export async function findCharge(ask: AskStripe, logger: Logger, { topUpId, customerId, startedAt }: Charged): Promise<TopUpCharge | null> {
  const created = { gte: Math.floor((startedAt.getTime() - CLOCK_MS) / 1000) };
  const { data } = await ask(logger, 'find the charge of a top-up', z.object({ data: z.array(payment) }), stripe => stripe.paymentIntents.list({ customer: customerId, created, limit: 100 }));
  return data.find(({ metadata }) => metadata[TOP_UP_MARK] === topUpId) ?? null;
}

/** Charges a card for a top-up, once for each `chargingAt`, and returns the charge, also one that was refused. */
export async function chargeCard(ask: AskStripe, logger: Logger, charged: Charged, { card, email, pack, chargingAt }: { card: string; email: string | null; pack: PackId; chargingAt: Date }): Promise<TopUpCharge> {
  const { topUpId, customerId } = charged;
  const { cents, credits } = PRODUCTS[pack];
  if (email === null) logger.warn({ topUpId, customerId }, 'Top-up charged without a receipt: Stripe has no email address of its customer');
  try {
    return await ask(logger, 'charge a top-up', payment, stripe =>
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
          ...(email === null ? {} : { receipt_email: email }),
          metadata: { [TOP_UP_MARK]: topUpId }
        },
        { idempotencyKey: `top-up:${topUpId}:${chargingAt.getTime()}` }
      )
    );
  } catch (err) {
    if (!(err instanceof StripeFailed)) throw err;
    // Stripe answers a refused card with an error, and keeps the charge that says so.
    const refused = await findCharge(ask, logger, charged);
    if (refused === null) throw err;
    return refused;
  }
}

/** Ends a charge that is not paid, so that it never can be. */
export async function endCharge(ask: AskStripe, logger: Logger, { id: paymentId, status }: TopUpCharge): Promise<void> {
  if (status !== 'canceled') await ask(logger, 'end the charge of a top-up', payment, stripe => stripe.paymentIntents.cancel(paymentId));
}

/** Says that a person must refund a top-up that was paid though its credits have nowhere to go. */
export const paidInVain = (logger: Logger, topUpId: string, paymentId: string): void => logger.error({ topUpId, paymentId }, 'A top-up was paid but its credits could not be added: refund it in Stripe');
