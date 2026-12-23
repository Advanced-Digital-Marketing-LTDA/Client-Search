import { randomUUID } from 'node:crypto';
import { and, asc, eq, like, sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { billingAccounts, creditEntries, jobs, topUps, workspaces } from '../db/schema.js';
import { ORIGIN } from '../testing/auth.js';
import { billingBench, errorsIn, quiet } from '../testing/billing.js';
import { appConnection } from '../testing/database.js';
import { newWorkspace } from '../testing/finds.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { captureLogs } from '../testing/log-capture.js';
import type { TestCard, TestStripe } from '../testing/stripe.js';
import { accountOf } from './accounts.js';
import { settleCheckout } from './checkouts.js';
import { creditBalance, lockCredits, RUN_HOLD } from './credits.js';
import { END_BILLING_JOB, queueEndOfBilling } from './end.js';
import { STRIPE_EVENT_JOB } from './events.js';
import { PACK_IDS, PRODUCTS } from './products.js';
import { StripeFailed, type AskStripe } from './stripe.js';
import { saveTopUp } from './top-up-settings.js';
import { settleTopUp, topUpCredits, topUpOf, type TopUpSettings } from './top-ups.js';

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
/** Stripe with something done around the requests named, such as failing in place of one or after it. */
const around =
  (steps: Record<string, (ask: () => Promise<unknown>) => Promise<unknown>>): AskStripe =>
  (logger, what, answer, call) => {
    const ask = () => bench.ask(logger, what, answer, call);
    return (what in steps ? steps[what]!(ask) : ask()) as never;
  };
const lost = () => Promise.reject(new StripeFailed('lost', undefined));
const CHARGE = 'charge a top-up';
/** Has the charges of a workspace's card take their time. */
async function takeTime(workspaceId: string) {
  const { customerId } = (await accountOf(db, workspaceId))!;
  stripe.takeTime(customerId);
  return customerId;
}
/** A charge of a customer's card as Stripe keeps it, made for nothing the app knows unless told otherwise. */
function chargeIn(customer: string, fields: Partial<TestStripe['payments'] extends Map<string, infer Payment> ? Payment : never> = {}) {
  const payment = { id: `pi_${randomUUID()}`, customer, payment_method: 'pm_card_visa', amount: 999, status: 'succeeded', created: Math.floor(Date.now() / 1000), receipt_email: null, metadata: {}, ...fields };
  stripe.payments.set(payment.id, payment);
  return payment;
}
const openTopUp = async (workspaceId: string, fields: Partial<typeof topUps.$inferInsert> = {}) => (await db.insert(topUps).values({ workspaceId, pack: 'credits_1500', startedAt: new Date(), ...fields }).returning())[0]!;
const grant = (workspaceId: string, amount: number) => db.insert(creditEntries).values({ workspaceId, amount, reason: 'test grant' });
const PAID_IN_VAIN = 'A top-up was paid but its credits could not be added: refund it in Stripe';
const turnOff = (workspaceId: string) => db.update(billingAccounts).set({ topUpSince: null }).where(eq(billingAccounts.workspaceId, workspaceId));

describe('turning automatic top-up on', () => {
  it('has the user save a card at Stripe first, and is on once that is done', async () => {
    const { id } = await newWorkspace(db);
    expect(await stateOf(id)).toBeNull();
    expect(await set(id, { below: 40 })).toBeInstanceOf(URL);
    expect(await stateOf(id)).toEqual({ on: false, pack: 'credits_1500', below: 40, most: 3, bought: 0, buying: false, refusedAt: null });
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
    const ends = await db.select({ payload: jobs.payload }).from(jobs).where(and(eq(jobs.kind, END_BILLING_JOB), sql`${jobs.payload}::text like ${`%${checkout.sessionId}%`}`));
    expect(ends).toHaveLength(1);
    await work(END_BILLING_JOB, ends[0]!.payload, new Date(), logs);
    expect((await accountOf(db, other))!.topUpSince).toBeNull();
    expect(errorsIn(logs)).toEqual([]);
  });
});

describe('turning it on as something else happens', () => {
  it('says so when the workspace bought the lifetime plan while its card was looked up', async () => {
    const id = await toppedUp();
    await turnOff(id);
    const buying = around({
      'read a customer': async ask => {
        await db.update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, id));
        return ask();
      }
    });
    expect(await saveTopUp(db, buying, quiet(), ORIGIN, { workspaceId: id, email: 'buyer@clientsearch.example' }, usual, new Date())).toBe('lifetime');
    expect((await accountOf(db, id))!.topUpSince).toBeNull();
  });

  it('leaves alone the card the user changed to while a slower settling of the checkout was under way', async () => {
    const { id } = await newWorkspace(db);
    await set(id);
    const checkout = await openCard(id);
    stripe.pay(checkout.sessionId!);
    const customer = stripe.customers.get((await accountOf(db, id))!.customerId)!;
    const slower = around({
      'read a saved card': async ask => {
        const card = await ask();
        await settle(checkout);
        customer.invoice_settings.default_payment_method = 'pm_card_mastercard';
        return card;
      }
    });
    expect(await settleCheckout(db, slower, quiet(), checkout, new Date())).toEqual({ open: false, outcome: 'paid' });
    expect(customer.invoice_settings.default_payment_method).toBe('pm_card_mastercard');
    expect(await stateOf(id)).toMatchObject({ on: true });
    await turnOff(id);
  });

  it('fails, and says why in the logs, when Stripe names no card it saved', async () => {
    const { id } = await newWorkspace(db);
    await set(id);
    const checkout = await openCard(id);
    stripe.pay(checkout.sessionId!).setup_intent = null;
    const logs = captureLogs();
    await expect(settle(checkout, new Date(), logs)).rejects.toThrow(StripeFailed);
    expect(errorsIn(logs)).toEqual([expect.objectContaining({ checkoutId: checkout.id, workspaceId: id })]);
    expect((await accountOf(db, id))!.topUpSince).toBeNull();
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

  it('buy the pack the user picked, at its price', async () => {
    for (const pack of PACK_IDS) {
      const id = await toppedUp({ pack });
      await run();
      expect((await paymentsOf(id)).map(({ amount }) => amount)).toEqual([PRODUCTS[pack].cents]);
      expect(await creditBalance(db, id)).toBe(PRODUCTS[pack].credits);
    }
  });

  it('say so when Stripe has no address to send the receipt to', async () => {
    const id = await toppedUp();
    const { customerId } = (await accountOf(db, id))!;
    stripe.customers.get(customerId)!.email = null;
    const logs = captureLogs();
    await run(new Date(), logs);
    expect(await paymentsOf(id)).toMatchObject([{ status: 'succeeded', receipt_email: null }]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, customerId, msg: 'Top-up charged without a receipt: Stripe has no email address of its customer' }));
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
    for (const card of ['pm_card_visa_chargeDeclined', 'pm_card_authenticationRequired', null, 'link_1'] as const) {
      const now = new Date();
      const id = await toppedUp({}, card === null || card === 'link_1' ? undefined : card, now);
      const customer = stripe.customers.get((await accountOf(db, id))!.customerId)!;
      const charged = card !== null && card !== 'link_1';
      if (!charged) customer.invoice_settings.default_payment_method = card;
      const logs = captureLogs();
      await run(now, logs);
      await run(now);
      expect((await paymentsOf(id)).map(({ status }) => status)).toEqual(charged ? ['canceled'] : []);
      expect(await creditBalance(db, id)).toBe(0);
      expect(await stateOf(id)).toMatchObject({ on: false, bought: 0, refusedAt: now });
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, workspaceId: id, msg: 'Top-up not paid: the card was refused or there is none' }));
      expect(await set(id)).toBeInstanceOf(URL);
      const checkout = await openCard(id);
      stripe.pay(checkout.sessionId!);
      await settle(checkout);
      // The card saved since is not asked for again, also before it was ever charged.
      await turnOff(id);
      expect(await stateOf(id)).toMatchObject({ refusedAt: null });
      expect(await set(id)).toBe('on');
      await run();
      expect(await creditBalance(db, id)).toBe(1_500);
    }
  });

  it('end a refused charge once, also when the worker stopped before it wrote that down', async () => {
    const id = await toppedUp({}, 'pm_card_visa_chargeDeclined');
    const stopping = around({ 'end the charge of a top-up': async ask => (await ask(), lost()) });
    await expect(work('top-ups', {}, new Date(), captureLogs(), stopping)).rejects.toThrow('Failed to top up');
    expect(await stateOf(id)).toMatchObject({ on: true, buying: true });
    await run();
    expect(await topUpsOf(id)).toMatchObject([{ outcome: 'failed' }]);
    expect(await stateOf(id)).toMatchObject({ on: false, buying: false, refusedAt: expect.any(Date) });
  });

  it('take no failure of Stripe’s for a refused card, and try again', async () => {
    const id = await toppedUp();
    await expect(work('top-ups', {}, new Date(), captureLogs(), around({ [CHARGE]: lost }))).rejects.toThrow('Failed to top up a workspace for 1 of 1');
    expect(await stateOf(id)).toMatchObject({ on: true, bought: 0, buying: true, refusedAt: null });
    await run();
    expect(await paymentsOf(id)).toHaveLength(1);
    expect(await stateOf(id)).toMatchObject({ on: true, bought: 1, buying: false });
  });

  it('add what was paid though Stripe’s answer was lost, even when it is not needed any more', async () => {
    for (const meanwhile of [async () => {}, turnOff, (id: string) => grant(id, 5_000)]) {
      const id = await toppedUp();
      const before = await creditBalance(db, id);
      const losing = around({
        [CHARGE]: async ask => (await ask(), lost()),
        'find the charge of a top-up': async ask => ((await paymentsOf(id)).length > 0 ? lost() : ask())
      });
      await expect(work('top-ups', {}, new Date(), captureLogs(), losing)).rejects.toThrow('Failed to top up a workspace for 1 of 1');
      expect(await topUpsOf(id)).toMatchObject([{ outcome: null }]);
      await meanwhile(id);
      const others = (await creditBalance(db, id)) - before;
      stripe.forget();
      await run();
      expect(await paymentsOf(id)).toHaveLength(1);
      expect(await creditBalance(db, id)).toBe(1_500 + others);
      expect(await topUpsOf(id)).toMatchObject([{ outcome: 'paid' }]);
      await turnOff(id);
    }
  });

  it('charge once when two workers find the workspace low at once', async () => {
    const id = await toppedUp();
    const racing = appConnection('clientsearch-top-up-race');
    let runs!: Promise<unknown>;
    await db.transaction(async tx => {
      await lockCredits(tx, id);
      runs = Promise.all([0, 1].map(() => topUpCredits(racing.db, bench.ask, quiet(), new Date(), new AbortController().signal)));
      await expect.poll(() => sessionsWaitingForLock(db, 'clientsearch-top-up-race', workspaces), { timeout: 4_000 }).toBe(2);
    });
    await runs;
    await racing.pool.end();
    expect(await topUpsOf(id)).toMatchObject([{ outcome: 'paid' }]);
    expect(await paymentsOf(id)).toHaveLength(1);
  });

  it('charge once when two workers settle a top-up at once', async () => {
    const id = await toppedUp();
    const topUp = await openTopUp(id);
    let arrived = 0;
    let go = () => {};
    const both = new Promise<void>(resolve => (go = resolve));
    const together = around({
      [CHARGE]: async ask => {
        if ((arrived += 1) === 2) go();
        await both;
        return ask();
      }
    });
    const now = Date.now();
    await Promise.all([0, 1_000].map(later => settleTopUp(db, together, quiet(), topUp, new Date(now + later))));
    expect(await paymentsOf(id)).toHaveLength(1);
    expect(await creditBalance(db, id)).toBe(1_500);
    await turnOff(id);
  });

  it('leave a top-up open while another worker may be charging its card', async () => {
    const changes = [(id: string) => turnOff(id), async (id: string) => void (stripe.customers.get((await accountOf(db, id))!.customerId)!.invoice_settings.default_payment_method = null)];
    for (const change of changes) {
      const id = await toppedUp();
      const crossing = around({
        [CHARGE]: async ask => {
          await change(id);
          const [topUp] = await topUpsOf(id);
          await settleTopUp(db, bench.ask, quiet(), topUp!, new Date());
          expect(await topUpsOf(id)).toMatchObject([{ outcome: null }]);
          return ask();
        }
      });
      await work('top-ups', {}, new Date(), captureLogs(), crossing);
      expect(await topUpsOf(id)).toMatchObject([{ outcome: 'paid' }]);
      expect(await creditBalance(db, id)).toBe(1_500);
      await turnOff(id);
    }
    // No charge can still be on its way a quarter of an hour later.
    const now = new Date('2094-05-05T12:00:00.000Z');
    for (const [minutes, outcome] of [[15, 'expired'], [14, null]] as const) {
      const id = await toppedUp();
      await turnOff(id);
      await openTopUp(id, { startedAt: new Date(now.getTime() - 20 * 60_000), chargingAt: new Date(now.getTime() - minutes * 60_000) });
      await run(now);
      expect(await topUpsOf(id)).toMatchObject([{ outcome }]);
      await db.delete(topUps).where(eq(topUps.workspaceId, id));
    }
  });

  it('charge nothing when the user turns it off right before', async () => {
    const id = await toppedUp();
    await work('top-ups', {}, new Date(), captureLogs(), around({ 'read a customer': async ask => (await turnOff(id), ask()) }));
    expect(await paymentsOf(id)).toEqual([]);
    expect(await topUpsOf(id)).toMatchObject([{ outcome: 'expired' }]);
  });

  it('keep to the most a month when it is lowered, or the month ends, before the card is charged', async () => {
    const now = new Date('2095-03-01T00:01:00.000Z');
    const lowered = await toppedUp({ most: 2 });
    await openTopUp(lowered, { startedAt: now, outcome: 'paid', closedAt: now });
    await openTopUp(lowered, { startedAt: now });
    await set(lowered, { most: 1 });
    await run(now);
    expect((await topUpsOf(lowered)).map(({ outcome }) => outcome).sort()).toEqual(['expired', 'paid']);
    expect(await paymentsOf(lowered)).toEqual([]);
    await turnOff(lowered);
    const late = await toppedUp({ most: 1 });
    await openTopUp(late, { startedAt: new Date('2095-02-28T23:59:00.000Z') });
    await run(now);
    expect(await topUpsOf(late)).toMatchObject([{ outcome: 'expired' }]);
    await run(now);
    expect(await stateOf(late, now)).toMatchObject({ bought: 1 });
  });

  it('find a charge Stripe’s slower clock dates before the top-up', async () => {
    const id = await toppedUp();
    const topUp = await openTopUp(id);
    const payment = chargeIn((await accountOf(db, id))!.customerId, { created: Math.floor(topUp.startedAt.getTime() / 1000) - 240, metadata: { clientsearch_top_up: topUp.id } });
    await run();
    expect(await paymentsOf(id)).toEqual([payment]);
    expect(await creditBalance(db, id)).toBe(1_500);
  });

  it('wait for a charge that is being paid, and drop one not made yet that is not needed any more', async () => {
    const id = await toppedUp();
    const customer = await takeTime(id);
    for (let time = 0; time < 2; time += 1) {
      await run();
      expect(await topUpsOf(id)).toMatchObject([{ outcome: null }]);
      expect(await creditBalance(db, id)).toBe(0);
    }
    stripe.finish(customer, 'succeeded');
    await run();
    expect(await paymentsOf(id)).toHaveLength(1);
    expect(await creditBalance(db, id)).toBe(1_500);
    for (const change of [{ topUpSince: null }, { topUpPack: 'credits_5000' as const }, {}]) {
      const other = await toppedUp();
      const topUp = await openTopUp(other);
      if (Object.keys(change).length > 0) await db.update(billingAccounts).set(change).where(eq(billingAccounts.workspaceId, other));
      else await grant(other, 100);
      await settleTopUp(db, bench.ask, quiet(), topUp, new Date());
      expect(await topUpsOf(other)).toMatchObject([{ outcome: 'expired' }]);
      expect(await paymentsOf(other)).toEqual([]);
      await turnOff(other);
    }
  });

  it('find their charge behind the many a customer made since', async () => {
    const id = await toppedUp();
    const topUp = await openTopUp(id);
    const { customerId } = (await accountOf(db, id))!;
    const created = Math.floor(topUp.startedAt.getTime() / 1000);
    chargeIn(customerId, { created, metadata: { clientsearch_top_up: topUp.id } });
    for (let each = 1; each <= 120; each += 1) chargeIn(customerId, { created: created + each });
    await run();
    expect(await paymentsOf(id)).toHaveLength(121);
    expect(await creditBalance(db, id)).toBe(1_500);
  });

  it('skip a charge of the customer that cannot be read, and never charge again while their own cannot', async () => {
    const id = await toppedUp();
    const { customerId } = (await accountOf(db, id))!;
    chargeIn(customerId, { status: 'odd' });
    const logs = captureLogs();
    await run(new Date(), logs);
    expect(await creditBalance(db, id)).toBe(1_500);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, customerId, skipped: 1, unread: ['status: invalid_value'] }));
    const other = await toppedUp();
    const topUp = await openTopUp(other);
    const own = chargeIn((await accountOf(db, other))!.customerId, { status: 'odd', metadata: { clientsearch_top_up: topUp.id } });
    await expect(run()).rejects.toThrow('Failed to top up a workspace for 1 of 1');
    expect(await paymentsOf(other)).toEqual([own]);
    expect(await stateOf(other)).toMatchObject({ on: true, buying: true });
    stripe.payments.get(own.id)!.status = 'succeeded';
    await run();
    expect(await creditBalance(db, other)).toBe(1_500);
  });

  it('say as an error when Stripe charged one twice, and add its credits once', async () => {
    const id = await toppedUp();
    const topUp = await openTopUp(id);
    const { customerId } = (await accountOf(db, id))!;
    const metadata = { clientsearch_top_up: topUp.id };
    const now = Math.floor(Date.now() / 1000);
    const paid = [chargeIn(customerId, { metadata, created: now }), chargeIn(customerId, { metadata, created: now + 1 })];
    // One that was refused is no money taken, and never hides the one that was paid.
    chargeIn(customerId, { metadata, created: now + 2, status: 'canceled' });
    const logs = captureLogs();
    await run(new Date(), logs);
    expect(await creditBalance(db, id)).toBe(1_500);
    expect(errorsIn(logs)).toEqual([expect.objectContaining({ topUpId: topUp.id, msg: 'A top-up was charged more than once: refund its extra payments in Stripe' })]);
    const { paymentId: credited, extra } = z.object({ paymentId: z.string(), extra: z.array(z.string()) }).parse(errorsIn(logs)[0]);
    expect([credited, ...extra].sort()).toEqual(paid.map(({ id }) => id).sort());
    const refund = (paymentId: string) => work(STRIPE_EVENT_JOB, { type: 'charge.refunded', id: stripe.refund({ payment_intent: paymentId }) });
    await refund(extra[0]!);
    expect(await creditBalance(db, id)).toBe(1_500);
    expect(await stateOf(id)).toMatchObject({ on: true });
    await refund(credited);
    expect(await creditBalance(db, id)).toBe(0);
    expect(await stateOf(id)).toMatchObject({ on: false });
  });

  it('charge nothing while Stripe asks another price for the pack than the page says', async () => {
    const id = await toppedUp();
    const price = stripe.prices.get(PRODUCTS.credits_1500.lookupKey)!;
    price.unit_amount = 1_099;
    const logs = captureLogs();
    try {
      await expect(run(new Date(), logs)).rejects.toThrow('Failed to top up a workspace for 1 of 1');
    } finally {
      price.unit_amount = PRODUCTS.credits_1500.cents;
    }
    expect(await paymentsOf(id)).toEqual([]);
    expect(errorsIn(logs)).toContainEqual(expect.objectContaining({ msg: 'Stripe’s price for a product is missing or is not what the app says it costs' }));
    await run();
    expect(await creditBalance(db, id)).toBe(1_500);
  });

  it('end a charge that is still being paid once the workspace has the lifetime plan', async () => {
    const id = await toppedUp();
    await takeTime(id);
    await run();
    await bought('lifetime', id);
    const logs = captureLogs();
    await run(new Date(), logs);
    expect(await paymentsOf(id)).toMatchObject([{ status: 'canceled' }]);
    expect(await topUpsOf(id)).toMatchObject([{ outcome: 'expired' }]);
    expect(await creditBalance(db, id)).toBe(0);
    expect(errorsIn(logs)).toEqual([]);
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

  it('say as an error that a person must refund one that was closed, or whose account was deleted, as it was paid', async () => {
    for (const meanwhile of [(id: string) => db.delete(workspaces).where(eq(workspaces.id, id)), (id: string) => db.update(topUps).set({ outcome: 'expired', closedAt: new Date() }).where(eq(topUps.workspaceId, id))]) {
      const id = await toppedUp();
      const logs = captureLogs();
      await work('top-ups', {}, new Date(), logs, around({ [CHARGE]: async ask => (await meanwhile(id), ask()) }));
      expect(errorsIn(logs)).toEqual([expect.objectContaining({ topUpId: expect.any(String), paymentId: expect.any(String), msg: PAID_IN_VAIN })]);
      await turnOff(id);
    }
  });

  it('end with their account: what was paid is for a person to refund, and what was not never will be', async () => {
    for (const status of ['succeeded', 'processing', 'canceled', null] as const) {
      const id = await toppedUp();
      const { customerId } = (await accountOf(db, id))!;
      const topUp = await openTopUp(id);
      if (status !== null) {
        stripe.takeTime(customerId);
        await run();
      }
      if (status === 'succeeded' || status === 'canceled') stripe.finish(customerId, status);
      const [payment] = await paymentsOf(id);
      await db.transaction(async tx => {
        await queueEndOfBilling(tx, quiet(), [id], new Date());
        await tx.delete(workspaces).where(eq(workspaces.id, id));
      });
      const [job] = await db.select({ payload: jobs.payload }).from(jobs).where(and(eq(jobs.kind, END_BILLING_JOB), sql`${jobs.payload}::text like ${`%${topUp.id}%`}`));
      const logs = captureLogs();
      await work(END_BILLING_JOB, job!.payload, new Date(), logs);
      expect(errorsIn(logs)).toEqual(status === 'succeeded' ? [expect.objectContaining({ topUpId: topUp.id, paymentId: payment!.id, msg: PAID_IN_VAIN })] : []);
      expect(payment?.status).toBe({ succeeded: 'succeeded', processing: 'canceled', canceled: 'canceled' }[status!]);
      expect(stripe.customers.get(customerId)).toMatchObject({ deleted: true });
    }
  });

  it('have nothing to do on a self-hosted server', async () => {
    const id = await toppedUp();
    const logs = captureLogs();
    await work('top-ups', {}, new Date(), logs, null);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'No credits to top up: this server sells nothing' }));
    expect(await topUpsOf(id)).toEqual([]);
    expect(await paymentsOf(id)).toEqual([]);
    expect(await stateOf(id)).toMatchObject({ on: true, buying: false });
    await turnOff(id);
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

  it('told of again leaves on what the user turned on since', async () => {
    const id = await toppedUp();
    await run();
    const [payment] = await paymentsOf(id);
    const topUpCharge = stripe.refund({ payment_intent: payment!.id });
    const packCharge = stripe.refund((await bought('credits_1500', id)).paid);
    for (const charge of [topUpCharge, packCharge]) await refund(charge);
    expect(await stateOf(id)).toMatchObject({ on: false });
    expect(await set(id)).toBe('on');
    for (const charge of [topUpCharge, packCharge]) await refund(charge);
    expect(await stateOf(id)).toMatchObject({ on: true });
    await turnOff(id);
  });

  it.each([
    ['that is not over', false],
    ['that ran out before', true]
  ])('of a month %s turns it off the first time only', async (_, over) => {
    const { workspaceId, invoiceId } = await bench.subscriber();
    const turnOn = () => db.update(billingAccounts).set({ topUpPack: 'credits_1500', topUpBelow: 1, topUpMost: 1, topUpSince: new Date() }).where(eq(billingAccounts.workspaceId, workspaceId));
    await turnOn();
    if (over) await db.update(creditEntries).set({ expiredAt: new Date() }).where(eq(creditEntries.source, `invoice:${invoiceId}`));
    const charge = stripe.refund(stripe.invoices.get(invoiceId)!);
    await refund(charge);
    expect(await stateOf(workspaceId)).toMatchObject({ on: false });
    await turnOn();
    await refund(charge);
    expect(await stateOf(workspaceId)).toMatchObject({ on: true });
    await turnOff(workspaceId);
  });

  it('of a top-up not settled yet leaves nothing of it', async () => {
    const id = await toppedUp();
    const customer = await takeTime(id);
    await run();
    stripe.finish(customer, 'succeeded');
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

  it('turns it off at once, though it waits to take back credits while some are held', async () => {
    const id = await toppedUp({ below: 1_500 });
    const { paid } = await bought('credits_1500', id);
    const [hold] = await db.insert(creditEntries).values({ workspaceId: id, amount: -5, reason: RUN_HOLD }).returning();
    const charge = stripe.refund(paid);
    await expect(refund(charge)).rejects.toThrow('are held');
    await run();
    expect(await paymentsOf(id)).toEqual([]);
    await db.delete(creditEntries).where(eq(creditEntries.id, hold!.id));
    await refund(charge);
    expect(await creditBalance(db, id)).toBe(0);
  });

  it('of a top-up of a deleted workspace changes nothing', async () => {
    const topUpId = randomUUID();
    const payment = chargeIn('cus_gone', { metadata: { clientsearch_top_up: topUpId } });
    const logs = captureLogs();
    await work(STRIPE_EVENT_JOB, { type: 'charge.refunded', id: stripe.refund({ payment_intent: payment.id }) }, new Date(), logs);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Refund changes nothing: its top-up is no workspace’s' }));
    expect(await db.$count(topUps, eq(topUps.id, topUpId))).toBe(0);
    expect(await db.$count(creditEntries, like(creditEntries.source, `%${payment.id}`))).toBe(0);
  });
});
