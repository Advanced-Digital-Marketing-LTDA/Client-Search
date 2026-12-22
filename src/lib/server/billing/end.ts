import { and, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Queryable } from '../db/client.js';
import { billingAccounts, checkouts, workspaces } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';
import { enqueueJob } from '../jobs/queue.js';
import type { AskStripe } from './stripe.js';

/** The job that removes deleted workspaces from Stripe, so it charges nothing more for them. */
export const END_BILLING_JOB = 'end-billing';
/** How many times it is tried: over about two days, for until it is done a deleted workspace may be charged. */
const END_ATTEMPTS = 50;

const payload = z.object({ customerIds: z.array(z.string().min(1)), sessionIds: z.array(z.string().min(1)) });

/** Queues the removal from Stripe of workspaces about to be deleted, in the transaction that deletes them. */
export async function queueEndOfBilling(tx: Queryable, logger: Logger, workspaceIds: readonly string[], now: Date): Promise<void> {
  // A customer being recorded for one of them meanwhile is waited for, so it is removed too.
  await tx.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.id, [...workspaceIds])).orderBy(workspaces.id).for('update');
  const accounts = await tx.select({ customerId: billingAccounts.customerId }).from(billingAccounts).where(inArray(billingAccounts.workspaceId, [...workspaceIds]));
  // One that never went to the checkout is not known to Stripe.
  if (accounts.length === 0) return;
  const open = await tx.select({ sessionId: checkouts.sessionId }).from(checkouts).where(and(inArray(checkouts.workspaceId, [...workspaceIds]), isNull(checkouts.closedAt), isNotNull(checkouts.sessionId)));
  await queueRemoval(tx, logger, accounts.map(({ customerId }) => customerId), open.map(({ sessionId }) => sessionId!), now);
}

/** Queues the removal of customers from Stripe, once their checkouts are closed. */
export async function queueRemoval(db: Queryable, logger: Logger, customerIds: string[], sessionIds: string[], now: Date): Promise<void> {
  await enqueueJob(db, logger, { kind: END_BILLING_JOB, payload: { customerIds, sessionIds } satisfies z.input<typeof payload>, runAt: now, maxAttempts: END_ATTEMPTS });
}

/** Closes a checkout, so it can't be paid any more. */
async function expireCheckout(ask: AskStripe, logger: Logger, sessionId: string): Promise<void> {
  const session = z.object({ status: z.string() });
  const { status } = await ask(logger, 'read a checkout', session, stripe => stripe.checkout.sessions.retrieve(sessionId));
  if (status === 'open') await ask(logger, 'close a checkout', session, stripe => stripe.checkout.sessions.expire(sessionId));
  if (status === 'complete') logger.error({ sessionId }, 'A deleted workspace paid for a checkout it got nothing for: refund it in Stripe');
  else logger.info({ sessionId, was: status }, 'Checkout of a deleted workspace closed');
}

/** Deletes a customer, with their email address and cards. Stripe then cancels their plan at once and keeps the invoices. */
async function deleteCustomer(ask: AskStripe, logger: Logger, customerId: string): Promise<void> {
  const { deleted } = await ask(logger, 'read a customer', z.object({ deleted: z.boolean().optional() }), stripe => stripe.customers.retrieve(customerId));
  if (!deleted) await ask(logger, 'delete a customer', z.object({ deleted: z.literal(true) }), stripe => stripe.customers.del(customerId));
  logger.info({ customerId, before: deleted === true }, 'Customer of a deleted workspace deleted');
}

/** Removes deleted workspaces from Stripe: their open checkouts first, so a plan bought in one meanwhile ends with its customer. */
export async function endBilling(ask: AskStripe, logger: Logger, job: unknown, signal: AbortSignal): Promise<void> {
  const { customerIds, sessionIds } = payload.parse(job);
  const steps = [...sessionIds.map(id => ({ id, step: 'checkout' })), ...customerIds.map(id => ({ id, step: 'customer' }))];
  await eachAlone(logger, 'end the billing of a deleted workspace', steps, signal, ({ id, step }) => (step === 'checkout' ? expireCheckout(ask, logger, id) : deleteCustomer(ask, logger, id)));
}
