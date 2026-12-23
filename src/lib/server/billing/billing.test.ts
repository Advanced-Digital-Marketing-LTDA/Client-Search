import { randomUUID } from 'node:crypto';
import { eq, isNull } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { billingAccounts, checkouts, creditEntries, jobs, workspaces } from '../db/schema.js';
import { jobHandlers } from '../jobs/kinds.js';
import type { ClaimedJob } from '../jobs/queue.js';
import { NO_EMAILS } from '../testing/alerts.js';
import { ORIGIN } from '../testing/auth.js';
import { appConnection } from '../testing/database.js';
import { givePlan, newWorkspace } from '../testing/finds.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { captureLogs, type CapturedLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { answerAsStripe, signedEvent, TEST_STRIPE_KEY, TEST_WEBHOOK_SECRET, type TestStripe } from '../testing/stripe.js';
import { accountOf, CUSTOMERS_JOB, syncSubscription, waitForCredits } from './accounts.js';
import { checkoutOf, settleCheckout, startCheckout, type Checkout } from './checkouts.js';
import { creditBalance, creditsLeft, grantPack, grantsOf } from './credits.js';
import { END_BILLING_JOB, queueEndOfBilling } from './end.js';
import { receiveEvent, STRIPE_EVENT_JOB } from './events.js';
import { settleInvoice } from './invoices.js';
import type { ProductId } from './products.js';
import { stripeAt, StripeFailed, type AskStripe } from './stripe.js';

const { db, pool } = appConnection();
let service: SearchStandIn;
let stripe: TestStripe;
let ask: AskStripe;
beforeAll(async () => {
  service = await startSearchStandIn();
  stripe = answerAsStripe(service);
  ask = stripeAt(service.origin, TEST_STRIPE_KEY);
});
afterAll(async () => {
  await service.close();
  await pool.end();
});

const MINUTE_MS = 60_000;
const quiet = () => captureLogs().logger;
const runner = { keys: { mode: 'hosted' as const, appKeys: {}, sealKey: Buffer.alloc(32, 6) }, endpoints: {} as never, sources: {} as never, claude: '' };
/** Runs a job as the worker does. */
const work = (kind: string, payload: unknown, now = new Date(), logs = captureLogs(), as: AskStripe | null = ask) =>
  jobHandlers(db, runner, NO_EMAILS, as)[kind]!(payload, { job: { id: randomUUID(), kind } as ClaimedJob, logger: logs.logger, now, signal: new AbortController().signal });

const start = (workspaceId: string, product: ProductId, now = new Date(), logs = captureLogs()) => startCheckout(db, ask, logs.logger, ORIGIN, { workspaceId, email: 'buyer@clientsearch.example' }, product, now);
const checkoutsOf = (workspaceId: string) => db.select().from(checkouts).where(eq(checkouts.workspaceId, workspaceId)).orderBy(checkouts.startedAt);
/** Opens a checkout for a workspace, a new one unless told otherwise. */
async function opened(product: ProductId, workspaceId?: string, now = new Date()) {
  const id = workspaceId ?? (await newWorkspace(db)).id;
  const url = await start(id, product, now);
  expect(url).toBeInstanceOf(URL);
  const checkout = (await checkoutsOf(id)).find(each => each.product === product && each.closedAt === null)!;
  return { workspaceId: id, url: url as URL, checkout, sessionId: checkout.sessionId! };
}
const settle = (checkout: Checkout, now = new Date(), logs = captureLogs()) => settleCheckout(db, ask, logs.logger, checkout, now);
/** A workspace with the monthly plan, bought at the checkout. */
async function subscriber() {
  const { workspaceId, checkout, sessionId } = await opened('monthly');
  const paid = stripe.pay(sessionId);
  await settle(checkout);
  return { workspaceId, subscriptionId: paid.subscription!, invoiceId: paid.invoice!, customer: paid.customer };
}
const settingsOf = async (workspaceId: string) => {
  const account = (await accountOf(db, workspaceId))!;
  return { id: account.subscriptionId, status: account.subscriptionStatus, renewsAt: account.renewsAt, endsAt: account.endsAt };
};
const errorsIn = (logs: CapturedLogs) => logs.lines().filter(line => Number(line.level) >= 50);

describe('startCheckout', () => {
  it('opens Stripe’s checkout for a pack, with its price, the buyer’s customer and the way back', async () => {
    const now = new Date();
    const { url, checkout, workspaceId, sessionId } = await opened('credits_1500', undefined, now);
    expect(url.pathname).toBe(`/pay/${sessionId}`);
    const { customerId } = (await accountOf(db, workspaceId))!;
    expect(stripe.customers.get(customerId)?.email).toBe('buyer@clientsearch.example');
    const { fields } = stripe.asked('POST', 'checkout/sessions').at(-1)!;
    expect(Object.fromEntries(fields)).toEqual({
      mode: 'payment',
      customer: customerId,
      client_reference_id: checkout.id,
      'line_items[0][price]': 'price_credits_1500',
      'line_items[0][quantity]': '1',
      'allowed_payment_method_types[0]': 'card',
      success_url: `${ORIGIN}/settings/billing?checkout=${checkout.id}`,
      cancel_url: `${ORIGIN}/settings/billing`,
      expires_at: String(Math.floor((now.getTime() + 60 * MINUTE_MS) / 1000))
    });
    expect(checkout).toMatchObject({ product: 'credits_1500', outcome: null, startedAt: now });
  });

  it('leads back to the checkout that is open already, and opens a new one once that one is over', async () => {
    const { workspaceId, url, sessionId } = await opened('credits_5000');
    expect(await start(workspaceId, 'credits_5000')).toEqual(url);
    expect(await checkoutsOf(workspaceId)).toHaveLength(1);
    // Another product has a checkout of its own, for the same customer.
    await opened('credits_1500', workspaceId);
    expect(stripe.sessions.size).toBeGreaterThan(1);
    expect(new Set([...stripe.sessions.values()].filter(each => each.customer === stripe.sessions.get(sessionId)!.customer))).toHaveProperty('size', 2);
    Object.assign(stripe.sessions.get(sessionId)!, { status: 'expired', url: null });
    expect(await start(workspaceId, 'credits_5000')).not.toEqual(url);
    expect((await checkoutsOf(workspaceId)).map(each => each.outcome).sort()).toEqual([null, null, 'expired'].sort());
  });

  it('gives the workspace what an earlier checkout paid for when it buys the same again', async () => {
    const { workspaceId, sessionId } = await opened('credits_1500');
    stripe.pay(sessionId);
    await opened('credits_1500', workspaceId);
    expect(await creditBalance(db, workspaceId)).toBe(1_500);
  });

  it('sells one monthly plan to a workspace, and packs beside it', async () => {
    const { workspaceId } = await subscriber();
    const asked = stripe.asked('POST', 'checkout/sessions').length;
    expect(await start(workspaceId, 'monthly')).toBe('subscribed');
    // A plan whose payment failed can still be paid, so a second one is not sold either.
    await db.update(billingAccounts).set({ subscriptionStatus: 'past_due' }).where(eq(billingAccounts.workspaceId, workspaceId));
    expect(await start(workspaceId, 'monthly')).toBe('subscribed');
    expect(stripe.asked('POST', 'checkout/sessions')).toHaveLength(asked);
    await opened('credits_10000', workspaceId);
    await db.update(billingAccounts).set({ subscriptionStatus: 'canceled' }).where(eq(billingAccounts.workspaceId, workspaceId));
    await opened('monthly', workspaceId);
  });

  it('sells no second monthly plan to a workspace that paid for one and did not come back, and gives it its month', async () => {
    const { workspaceId, sessionId } = await opened('monthly');
    stripe.pay(sessionId);
    const asked = stripe.asked('POST', 'checkout/sessions').length;
    expect(await start(workspaceId, 'monthly')).toBe('subscribed');
    expect(await creditBalance(db, workspaceId)).toBe(2_000);
    expect(stripe.asked('POST', 'checkout/sessions')).toHaveLength(asked);
  });

  it('sells no second monthly plan to a workspace that pays for one while the second checkout is made', async () => {
    const { id } = await newWorkspace(db);
    const asked = stripe.asked('POST', 'checkout/sessions').length;
    const payingMeanwhile: AskStripe = async (logger, what, answer, call) => {
      if (what === 'find a price') await givePlan(db, id);
      return ask(logger, what, answer, call);
    };
    expect(await startCheckout(db, payingMeanwhile, quiet(), ORIGIN, { workspaceId: id, email: 'buyer@clientsearch.example' }, 'monthly', new Date())).toBe('subscribed');
    expect(stripe.asked('POST', 'checkout/sessions')).toHaveLength(asked);
    expect(await checkoutsOf(id)).toMatchObject([{ outcome: 'failed', sessionId: null }]);
  });

  it('makes one customer when a plan and a pack are bought at once', async () => {
    const { id } = await newWorkspace(db);
    const before = stripe.customers.size;
    const both = await Promise.all([start(id, 'monthly'), start(id, 'credits_1500')]);
    expect(both).toEqual([expect.any(URL), expect.any(URL)]);
    expect(stripe.customers.size).toBe(before + 1);
  });

  it('has the customer removed when the workspace was deleted while Stripe made it', async () => {
    const { id } = await newWorkspace(db);
    const deleting: AskStripe = async (logger, what, answer, call) => {
      const answered = await ask(logger, what, answer, call);
      if (what === 'make a customer') await db.delete(workspaces).where(eq(workspaces.id, id));
      return answered;
    };
    const logs = captureLogs();
    await expect(startCheckout(db, deleting, logs.logger, ORIGIN, { workspaceId: id, email: 'buyer@clientsearch.example' }, 'credits_1500', new Date())).rejects.toThrow(`Workspace ${id} was deleted`);
    const [failure] = errorsIn(logs) as { customerId: string }[];
    expect(stripe.customers.get(failure!.customerId)?.deleted).toBeUndefined();
    const queued = (await db.select().from(jobs).where(eq(jobs.kind, END_BILLING_JOB))).find(({ payload }) => (payload as { customerIds: string[] }).customerIds.includes(failure!.customerId))!;
    await work(END_BILLING_JOB, queued.payload);
    expect(stripe.customers.get(failure!.customerId)?.deleted).toBe(true);
  });

  /** Has Stripe make a workspace's customer for a server that stops before it records it, and returns that customer's id and the job left to find it. */
  async function strayCustomer() {
    const { id: workspaceId } = await newWorkspace(db);
    const stopping: AskStripe = async (logger, what, answer, call) => {
      const answered = await ask(logger, what, answer, call);
      if (what === 'make a customer') throw new Error('the server stopped');
      return answered;
    };
    const now = new Date();
    await expect(startCheckout(db, stopping, quiet(), ORIGIN, { workspaceId, email: 'buyer@clientsearch.example' }, 'credits_1500', now)).rejects.toThrow('the server stopped');
    expect(await accountOf(db, workspaceId)).toBeNull();
    const [customer, ...others] = [...stripe.customers.values()].filter(each => each.metadata.workspace === workspaceId);
    expect(others).toEqual([]);
    const job = (await db.select().from(jobs).where(eq(jobs.kind, CUSTOMERS_JOB))).find(({ payload }) => (payload as { workspaceId: string }).workspaceId === workspaceId)!;
    // Stripe can take an hour to find what it just made.
    expect(job.runAt.getTime() - now.getTime()).toBeGreaterThan(60 * MINUTE_MS);
    return { workspaceId, customerId: customer!.id, job };
  }
  const removalOf = async (customerId: string) => (await db.select().from(jobs).where(eq(jobs.kind, END_BILLING_JOB))).find(({ payload }) => (payload as { customerIds: string[] }).customerIds.includes(customerId));

  it('finds the customer a server that stopped did not record, and records it', async () => {
    const { workspaceId, customerId, job } = await strayCustomer();
    for (let time = 0; time < 2; time += 1) await work(CUSTOMERS_JOB, job.payload);
    expect(await accountOf(db, workspaceId)).toMatchObject({ customerId, subscriptionId: null });
    expect(await removalOf(customerId)).toBeUndefined();
  });

  it('has a customer no server recorded removed when its workspace was deleted since, or has another one', async () => {
    const deleted = await strayCustomer();
    await db.delete(workspaces).where(eq(workspaces.id, deleted.workspaceId));
    const replaced = await strayCustomer();
    await db.insert(billingAccounts).values({ workspaceId: replaced.workspaceId, customerId: `cus_${randomUUID()}` });
    for (const { customerId, job } of [deleted, replaced]) {
      await work(CUSTOMERS_JOB, job.payload);
      expect(await removalOf(customerId)).toBeDefined();
      expect((await accountOf(db, (job.payload as { workspaceId: string }).workspaceId))?.customerId).not.toBe(customerId);
    }
  });

  it('opens one checkout when the button is pressed twice at once', async () => {
    const { id } = await newWorkspace(db);
    const before = stripe.sessions.size;
    const both = await Promise.all([start(id, 'credits_1500'), start(id, 'credits_1500')]);
    expect(stripe.sessions.size).toBe(before + 1);
    // The other press gets the same address, or is told the checkout is still opening.
    const [address] = [...stripe.sessions.values()].slice(-1);
    expect(new Set(both.map(String))).toEqual(both.includes('opening') ? new Set([address!.url, 'opening']) : new Set([address!.url]));
    expect(await checkoutsOf(id)).toHaveLength(1);
    expect(await db.select().from(billingAccounts).where(eq(billingAccounts.workspaceId, id))).toHaveLength(1);
  });

  it('closes the checkout Stripe refused to open, so the next try opens another', async () => {
    const { id } = await newWorkspace(db);
    service.answer('/v1/checkout/sessions', { status: 400, body: { error: { type: 'invalid_request_error', code: 'parameter_missing', message: 'no' } } });
    const now = new Date();
    await expect(start(id, 'credits_1500', now)).rejects.toThrow(StripeFailed);
    expect(await checkoutsOf(id)).toMatchObject([{ outcome: 'failed', closedAt: now, sessionId: null }]);
    await opened('credits_1500', id);
  });

  it('gives out no address when the workspace was deleted while Stripe opened the checkout', async () => {
    const { id } = await newWorkspace(db);
    const deleting: AskStripe = async (logger, what, answer, call) => {
      if (what === 'open a checkout') await db.delete(workspaces).where(eq(workspaces.id, id));
      return ask(logger, what, answer, call);
    };
    await expect(startCheckout(db, deleting, quiet(), ORIGIN, { workspaceId: id, email: 'buyer@clientsearch.example' }, 'credits_1500', new Date())).rejects.toThrow();
  });
});

describe('settleCheckout', () => {
  it('leaves an open one open, and gives a paid pack’s credits once, however many ask at the same time', async () => {
    const { workspaceId, checkout, url, sessionId } = await opened('credits_5000');
    expect(await settle(checkout)).toEqual({ open: true, url });
    expect(await creditBalance(db, workspaceId)).toBe(0);
    stripe.pay(sessionId);
    const now = new Date();
    expect(await Promise.all([settle(checkout, now), settle(checkout, now), settle(checkout, now)])).toEqual(Array.from({ length: 3 }, () => ({ open: false, outcome: 'paid' })));
    expect(await creditsLeft(db, workspaceId)).toEqual({ total: 5_000, plan: 0 });
    const closed = (await checkoutOf(db, workspaceId, checkout.id))!;
    expect(closed).toMatchObject({ outcome: 'paid', closedAt: now });
    // Once closed, Stripe is not asked again.
    const asked = stripe.asked('GET', `checkout/sessions/${sessionId}`).length;
    expect(await settle(closed)).toEqual({ open: false, outcome: 'paid' });
    expect(stripe.asked('GET', `checkout/sessions/${sessionId}`)).toHaveLength(asked);
  });

  it('starts the monthly plan with its first month’s credits, which run out a day after the month', async () => {
    const { workspaceId, subscriptionId, invoiceId } = await subscriber();
    const end = stripe.subscriptions.get(subscriptionId)!.items.data[0]!.current_period_end * 1000;
    expect(await settingsOf(workspaceId)).toEqual({ id: subscriptionId, status: 'active', renewsAt: new Date(end), endsAt: null });
    expect(await creditsLeft(db, workspaceId)).toEqual({ total: 2_000, plan: 2_000 });
    expect(await db.select().from(creditEntries).where(eq(creditEntries.workspaceId, workspaceId))).toMatchObject([{ source: `invoice:${invoiceId}`, expiresAt: new Date(end + 24 * 60 * MINUTE_MS) }]);
  });

  it('gives nothing for one that ran out, or that is complete but not paid', async () => {
    const [over, unpaid] = [await opened('credits_1500'), await opened('credits_1500')];
    Object.assign(stripe.sessions.get(over.sessionId)!, { status: 'expired', url: null });
    expect(await settle(over.checkout)).toEqual({ open: false, outcome: 'expired' });
    stripe.pay(unpaid.sessionId).payment_status = 'unpaid';
    await expect(settle(unpaid.checkout)).rejects.toThrow('complete but not paid');
    expect((await checkoutOf(db, unpaid.workspaceId, unpaid.checkout.id))!.closedAt).toBeNull();
    for (const { workspaceId } of [over, unpaid]) expect(await creditBalance(db, workspaceId)).toBe(0);
  });

  it('fails loudly for a paid plan that Stripe gives no subscription for', async () => {
    const { checkout, sessionId } = await opened('monthly');
    stripe.pay(sessionId).subscription = null;
    await expect(settle(checkout)).rejects.toThrow('has no subscription or invoice');
  });

  it('gives up on one that Stripe never named, five minutes after its start', async () => {
    const { id } = await newWorkspace(db);
    const startedAt = new Date();
    const [lost] = await db.insert(checkouts).values({ workspaceId: id, product: 'credits_1500', startedAt }).returning();
    const later = (ms: number) => new Date(startedAt.getTime() + ms);
    expect(await start(id, 'credits_1500', later(5 * MINUTE_MS - 1))).toBe('opening');
    expect(await settle(lost!, later(5 * MINUTE_MS))).toEqual({ open: false, outcome: 'failed' });
  });

  it('leaves the plan’s checkout open while its invoice paid for no month, and gives the month once it did', async () => {
    const { workspaceId, checkout, sessionId } = await opened('monthly');
    const invoice = stripe.invoices.get(stripe.pay(sessionId).invoice!)!;
    invoice.status = 'open';
    await expect(settle(checkout)).rejects.toThrow(StripeFailed);
    expect((await checkoutOf(db, workspaceId, checkout.id))!.outcome).toBeNull();
    invoice.status = 'paid';
    expect(await settle(checkout)).toEqual({ open: false, outcome: 'paid' });
    expect(await creditBalance(db, workspaceId)).toBe(2_000);
  });

  it('finds a checkout only for the workspace it belongs to', async () => {
    const [mine, other] = [await opened('credits_1500'), await opened('credits_1500')];
    expect(await checkoutOf(db, mine.workspaceId, mine.checkout.id)).toEqual(mine.checkout);
    expect(await checkoutOf(db, other.workspaceId, mine.checkout.id)).toBeNull();
  });
});

describe('the worker', () => {
  it('gives the months it had no word of and ends the plans that are over, one that fails not stopping the others, and looks up no plan before it is late', async () => {
    // It reaches every plan started two hours before its time, so these start before any other test's.
    const over = new Date('1971-02-01T00:00:00.000Z');
    const after = (hours: number) => new Date(over.getTime() + hours * 60 * MINUTE_MS);
    const [renewed, ended, broken, unpaid] = [await subscriber(), await subscriber(), await subscriber(), await subscriber()];
    for (const { workspaceId } of [renewed, ended, broken, unpaid]) {
      await db.update(billingAccounts).set({ createdAt: new Date('1971-01-01T00:00:00.000Z') }).where(eq(billingAccounts.workspaceId, workspaceId));
      // The month's credits last a day longer than the month.
      await db.update(creditEntries).set({ expiresAt: after(24) }).where(eq(creditEntries.workspaceId, workspaceId));
    }
    stripe.renew(renewed.subscriptionId);
    stripe.renew(unpaid.subscriptionId).status = 'open';
    for (const { subscriptionId } of [ended, broken]) stripe.subscriptions.get(subscriptionId)!.status = 'canceled';
    stripe.subscriptions.get(broken.subscriptionId)!.items.data = [];
    const balances = () => Promise.all([renewed, ended, unpaid].map(({ workspaceId }) => creditBalance(db, workspaceId)));
    await db.insert(creditEntries).values({ workspaceId: renewed.workspaceId, amount: -500, reason: 'test run' });
    await work('late-months', {}, new Date(after(2).getTime() - 1));
    expect(await balances()).toEqual([1_500, 2_000, 2_000]);
    await expect(work('late-months', {}, after(2))).rejects.toThrow('Failed to settle a late month for 1 of 4');
    expect(await balances()).toEqual([2_000, 2_000, 2_000]);
    expect((await settingsOf(ended.workspaceId)).status).toBe('canceled');
    // The one settled and the one that is over are not looked up again; the unpaid one is until it is paid.
    await expect(work('late-months', {}, after(3))).rejects.toThrow('for 1 of 2');
  });

  it('settles the checkouts Stripe sent no word of, one that fails not stopping the others', async () => {
    // It reaches every checkout started by its time, so these start before any other test's.
    const now = new Date('1975-01-01T00:00:00.000Z');
    const [broken, paid, recent] = [await opened('credits_1500', undefined, now), await opened('credits_1500', undefined, now), await opened('credits_1500', undefined, new Date(now.getTime() + 1))];
    stripe.pay(broken.sessionId).payment_status = 'unpaid';
    for (const { sessionId } of [paid, recent]) stripe.pay(sessionId);
    await expect(work('open-checkouts', {}, new Date(now.getTime() + 5 * MINUTE_MS))).rejects.toThrow('Failed to settle a checkout for 1 of 2');
    expect(await creditBalance(db, paid.workspaceId)).toBe(1_500);
    expect(await creditBalance(db, recent.workspaceId)).toBe(0);
    stripe.sessions.get(broken.sessionId)!.payment_status = 'paid';
    await settle(broken.checkout);
  });

  it('has no checkouts to settle on a self-hosted server, and says so when it is sent work for Stripe there', async () => {
    const logs = captureLogs();
    for (const kind of ['open-checkouts', 'late-months']) await work(kind, {}, new Date(), logs, null);
    expect(errorsIn(logs)).toEqual([]);
    for (const kind of [STRIPE_EVENT_JOB, END_BILLING_JOB]) await expect(work(kind, {}, new Date(), logs, null)).rejects.toThrow('DEPLOYMENT_MODE differs');
  });

  it('takes back plan credits that ran out', async () => {
    const { id } = await newWorkspace(db);
    const over = new Date('1974-01-01T00:00:00.000Z');
    await db.insert(creditEntries).values({ workspaceId: id, amount: 70, reason: 'monthly plan', source: randomUUID(), createdAt: new Date('1973-12-01T00:00:00.000Z'), expiresAt: over, chargedBefore: 0 });
    await work('plan-credit-expiry', {}, over);
    expect(await creditBalance(db, id)).toBe(0);
  });
});

describe('settleInvoice', () => {
  it('starts each paid month at the plan’s credits, once, whatever was left', async () => {
    const { workspaceId, subscriptionId } = await subscriber();
    await db.insert(creditEntries).values({ workspaceId, amount: -500, reason: 'test run' });
    const { id } = stripe.renew(subscriptionId);
    await settleInvoice(db, ask, quiet(), id, new Date());
    await settleInvoice(db, ask, quiet(), id, new Date());
    expect(await creditsLeft(db, workspaceId)).toEqual({ total: 2_000, plan: 2_000 });
  });

  it('gives nothing for an invoice that is not paid, is for something else or is not a workspace’s', async () => {
    const { workspaceId, subscriptionId } = await subscriber();
    const open = stripe.renew(subscriptionId);
    open.status = 'open';
    const change = stripe.renew(subscriptionId);
    change.billing_reason = 'subscription_update';
    const foreign = stripe.subscribe('cus_of_another_app').invoice;
    for (const { id } of [open, change, foreign]) await settleInvoice(db, ask, quiet(), id, new Date());
    expect(await creditBalance(db, workspaceId)).toBe(2_000);
  });
});

describe('syncSubscription', () => {
  it('follows Stripe: a failed payment, a cancellation and the end', async () => {
    const { workspaceId, subscriptionId } = await subscriber();
    const kept = stripe.subscriptions.get(subscriptionId)!;
    const end = kept.items.data[0]!.current_period_end;
    for (const [change, status, endsAt] of [
      [{ status: 'past_due' }, 'past_due', null],
      [{ status: 'active', cancel_at: end }, 'active', new Date(end * 1000)],
      [{ status: 'canceled' }, 'canceled', new Date(end * 1000)]
    ] as const) {
      Object.assign(kept, change);
      await syncSubscription(db, ask, quiet(), subscriptionId);
      expect(await settingsOf(workspaceId)).toMatchObject({ status, endsAt });
    }
  });

  it('keeps how the plan stands now when it changed while an earlier look was on its way', async () => {
    const { workspaceId, subscriptionId } = await subscriber();
    let reads = 0;
    const canceledMeanwhile: AskStripe = async (logger, what, answer, call) => {
      const answered = await ask(logger, what, answer, call);
      if ((reads += 1) === 1) stripe.subscriptions.get(subscriptionId)!.status = 'canceled';
      return answered;
    };
    await syncSubscription(db, canceledMeanwhile, quiet(), subscriptionId);
    expect((await settingsOf(workspaceId)).status).toBe('canceled');
  });

  it('takes a new plan in place of one that is over, and never an old one in place of the new', async () => {
    const { workspaceId, subscriptionId: first, customer } = await subscriber();
    stripe.subscriptions.get(first)!.status = 'canceled';
    await syncSubscription(db, ask, quiet(), first);
    const { id: second } = stripe.subscribe(customer).subscription;
    await syncSubscription(db, ask, quiet(), second);
    const logs = captureLogs();
    await syncSubscription(db, ask, logs.logger, first);
    expect(await settingsOf(workspaceId)).toMatchObject({ id: second, status: 'active' });
    expect(errorsIn(logs)).toEqual([]);
    // Two plans that both go on is money taken twice, which only a person can put right.
    const { subscription: third, invoice } = stripe.subscribe(customer);
    await syncSubscription(db, ask, logs.logger, third.id);
    expect(await settingsOf(workspaceId)).toMatchObject({ id: second });
    expect(errorsIn(logs)).toEqual([expect.objectContaining({ workspaceId, subscriptionId: third.id, kept: second })]);
    // Its month was paid for, so it is given all the same, once.
    const months = async () => (await grantsOf(db, workspaceId)).length;
    const before = await months();
    for (let time = 0; time < 2; time += 1) await work(STRIPE_EVENT_JOB, { type: 'invoice.paid', id: invoice.id });
    expect(await months()).toBe(before + 1);
  });

  it('leaves alone a subscription of a customer it does not know', async () => {
    const before = await db.$count(billingAccounts);
    await syncSubscription(db, ask, quiet(), stripe.subscribe('cus_unknown').subscription.id);
    expect(await db.$count(billingAccounts)).toBe(before);
  });
});

describe('waitForCredits', () => {
  it('lets every search of a workspace with credits run, and the free ones of one with a paid plan', async () => {
    const { id } = await newWorkspace(db);
    expect(await waitForCredits(db, id)).toBe('every');
    await givePlan(db, id);
    expect(await waitForCredits(db, id)).toBe('paid');
    await db.update(billingAccounts).set({ subscriptionStatus: 'past_due' }).where(eq(billingAccounts.workspaceId, id));
    expect(await waitForCredits(db, id)).toBe('every');
    await db.transaction(tx => grantPack(tx, quiet(), { workspaceId: id, credits: 1, source: randomUUID() }, new Date()));
    expect(await waitForCredits(db, id)).toBe('none');
  });
});

describe('Stripe’s events', () => {
  const jobOfEvent = async (eventId: string) => (await db.select().from(jobs).where(eq(jobs.dedupeKey, `${STRIPE_EVENT_JOB}:${eventId}`)))[0];
  const receive = (sent: { body: string; signature: string | null }, now = new Date(), logs = captureLogs()) => receiveEvent(db, logs.logger, TEST_WEBHOOK_SECRET, sent.body, sent.signature, now);

  it('ends with the same plan and credits, in whatever order and however often they come', async () => {
    const orders = fc.shuffledSubarray(['completed', 'updated', 'first', 'second', 'completed again', 'second again'], { minLength: 6 });
    await fc.assert(
      fc.asyncProperty(orders, async order => {
        const { workspaceId, sessionId } = await opened('monthly');
        const { subscription, invoice } = stripe.pay(sessionId);
        const next = stripe.renew(subscription!);
        const about: Record<string, [string, string]> = { completed: ['checkout.session.completed', sessionId], updated: ['customer.subscription.updated', subscription!], first: ['invoice.paid', invoice!], second: ['invoice.paid', next.id] };
        for (const name of order) {
          const [type, id] = about[name.replace(' again', '')]!;
          await work(STRIPE_EVENT_JOB, { type, id });
        }
        await db.update(creditEntries).set({ expiresAt: new Date('1972-01-01T00:00:00.000Z') }).where(eq(creditEntries.source, `invoice:${invoice!}`));
        await work('plan-credit-expiry', {}, new Date('1972-01-01T00:00:00.000Z'));
        expect(await creditsLeft(db, workspaceId)).toEqual({ total: 2_000, plan: 2_000 });
        expect((await settingsOf(workspaceId)).renewsAt).toEqual(new Date(stripe.subscriptions.get(subscription!)!.items.data[0]!.current_period_end * 1000));
        expect((await checkoutsOf(workspaceId))[0]!.outcome).toBe('paid');
      }),
      { numRuns: 12 }
    );
  }, 30_000);

  it('closes a checkout Stripe says ran out, and leaves alone one it does not know', async () => {
    const { checkout, workspaceId, sessionId } = await opened('credits_1500');
    Object.assign(stripe.sessions.get(sessionId)!, { status: 'expired', url: null });
    await work(STRIPE_EVENT_JOB, { type: 'checkout.session.expired', id: sessionId });
    expect((await checkoutOf(db, workspaceId, checkout.id))!.outcome).toBe('expired');
    const before = [await db.$count(checkouts), await db.$count(checkouts, isNull(checkouts.closedAt))];
    await work(STRIPE_EVENT_JOB, { type: 'checkout.session.completed', id: 'cs_of_another_app' });
    expect([await db.$count(checkouts), await db.$count(checkouts, isNull(checkouts.closedAt))]).toEqual(before);
  });

  it('ends a plan Stripe says is over', async () => {
    const { workspaceId, subscriptionId } = await subscriber();
    stripe.subscriptions.get(subscriptionId)!.status = 'canceled';
    await work(STRIPE_EVENT_JOB, { type: 'customer.subscription.deleted', id: subscriptionId });
    expect((await settingsOf(workspaceId)).status).toBe('canceled');
  });

  it('queues a signed event once, holding only what it is about', async () => {
    const now = new Date();
    const sent = signedEvent('invoice.paid', 'in_1', now);
    expect([await receive(sent, now), await receive(sent, now)]).toEqual([true, true]);
    expect(await jobOfEvent(sent.id)).toMatchObject({ kind: STRIPE_EVENT_JOB, payload: { type: 'invoice.paid', id: 'in_1' }, runAt: now, maxAttempts: 30 });
  });

  it('takes an event of a type nothing acts on without queuing it', async () => {
    const sent = signedEvent('customer.created', 'cus_1', new Date());
    expect(await receive(sent)).toBe(true);
    expect(await jobOfEvent(sent.id)).toBeUndefined();
  });

  it('refuses an event with no signature, another’s signature, an old one or a changed body, without logging what it holds', async () => {
    const now = new Date();
    const good = signedEvent('invoice.paid', 'in_secret', now);
    const cases = [
      { ...good, signature: null },
      { ...good, signature: signedEvent('invoice.paid', 'in_secret', now, { id: good.id, secret: 'whsec_other' }).signature },
      { ...good, signature: signedEvent('invoice.paid', 'in_secret', new Date(now.getTime() - 6 * MINUTE_MS), { id: good.id }).signature },
      { ...good, body: good.body.replace('in_secret', 'in_forged') }
    ];
    for (const sent of cases) {
      const logs = captureLogs();
      expect(await receive(sent, now, logs)).toBe(false);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, signed: sent.signature !== null }));
      expect(logs.raw()).not.toMatch(/in_(secret|forged)/);
    }
    expect(await jobOfEvent(good.id)).toBeUndefined();
  });

  it('refuses, as an error, a signed event it cannot read', async () => {
    const logs = captureLogs();
    expect(await receive(signedEvent('invoice.paid', '', new Date()), new Date(), logs)).toBe(false);
    expect(errorsIn(logs)).toEqual([expect.objectContaining({ reason: ['data.object.id: too_small'] })]);
  });
});

describe('the end of a workspace’s billing', () => {
  it('waits for a customer being recorded for the workspace, so that one is removed from Stripe too', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    const customerId = `cus_${randomUUID()}`;
    const deleting = appConnection('clientsearch-billing-end');
    let ending!: Promise<void>;
    let ended = false;
    await db.transaction(async tx => {
      await tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).for('key share');
      ending = deleting.db.transaction(inner => queueEndOfBilling(inner, quiet(), [workspaceId], new Date())).finally(() => (ended = true));
      await expect.poll(async () => ended || (await sessionsWaitingForLock(db, 'clientsearch-billing-end', workspaces)) === 1, { timeout: 4000 }).toBe(true);
      await tx.insert(billingAccounts).values({ workspaceId, customerId });
    });
    await ending;
    await deleting.pool.end();
    const queued = await db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.kind, END_BILLING_JOB));
    expect(queued).toContainEqual({ payload: expect.objectContaining({ customerIds: [customerId] }) });
  });

  const endOf = async (workspaceId: string) => {
    const customerId = (await accountOf(db, workspaceId))?.customerId;
    await queueEndOfBilling(db, quiet(), [workspaceId], new Date());
    const queued = await db.select().from(jobs).where(eq(jobs.kind, END_BILLING_JOB));
    return queued.find(({ payload }) => (payload as { customerIds: string[] }).customerIds.includes(customerId ?? 'none'));
  };

  it('closes its open checkouts and deletes its customer, which ends its plan, and does no harm when done twice', async () => {
    const { workspaceId, subscriptionId, customer } = await subscriber();
    const { sessionId } = await opened('credits_1500', workspaceId);
    const queued = (await endOf(workspaceId))!;
    expect(queued).toMatchObject({ payload: { customerIds: [customer], sessionIds: [sessionId] }, maxAttempts: 50 });
    for (let time = 0; time < 2; time += 1) await work(END_BILLING_JOB, queued.payload);
    expect(stripe.sessions.get(sessionId)!.status).toBe('expired');
    expect(stripe.subscriptions.get(subscriptionId)!.status).toBe('canceled');
    expect(stripe.customers.get(customer)).toMatchObject({ deleted: true, email: null });
  });

  it('says as an error that a checkout was paid before it could be closed, so a person refunds it', async () => {
    const { sessionId } = await opened('credits_1500');
    stripe.pay(sessionId);
    const logs = captureLogs();
    await work(END_BILLING_JOB, { customerIds: [], sessionIds: [sessionId] }, new Date(), logs);
    expect(errorsIn(logs)).toEqual([expect.objectContaining({ sessionId, msg: 'A deleted workspace paid for a checkout it got nothing for: refund it in Stripe' })]);
  });

  it('deletes the customer though a checkout could not be closed, and fails so that it is tried again', async () => {
    const { workspaceId } = await opened('credits_1500');
    const { customerId } = (await accountOf(db, workspaceId))!;
    await expect(work(END_BILLING_JOB, { customerIds: [customerId], sessionIds: ['cs_unknown'] })).rejects.toThrow('for 1 of 2');
    expect(stripe.customers.get(customerId)?.deleted).toBe(true);
  });

  it('is nothing for a workspace that never went to the checkout', async () => {
    expect(await endOf((await newWorkspace(db)).id)).toBeUndefined();
  });
});
