import { and, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Queryable } from '../db/client.js';
import { billingAccounts, checkouts, workspaces } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';
import { enqueueJob } from '../jobs/queue.js';
import type { AskStripe } from './stripe.js';

/** The job that ends what Stripe would still charge for: all of a deleted workspace, or what a lifetime plan takes the place of. */
export const END_BILLING_JOB = 'end-billing';
/** How many times it is tried: over about two days, for until it is done someone may be charged for nothing. */
const END_ATTEMPTS = 50;

const ids = z.array(z.string().min(1)).default([]);
const payload = z.object({ sessionIds: ids, subscriptionIds: ids, customerIds: ids });

/** Queues the removal from Stripe of workspaces about to be deleted, in the transaction that deletes them. */
export async function queueEndOfBilling(tx: Queryable, logger: Logger, workspaceIds: readonly string[], now: Date): Promise<void> {
  // A customer being recorded for one of them meanwhile is waited for, so it is removed too.
  await tx.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.id, [...workspaceIds])).orderBy(workspaces.id).for('update');
  const accounts = await tx.select({ customerId: billingAccounts.customerId }).from(billingAccounts).where(inArray(billingAccounts.workspaceId, [...workspaceIds]));
  // One that never went to the checkout is not known to Stripe.
  if (accounts.length === 0) return;
  const open = await tx.select({ sessionId: checkouts.sessionId }).from(checkouts).where(and(inArray(checkouts.workspaceId, [...workspaceIds]), isNull(checkouts.closedAt), isNotNull(checkouts.sessionId)));
  await queueEnd(tx, logger, { customerIds: accounts.map(({ customerId }) => customerId), sessionIds: open.map(({ sessionId }) => sessionId!) }, now);
}

/** Queues the end in Stripe of open checkouts, subscriptions and customers. */
export async function queueEnd(db: Queryable, logger: Logger, ending: z.input<typeof payload>, now: Date): Promise<void> {
  await enqueueJob(db, logger, { kind: END_BILLING_JOB, payload: ending, runAt: now, maxAttempts: END_ATTEMPTS });
}

/** Closes a checkout, so it can't be paid any more. */
async function expireCheckout(ask: AskStripe, logger: Logger, sessionId: string): Promise<void> {
  const session = z.object({ status: z.string(), payment_status: z.string() });
  const { status, payment_status: payment } = await ask(logger, 'read a checkout', session, stripe => stripe.checkout.sessions.retrieve(sessionId));
  if (status === 'open') await ask(logger, 'close a checkout', session, stripe => stripe.checkout.sessions.expire(sessionId));
  if (status === 'complete' && payment === 'paid') logger.error({ sessionId }, 'A checkout was paid before it could be closed: refund it in Stripe');
  else logger.info({ sessionId, was: status }, 'Checkout ended');
}

/** Cancels a subscription at once, so it is never charged again. */
async function cancelSubscription(ask: AskStripe, logger: Logger, subscriptionId: string): Promise<void> {
  const subscription = z.object({ status: z.string() });
  const { status } = await ask(logger, 'read a subscription', subscription, stripe => stripe.subscriptions.retrieve(subscriptionId));
  if (status !== 'canceled') await ask(logger, 'cancel a subscription', subscription, stripe => stripe.subscriptions.cancel(subscriptionId));
  logger.info({ subscriptionId, was: status }, 'Subscription ended');
}

/** Deletes a customer, with their email address and cards. Stripe then cancels their plan at once and keeps the invoices. */
async function deleteCustomer(ask: AskStripe, logger: Logger, customerId: string): Promise<void> {
  const { deleted } = await ask(logger, 'read a customer', z.object({ deleted: z.boolean().optional() }), stripe => stripe.customers.retrieve(customerId));
  if (!deleted) await ask(logger, 'delete a customer', z.object({ deleted: z.literal(true) }), stripe => stripe.customers.del(customerId));
  logger.info({ customerId, before: deleted === true }, 'Customer of a deleted workspace deleted');
}

/** Ends what a job names in Stripe: open checkouts first, so a plan bought in one meanwhile ends with its customer. */
export async function endBilling(ask: AskStripe, logger: Logger, job: unknown, signal: AbortSignal): Promise<void> {
  const { sessionIds, subscriptionIds, customerIds } = payload.parse(job);
  const steps = [...sessionIds.map(id => ({ id, end: expireCheckout })), ...subscriptionIds.map(id => ({ id, end: cancelSubscription })), ...customerIds.map(id => ({ id, end: deleteCustomer }))];
  await eachAlone(logger, 'end the billing of a workspace', steps, signal, ({ id, end }) => end(ask, logger, id));
}
