import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { billingAccounts, workspaces } from '../db/schema.js';
import { isLifetime } from '../providers/keys.js';
import { creditBalance } from './credits.js';
import { queueEnd } from './end.js';
import type { AskStripe } from './stripe.js';

export type BillingAccount = typeof billingAccounts.$inferSelect;

/** How a workspace pays, or null when it never went to the checkout. */
export async function accountOf(db: Queryable, workspaceId: string): Promise<BillingAccount | null> {
  return (await db.select().from(billingAccounts).where(eq(billingAccounts.workspaceId, workspaceId)))[0] ?? null;
}

/** How a subscription stands that will never be paid again; one that stands any other way still is or can be. */
const OVER = new Set(['canceled', 'incomplete_expired']);

/** Whether a workspace has a monthly plan that is not over, also one whose last payment failed. */
export const subscribed = (account: Pick<BillingAccount, 'subscriptionStatus'> | null) => account !== null && account.subscriptionStatus !== null && !OVER.has(account.subscriptionStatus);

/**
 * Which searches of a hosted workspace wait for credits: none while it has any, those on paid providers while only its
 * monthly plan is paid, and every one, on the free sources too, when it has neither.
 */
export async function waitForCredits(db: Queryable, workspaceId: string): Promise<'none' | 'paid' | 'every'> {
  if ((await creditBalance(db, workspaceId)) > 0) return 'none';
  return (await accountOf(db, workspaceId))?.subscriptionStatus === 'active' ? 'paid' : 'every';
}

/** The workspace's customer in Stripe, made when it has none. Throws, after logging, when the workspace is deleted meanwhile. */
export async function customerOf(db: Database, ask: AskStripe, logger: Logger, workspaceId: string, email: string, now: Date): Promise<string> {
  const account = await accountOf(db, workspaceId);
  if (account) return account.customerId;
  const { id } = await ask(logger, 'make a customer', z.object({ id: z.string().min(1) }), stripe => stripe.customers.create({ email, metadata: { workspace: workspaceId } }, { idempotencyKey: `customer:${workspaceId}` }));
  const kept = await db.transaction(async tx => {
    // Its deletion waits for this, or was first and found no customer to remove.
    const [workspace] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('key share');
    if (workspace) await tx.insert(billingAccounts).values({ workspaceId, customerId: id }).onConflictDoNothing();
    else await queueEnd(tx, logger, { customerIds: [id] }, now);
    return workspace !== undefined;
  });
  if (!kept) {
    logger.error({ workspaceId, customerId: id }, 'Stripe customer made for a workspace deleted meanwhile; its removal is queued');
    throw new Error(`Workspace ${workspaceId} was deleted while its Stripe customer was made`);
  }
  const { customerId } = single(await db.select({ customerId: billingAccounts.customerId }).from(billingAccounts).where(eq(billingAccounts.workspaceId, workspaceId)));
  logger.info({ workspaceId, customerId }, 'Stripe customer made');
  return customerId;
}

const seconds = z.int().positive().transform(value => new Date(value * 1000));
const subscription = z.object({
  id: z.string().min(1),
  customer: z.string().min(1),
  status: z.string().min(1),
  cancel_at: seconds.nullable(),
  latest_invoice: z.string().nullable(),
  items: z.object({ data: z.array(z.object({ current_period_end: seconds })).min(1) })
});

/**
 * Brings what is kept of a subscription up to date with Stripe, whichever of its events came first. A subscription of
 * a customer that is no workspace's, such as one of a deleted account, is left alone. Returns its latest invoice, or
 * null when it has none or is not the workspace's plan. One of a workspace on the lifetime plan is ended.
 */
export async function syncSubscription(db: Database, ask: AskStripe, logger: Logger, subscriptionId: string, now: Date): Promise<string | null> {
  const { customer: customerId } = await ask(logger, 'read a subscription', subscription, stripe => stripe.subscriptions.retrieve(subscriptionId));
  return db.transaction(async tx => {
    // Read again once the row is locked, so of two reads made at once the later is the one kept.
    const [account] = await tx.select().from(billingAccounts).where(eq(billingAccounts.customerId, customerId)).for('update');
    if (!account) {
      logger.info({ subscriptionId, customerId }, 'Subscription left alone: its customer is no workspace’s');
      return null;
    }
    const { status, cancel_at: endsAt, latest_invoice: invoiceId, items } = await ask(logger, 'read a subscription', subscription, stripe => stripe.subscriptions.retrieve(subscriptionId));
    const { workspaceId } = account;
    if (account.subscriptionId !== null && account.subscriptionId !== subscriptionId && subscribed(account)) {
      const both = !OVER.has(status);
      logger[both ? 'error' : 'info']({ workspaceId, subscriptionId, kept: account.subscriptionId, status }, both ? 'A workspace pays for two monthly plans: cancel one in Stripe' : 'Subscription left alone: the workspace has a newer one');
      return null;
    }
    await tx.update(billingAccounts).set({ subscriptionId, subscriptionStatus: status, renewsAt: items.data[0]!.current_period_end, endsAt }).where(eq(billingAccounts.workspaceId, workspaceId));
    logger.info({ workspaceId, subscriptionId, status, endsAt }, 'Subscription brought up to date');
    if (!OVER.has(status) && (await isLifetime(tx, logger, workspaceId))) {
      logger.warn({ workspaceId, subscriptionId }, 'Monthly plan is ended: its workspace is on the lifetime plan');
      await queueEnd(tx, logger, { subscriptionIds: [subscriptionId] }, now);
    }
    return invoiceId;
  });
}
