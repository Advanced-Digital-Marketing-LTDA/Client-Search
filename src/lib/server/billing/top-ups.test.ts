import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { billingAccounts, creditEntries, jobs, topUps, workspaces } from '../db/schema.js';
import { ORIGIN } from '../testing/auth.js';
import { billingBench, errorsIn, quiet } from '../testing/billing.js';
import { newWorkspace } from '../testing/finds.js';
import { captureLogs } from '../testing/log-capture.js';
import type { TestCard, TestStripe } from '../testing/stripe.js';
import { accountOf } from './accounts.js';
import { creditBalance } from './credits.js';
import { END_BILLING_JOB } from './end.js';
import { STRIPE_EVENT_JOB } from './events.js';
import { StripeFailed, type AskStripe } from './stripe.js';
import { saveTopUp } from './top-up-settings.js';
import { settleTopUp, topUpOf, type TopUpSettings } from './top-ups.js';

const bench = billingBench();
const { db, work, checkoutsOf, settle, bought } = bench;
let stripe: TestStripe;
beforeAll(() => {
  ({ stripe } = bench);
});

const usual: TopUpSettings = { pack: 'credits_1500', below: 100, most: 3 };
const set = (workspaceId: string, settings: Partial<TopUpSettings> = {}, now = new Date()) => saveTopUp(db, bench.ask, quiet(), ORIGIN, { workspaceId, email: 'buyer@clientsearch.example' }, { ...usual, ...settings }, now);
const openCard = async (workspaceId: string) => (await checkoutsOf(workspaceId)).find(({ product, closedAt }) => product === 'card' && closedAt === null)!;
const stateOf = async (workspaceId: string, now = new Date()) => topUpOf(db, await accountOf(db, workspaceId), now);
const topUpsOf = (workspaceId: string) => db.select().from(topUps).where(eq(topUps.workspaceId, workspaceId)).orderBy(asc(topUps.startedAt));
const spend = (workspaceId: string, credits: number) => db.insert(creditEntries).values({ workspaceId, amount: -credits, reason: 'test run' });
/** Runs the worker's job, which reaches every workspace that is low, so a test ends with none of its own low. */
const run = (now = new Date(), logs = captureLogs()) => work('top-ups', {}, now, logs);
const paymentsOf = async (workspaceId: string) => {
  const { customerId } = (await accountOf(db, workspaceId))!;
  return [...stripe.payments.values()].filter(({ customer }) => customer === customerId);
};
/** A workspace with automatic top-up on and the given card saved. */
async function toppedUp(settings: Partial<TopUpSettings> = {}, card?: TestCard, now = new Date()) {
  const { id } = await newWorkspace(db);
  expect(await set(id, settings, now)).toBeInstanceOf(URL);
  const checkout = await openCard(id);
  stripe.pay(checkout.sessionId!, card);
  await settle(checkout, now);
  return id;
}
const turnOff = (workspaceId: string) => db.update(billingAccounts).set({ topUpSince: null }).where(eq(billingAccounts.workspaceId, workspaceId));

describe('turning automatic top-up on', () => {
  it('has the user save a card at Stripe first, and is on once that is done', async () => {
    const { id } = await newWorkspace(db);
    expect(await stateOf(id)).toBeNull();
    expect(await set(id, { below: 40 })).toBeInstanceOf(URL);
    expect(await stateOf(id)).toEqual({ on: false, pack: 'credits_1500', below: 40, most: 3, bought: 0, refusedAt: null });
    const checkout = await openCard(id);
    const { fields } = stripe.asked('POST', 'checkout/sessions').at(-1)!;
    expect(fields.get('mode')).toBe('setup');
    expect(fields.has('line_items[0][price]')).toBe(false);
    expect(await settle(checkout)).toMatchObject({ open: true });
    stripe.pay(checkout.sessionId!);
    expect(await settle(checkout)).toEqual({ open: false, outcome: 'paid' });
    expect(await stateOf(id)).toMatchObject({ on: true });
    expect(stripe.customers.get((await accountOf(db, id))!.customerId)!.invoice_settings.default_payment_method).toBe('pm_card_visa');
    expect(await creditBalance(db, id)).toBe(0);
    await turnOff(id);
  });

  it('needs no card a second time, and changes how it is set while it is on', async () => {
    const id = await toppedUp();
    expect(await set(id, { pack: 'credits_5000', below: 7, most: 1 })).toBe('on');
    expect(await stateOf(id)).toMatchObject({ on: true, pack: 'credits_5000', below: 7, most: 1 });
    await turnOff(id);
    expect(await set(id)).toBe('on');
    expect(await stateOf(id)).toMatchObject({ on: true, pack: 'credits_1500' });
    expect((await checkoutsOf(id)).filter(({ product }) => product === 'card')).toHaveLength(1);
    await turnOff(id);
  });

  it('is not for a workspace on the lifetime plan, and goes off when it buys that', async () => {
    const id = await toppedUp();
    await bought('lifetime', id);
    expect((await accountOf(db, id))!.topUpSince).toBeNull();
    expect(await set(id)).toBe('lifetime');
    // One that was saving a card as it bought the plan stays off too, and has nothing refunded.
    const { id: other } = await newWorkspace(db);
    await set(other);
    const checkout = await openCard(other);
    await bought('lifetime', other);
    stripe.pay(checkout.sessionId!);
    const logs = captureLogs();
    await settle(checkout, new Date(), logs);
    for (const { payload } of await db.select({ payload: jobs.payload }).from(jobs).where(and(eq(jobs.kind, END_BILLING_JOB), sql`${jobs.payload}::text like ${`%${checkout.sessionId}%`}`))) await work(END_BILLING_JOB, payload, new Date(), logs);
    expect((await accountOf(db, other))!.topUpSince).toBeNull();
    expect(errorsIn(logs)).toEqual([]);
  });
});

describe('the worker’s top-ups', () => {
  it('buy the pack once the credits left are fewer than the user set, on the saved card, with a receipt', async () => {
    const id = await toppedUp({ below: 100 });
    await run();
    expect(await creditBalance(db, id)).toBe(1_500);
    const [payment, ...more] = await paymentsOf(id);
    expect(more).toEqual([]);
    expect(payment).toMatchObject({ amount: 999, payment_method: 'pm_card_visa', status: 'succeeded', receipt_email: 'buyer@clientsearch.example' });
    const { fields } = stripe.asked('POST', 'payment_intents').findLast(({ fields }) => fields.get('customer') === payment!.customer)!;
    expect(Object.fromEntries(fields)).toMatchObject({ currency: 'usd', off_session: 'true', confirm: 'true', 'allowed_payment_method_types[0]': 'card' });
    expect(await topUpsOf(id)).toMatchObject([{ pack: 'credits_1500', outcome: 'paid' }]);
    await spend(id, 1_400);
    await run();
    expect(await paymentsOf(id)).toHaveLength(1);
    await spend(id, 1);
    await run();
    expect(await creditBalance(db, id)).toBe(1_599);
  });

  it('buy no more a calendar month than the user set, and go on in the next', async () => {
    const id = await toppedUp({ below: 10, most: 2 });
    const [late, next] = [new Date('2093-01-31T23:59:59.000Z'), new Date('2093-02-01T00:00:00.000Z')];
    for (let time = 0; time < 3; time += 1) {
      await run(late);
      await spend(id, 1_500);
    }
    // The third run bought nothing, so nothing was there to spend.
    await db.insert(creditEntries).values({ workspaceId: id, amount: 1_500, reason: 'test grant' });
    expect(await paymentsOf(id)).toHaveLength(2);
    expect(await stateOf(id, late)).toMatchObject({ on: true, bought: 2 });
    expect(await stateOf(id, next)).toMatchObject({ bought: 0 });
    await run(next);
    expect(await paymentsOf(id)).toHaveLength(3);
    expect(await creditBalance(db, id)).toBe(1_500);
  });

  it('stop when the card is refused or gone, end the charge, and ask for another card', async () => {
    for (const card of ['pm_card_visa_chargeDeclined', 'pm_card_authenticationRequired', null] as const) {
      const now = new Date();
      const id = await toppedUp({}, card ?? undefined, now);
      const customer = stripe.customers.get((await accountOf(db, id))!.customerId)!;
      if (card === null) customer.invoice_settings.default_payment_method = null;
      const logs = captureLogs();
      await run(now, logs);
      await run(now);
      expect((await paymentsOf(id)).map(({ status }) => status)).toEqual(card === null ? [] : ['canceled']);
      expect(await creditBalance(db, id)).toBe(0);
      expect(await stateOf(id)).toMatchObject({ on: false, bought: 0, refusedAt: now });
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, workspaceId: id, msg: 'Top-up not paid: the card was refused or there is none' }));
      expect(await set(id)).toBeInstanceOf(URL);
      const checkout = await openCard(id);
      stripe.pay(checkout.sessionId!);
      await settle(checkout);
      await run();
      expect(await creditBalance(db, id)).toBe(1_500);
      // The card saved since is not asked for again.
      await turnOff(id);
      expect(await stateOf(id)).toMatchObject({ refusedAt: null });
      expect(await set(id)).toBe('on');
    }
  });

  it('charge once when Stripe’s answer was lost or two workers run at once', async () => {
    const id = await toppedUp();
    const losing: AskStripe = async (logger, what, answer, call) => {
      if (what === 'charge a top-up') {
        await bench.ask(logger, what, answer, call);
        throw new StripeFailed('lost', undefined);
      }
      if (what === 'find the charge of a top-up' && (await paymentsOf(id)).length > 0) throw new StripeFailed('down', undefined);
      return bench.ask(logger, what, answer, call);
    };
    await expect(work('top-ups', {}, new Date(), captureLogs(), losing)).rejects.toThrow('Failed to top up a workspace for 1 of 1');
    expect(await topUpsOf(id)).toMatchObject([{ outcome: null }]);
    expect(await stateOf(id)).toMatchObject({ bought: 1 });
    await Promise.all([run(), run()]);
    expect(await paymentsOf(id)).toHaveLength(1);
    expect(await creditBalance(db, id)).toBe(1_500);
    expect(await topUpsOf(id)).toMatchObject([{ outcome: 'paid' }]);
  });

  it('wait for a charge that is being paid, and drop one not made yet that is not needed any more', async () => {
    const id = await toppedUp();
    const processing: AskStripe = async (logger, what, answer, call) => {
      const answered = await bench.ask(logger, what, answer, call);
      return what === 'charge a top-up' ? Object.assign(answered as object, { status: 'processing' }) as never : answered;
    };
    await work('top-ups', {}, new Date(), captureLogs(), processing);
    expect(await topUpsOf(id)).toMatchObject([{ outcome: null }]);
    expect(await creditBalance(db, id)).toBe(0);
    await run();
    expect(await creditBalance(db, id)).toBe(1_500);
    for (const change of [{ topUpSince: null }, { topUpPack: 'credits_5000' as const }, {}]) {
      const other = await toppedUp();
      const [topUp] = await db.insert(topUps).values({ workspaceId: other, pack: 'credits_1500', startedAt: new Date() }).returning();
      if (Object.keys(change).length > 0) await db.update(billingAccounts).set(change).where(eq(billingAccounts.workspaceId, other));
      else await db.insert(creditEntries).values({ workspaceId: other, amount: 100, reason: 'test grant' });
      await settleTopUp(db, bench.ask, quiet(), topUp!, new Date());
      expect(await topUpsOf(other)).toMatchObject([{ outcome: 'expired' }]);
      expect(await paymentsOf(other)).toEqual([]);
      await turnOff(other);
    }
  });

  it('go on with the other workspaces when one fails', async () => {
    const [broken, fine] = [await toppedUp(), await toppedUp()];
    const { customerId } = (await accountOf(db, broken))!;
    await db.update(billingAccounts).set({ customerId: `cus_gone_${randomUUID()}` }).where(eq(billingAccounts.workspaceId, broken));
    await expect(run()).rejects.toThrow('Failed to top up a workspace for 1 of 2');
    expect(await creditBalance(db, fine)).toBe(1_500);
    await db.update(billingAccounts).set({ customerId }).where(eq(billingAccounts.workspaceId, broken));
    await run();
    expect(await creditBalance(db, broken)).toBe(1_500);
  });

  it('say as an error that a person must refund one paid as its account was deleted', async () => {
    const id = await toppedUp();
    const deleting: AskStripe = async (logger, what, answer, call) => {
      const answered = await bench.ask(logger, what, answer, call);
      if (what === 'charge a top-up') await db.delete(workspaces).where(eq(workspaces.id, id));
      return answered;
    };
    const logs = captureLogs();
    await work('top-ups', {}, new Date(), logs, deleting);
    expect(errorsIn(logs)).toEqual([expect.objectContaining({ workspaceId: id, paymentId: expect.any(String), msg: 'A top-up was paid as its account was deleted: refund it in Stripe' })]);
  });

  it('have nothing to do on a self-hosted server', async () => {
    const logs = captureLogs();
    await work('top-ups', {}, new Date(), logs, null);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'No credits to top up: this server sells nothing' }));
  });

  it('never leave a workspace low below its most, nor buy past it, whatever it spends', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1_500 }), fc.integer({ min: 1, max: 3 }), fc.array(fc.integer({ min: 1, max: 1_600 }), { minLength: 1, maxLength: 5 }), async (below, most, spends) => {
        const id = await toppedUp({ below, most });
        let [left, buys] = [0, 0];
        for (const wanted of [0, ...spends]) {
          const spent = Math.min(wanted, left);
          if (spent > 0) await spend(id, spent);
          left -= spent;
          if (left < below && buys < most) [left, buys] = [left + 1_500, buys + 1];
          await run();
          expect(await creditBalance(db, id)).toBe(left);
          expect(await paymentsOf(id)).toHaveLength(buys);
        }
        await turnOff(id);
      }),
      { numRuns: 12 }
    );
  }, 30_000);
});

describe('a refund', () => {
  const refund = (id: string) => work(STRIPE_EVENT_JOB, { type: 'charge.refunded', id });

  it('of a top-up takes its credits back once and turns automatic top-up off', async () => {
    const id = await toppedUp();
    await run();
    await spend(id, 200);
    const [payment] = await paymentsOf(id);
    const charge = stripe.refund({ payment_intent: payment!.id });
    for (let time = 0; time < 2; time += 1) await refund(charge);
    expect(await creditBalance(db, id)).toBe(0);
    expect(await topUpsOf(id)).toMatchObject([{ outcome: 'refunded' }]);
    expect(await stateOf(id)).toMatchObject({ on: false, bought: 1, refusedAt: null });
    await run();
    expect(await paymentsOf(id)).toHaveLength(1);
  });

  it('of a top-up not settled yet leaves nothing of it', async () => {
    const id = await toppedUp();
    const unheard: AskStripe = async (logger, what, answer, call) => {
      const answered = await bench.ask(logger, what, answer, call);
      return what === 'charge a top-up' ? Object.assign(answered as object, { status: 'processing' }) as never : answered;
    };
    await work('top-ups', {}, new Date(), captureLogs(), unheard);
    const [payment] = await paymentsOf(id);
    await refund(stripe.refund({ payment_intent: payment!.id }));
    expect(await creditBalance(db, id)).toBe(0);
    expect(await topUpsOf(id)).toMatchObject([{ outcome: 'refunded' }]);
  });

  it('of a pack or a month turns it off too, so its credits are not bought again', async () => {
    const id = await toppedUp();
    const { paid } = await bought('credits_1500', id);
    await refund(stripe.refund(paid));
    expect(await stateOf(id)).toMatchObject({ on: false });
    const subscriber = await bench.subscriber();
    expect(await set(subscriber.workspaceId)).toBeInstanceOf(URL);
    const checkout = await openCard(subscriber.workspaceId);
    stripe.pay(checkout.sessionId!);
    await settle(checkout);
    await refund(stripe.refund(stripe.invoices.get(subscriber.invoiceId)!));
    expect(await stateOf(subscriber.workspaceId)).toMatchObject({ on: false });
    expect(await creditBalance(db, subscriber.workspaceId)).toBe(0);
  });

  it('of a top-up of a deleted workspace changes nothing', async () => {
    const payment = { id: 'pi_gone', customer: 'cus_gone', payment_method: 'pm_card_visa', amount: 999, status: 'succeeded', created: 1, receipt_email: null, metadata: { clientsearch_top_up: randomUUID() } };
    stripe.payments.set(payment.id, payment);
    const logs = captureLogs();
    await work(STRIPE_EVENT_JOB, { type: 'charge.refunded', id: stripe.refund({ payment_intent: payment.id }) }, new Date(), logs);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Refund changes nothing: its top-up is no workspace’s' }));
  });
});
