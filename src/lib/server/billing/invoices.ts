import { and, eq, gt, lte, notExists } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { billingAccounts, creditEntries } from '../db/schema.js';
import { eachAlone } from '../jobs/each-alone.js';
import { subscribed, syncSubscription } from './accounts.js';
import { grantMonth, SOURCES } from './credits.js';
import { PRODUCTS } from './products.js';
import type { AskStripe } from './stripe.js';

/** How long the credits of a month outlast it, so searches go on while the next month's payment is on its way. */
const GRACE_MS = 86_400_000;

const invoice = z.object({
  customer: z.string().min(1),
  status: z.string(),
  /** Why Stripe made it: a subscription's first month, its next one, or something else. */
  billing_reason: z.string().nullable(),
  lines: z.object({ data: z.array(z.object({ period: z.object({ end: z.int().positive() }) })).min(1) })
});
const MONTHS = new Set(['subscription_create', 'subscription_cycle']);

/**
 * Gives a workspace the month an invoice of its plan paid for, once, and returns that workspace. One of no workspace of
 * ours, one not paid, or one for anything but a month gives nothing and returns null.
 */
export async function settleInvoice(db: Database, ask: AskStripe, logger: Logger, invoiceId: string, now: Date): Promise<string | null> {
  const { customer, status, billing_reason: reason, lines } = await ask(logger, 'read an invoice', invoice, stripe => stripe.invoices.retrieve(invoiceId));
  const [account] = await db.select({ workspaceId: billingAccounts.workspaceId }).from(billingAccounts).where(eq(billingAccounts.customerId, customer));
  if (!account || status !== 'paid' || reason === null || !MONTHS.has(reason)) {
    logger.info({ invoiceId, workspaceId: account?.workspaceId ?? null, status, reason }, 'Invoice gives no credits: it is not a paid month of a workspace’s plan');
    return null;
  }
  const over = Math.max(...lines.data.map(({ period }) => period.end)) * 1000;
  await grantMonth(db, logger, { workspaceId: account.workspaceId, credits: PRODUCTS.monthly.credits, source: SOURCES.invoice(invoiceId) }, new Date(over + GRACE_MS), now);
  return account.workspaceId;
}

/** How long after a plan starts or its month is over it is looked up in Stripe, which takes about an hour to charge for the next one. */
const LATE_MS = 2 * 3_600_000;

/**
 * Looks up in Stripe every monthly plan that is not over but whose month is, and gives it the month it paid for since:
 * Stripe's message may have never come, or failed again and again. One that fails does not stop the others.
 */
export async function settleLateMonths(db: Database, ask: AskStripe, logger: Logger, now: Date, signal: AbortSignal): Promise<void> {
  const accounts = await db.select().from(billingAccounts).where(and(lte(billingAccounts.createdAt, new Date(now.getTime() - LATE_MS)), notExists(db.select().from(creditEntries).where(and(eq(creditEntries.workspaceId, billingAccounts.workspaceId), gt(creditEntries.expiresAt, new Date(now.getTime() + GRACE_MS - LATE_MS)))))));
  await eachAlone(logger, 'settle a late month', accounts.filter(subscribed).map(({ workspaceId, subscriptionId }) => ({ workspaceId, subscriptionId: subscriptionId! })), signal, async ({ workspaceId, subscriptionId }) => {
    const invoiceId = await syncSubscription(db, ask, logger, subscriptionId, now);
    if (invoiceId !== null && (await settleInvoice(db, ask, logger, invoiceId, now)) !== null) logger.warn({ workspaceId, invoiceId }, 'Month given late: Stripe’s message of it did not come or was not acted on');
  });
}
