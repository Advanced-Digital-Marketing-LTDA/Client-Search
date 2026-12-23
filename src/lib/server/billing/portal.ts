import type { Logger } from 'pino';
import { z } from 'zod';
import type { BillingAccount } from './accounts.js';
import { BILLING_PATH } from './checkouts.js';
import type { AskStripe } from './stripe.js';

const portal = z.object({ url: z.url().transform(url => new URL(url)) });

/** Opens the pages where Stripe lets a customer change their card, cancel their plan and see their invoices. */
export async function openPortal(ask: AskStripe, logger: Logger, origin: string, { workspaceId, customerId }: BillingAccount): Promise<URL> {
  const { url } = await ask(logger, 'open the billing pages', portal, stripe => stripe.billingPortal.sessions.create({ customer: customerId, return_url: new URL(BILLING_PATH, origin).toString() }));
  logger.info({ workspaceId }, 'Billing pages opened');
  return url;
}
