import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { billingAccounts } from '../db/schema.js';
import { grantMonth } from './credits.js';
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

/** Gives a workspace the month an invoice of its plan paid for, once. One of no workspace of ours, or for anything but a month, gives nothing. */
export async function settleInvoice(db: Database, ask: AskStripe, logger: Logger, invoiceId: string, now: Date): Promise<void> {
  const { customer, status, billing_reason: reason, lines } = await ask(logger, 'read an invoice', invoice, stripe => stripe.invoices.retrieve(invoiceId));
  const [account] = await db.select({ workspaceId: billingAccounts.workspaceId }).from(billingAccounts).where(eq(billingAccounts.customerId, customer));
  if (!account || status !== 'paid' || reason === null || !MONTHS.has(reason)) {
    logger.info({ invoiceId, workspaceId: account?.workspaceId ?? null, status, reason }, 'Invoice gives no credits: it is not a paid month of a workspace’s plan');
    return;
  }
  const over = Math.max(...lines.data.map(({ period }) => period.end)) * 1000;
  await grantMonth(db, logger, { workspaceId: account.workspaceId, credits: PRODUCTS.monthly.credits, source: `invoice:${invoiceId}` }, new Date(over + GRACE_MS), now);
}
