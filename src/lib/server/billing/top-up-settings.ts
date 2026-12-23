import { eq } from 'drizzle-orm';
import { single } from '../db/rows.js';
import { billingAccounts } from '../db/schema.js';
import { isLifetime } from '../providers/keys.js';
import { customerOf } from './accounts.js';
import { startCheckout, type CheckoutStart } from './checkouts.js';
import { lockCredits } from './credits.js';
import type { Desk } from './desk.js';
import { savedCard } from './top-up-charges.js';
import { cardRefusedAt, startTopUps, type TopUpSettings } from './top-ups.js';

/** The workspace that is topped up, its user's address for receipts, and the app's own address, which Stripe's page leads back to. */
export interface Buyer {
  workspaceId: string;
  email: string;
  origin: string;
}

/**
 * Sets automatic top-up for a workspace and turns it on. With no card kept in Stripe, or one that was refused, it returns
 * the address of Stripe's page to save one, and is on once that is done.
 */
export async function saveTopUp({ db, ask, logger, now }: Desk, buyer: Buyer, { pack, below, most }: TopUpSettings): Promise<'on' | CheckoutStart> {
  const { workspaceId, email, origin } = buyer;
  if (await isLifetime(db, logger, workspaceId)) return 'lifetime';
  const customerId = await customerOf(db, ask, logger, workspaceId, email, now);
  const { since } = single(await db.update(billingAccounts).set({ topUpPack: pack, topUpBelow: below, topUpMost: most }).where(eq(billingAccounts.workspaceId, workspaceId)).returning({ since: billingAccounts.topUpSince }));
  logger.info({ workspaceId, pack, below, most, on: since !== null }, 'Automatic top-up set');
  if (since !== null) return 'on';
  if ((await cardRefusedAt(db, workspaceId)) !== null || (await savedCard(ask, logger, customerId)).card === null) return startCheckout(db, ask, logger, origin, buyer, 'card', now);
  return db.transaction(async tx => {
    await lockCredits(tx, workspaceId);
    return (await startTopUps(tx, logger, workspaceId, now)) ? 'on' : 'lifetime';
  });
}
