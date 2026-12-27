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
import { CHECK_HOLD, creditBalance, INSTAGRAM_HOLD, lockCredits, LOOK_HOLD, MAP_HOLD, OPENINGS_HOLD, REPLY_HOLD } from './credits.js';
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
type StripePayment = TestStripe['payments'] extends Map<string, infer Payment> ? Payment : never;
/** A charge of a customer's card as Stripe keeps it, made for nothing the app knows unless told otherwise. */
function chargeInStripe(fields: Partial<StripePayment> & { customer: string }) {
  const payment = { id: `pi_${randomUUID()}`, payment_method: 'pm_card_visa', amount: 999, status: 'succeeded', created: Math.floor(Date.now() / 1000), receipt_email: null, metadata: {}, ...fields };
  stripe.payments.set(payment.id, payment);
  return payment;
}
/** A workspace, with the steps a test takes on it. */
function buyerOf(id: string) {
  const own = eq(topUps.workspaceId, id);
  const account = async () => (await accountOf(db, id))!;
  const change = (fields: Partial<typeof billingAccounts.$inferInsert>) => db.update(billingAccounts).set(fields).where(eq(billingAccounts.workspaceId, id));
  const customer = async () => stripe.customers.get((await account()).customerId)!;
  return {
    id,
    account,
    change,
    /** Its customer in Stripe. */
    customer,
    turnOff: () => change({ topUpSince: null }),
    set: (settings: Partial<TopUpSettings> = {}, now = new Date(), ask = bench.ask) => saveTopUp({ db, ask, logger: quiet(), now }, { workspaceId: id, email: 'buyer@clientsearch.example', origin: ORIGIN }, { ...usual, ...settings }),
    state: async (now = new Date()) => topUpOf(db, await accountOf(db, id), now),
    balance: () => creditBalance(db, id),
    spend: (credits: number) => db.insert(creditEntries).values({ workspaceId: id, amount: -credits, reason: 'test run' }),
    grant: (amount: number) => db.insert(creditEntries).values({ workspaceId: id, amount, reason: 'test grant' }),
    openCard: async () => (await checkoutsOf(id)).find(({ product, closedAt }) => product === 'card' && closedAt === null)!,
    topUps: () => db.select().from(topUps).where(own).orderBy(asc(topUps.startedAt)),
    changeTopUps: (fields: Partial<typeof topUps.$inferInsert>) => db.update(topUps).set(fields).where(own),
    dropTopUps: () => db.delete(topUps).where(own),
    openTopUp: async (fields: Partial<typeof topUps.$inferInsert> = {}) => (await db.insert(topUps).values({ workspaceId: id, pack: 'credits_1500', startedAt: new Date(), ...fields }).returning())[0]!,
    payments: async () => {
      const { customerId } = await account();
      return [...stripe.payments.values()].filter(({ customer }) => customer === customerId);
    },
    /** Has the charges of its card take their time. */
    async takeTime() {
      const { customerId } = await account();
      stripe.takeTime(customerId);
      return customerId;
    },
    chargeInStripe: async (fields: Partial<StripePayment> = {}) => chargeInStripe({ customer: (await account()).customerId, ...fields })
  };
}
type Buyer = ReturnType<typeof buyerOf>;
const newBuyer = async () => buyerOf((await newWorkspace(db)).id);
/** Runs the worker's job, which reaches every workspace that is low, so a test ends with none of its own low. */
const run = (now = new Date(), logs = captureLogs(), ask: AskStripe | null = bench.ask) => work('top-ups', {}, now, logs, ask);
/** Settles a top-up as a worker does. */
const settleNow = (topUp: typeof topUps.$inferSelect, ask = bench.ask, now = new Date()) => settleTopUp({ db, ask, logger: quiet(), now }, topUp);
/** A workspace with automatic top-up on and the given card saved. */
async function toppedUp(settings: Partial<TopUpSettings> = {}, card?: TestCard, now = new Date()) {
  const buyer = await newBuyer();
  expect(await buyer.set(settings, now)).toBeInstanceOf(URL);
  const checkout = await buyer.openCard();
  stripe.pay(checkout.sessionId!, card);
  await settle(checkout, now);
  return buyer;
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
const PAID_IN_VAIN = 'A top-up was paid but its credits could not be added: refund it in Stripe';

describe('turning automatic top-up on', () => {
  it('has the user save a card at Stripe first, and is on once that is done', async () => {
    const buyer = await newBuyer();
    expect(await buyer.state()).toBeNull();
    expect(await buyer.set({ below: 40 })).toBeInstanceOf(URL);
    expect(await buyer.state()).toEqual({ on: false, pack: 'credits_1500', below: 40, most: 3, bought: 0, buying: false, refusedAt: null });
    const checkout = await buyer.openCard();
    const { fields } = stripe.asked('POST', 'checkout/sessions').at(-1)!;
    expect(fields.get('mode')).toBe('setup');
    expect(fields.has('line_items[0][price]')).toBe(false);
    expect(await settle(checkout)).toMatchObject({ open: true });
    stripe.pay(checkout.sessionId!);
    expect(await settle(checkout)).toEqual({ open: false, outcome: 'paid' });
    expect(await buyer.state()).toMatchObject({ on: true });
    expect((await buyer.customer()).invoice_settings.default_payment_method).toBe('pm_card_visa');
    expect(await buyer.balance()).toBe(0);
    await buyer.turnOff();
  });

  it('needs no card a second time, and changes how it is set while it is on', async () => {
    const buyer = await toppedUp();
    expect(await buyer.set({ pack: 'credits_5000', below: 7, most: 1 })).toBe('on');
    expect(await buyer.state()).toMatchObject({ on: true, pack: 'credits_5000', below: 7, most: 1 });
    await buyer.turnOff();
    expect(await buyer.set()).toBe('on');
    expect(await buyer.state()).toMatchObject({ on: true, pack: 'credits_1500' });
    expect((await checkoutsOf(buyer.id)).filter(({ product }) => product === 'card')).toHaveLength(1);
    await buyer.turnOff();
  });

  it('is not for a workspace on the lifetime plan, and goes off when it buys that', async () => {
    const buyer = await toppedUp();
    await bought('lifetime', buyer.id);
    expect((await buyer.account()).topUpSince).toBeNull();
    expect(await buyer.set()).toBe('lifetime');
    // One that was saving a card as it bought the plan stays off too, and has nothing refunded.
    const other = await newBuyer();
    await other.set();
    const checkout = await other.openCard();
    await bought('lifetime', other.id);
    stripe.pay(checkout.sessionId!);
    const logs = captureLogs();
    await settle(checkout, new Date(), logs);
    const ends = await db.select({ payload: jobs.payload }).from(jobs).where(and(eq(jobs.kind, END_BILLING_JOB), sql`${jobs.payload}::text like ${`%${checkout.sessionId}%`}`));
    expect(ends).toHaveLength(1);
    await work(END_BILLING_JOB, ends[0]!.payload, new Date(), logs);
    expect((await other.account()).topUpSince).toBeNull();
    expect(errorsIn(logs)).toEqual([]);
  });
});

describe('turning it on as something else happens', () => {
  it('says so when the workspace bought the lifetime plan while its card was looked up', async () => {
    const buyer = await toppedUp();
    await buyer.turnOff();
    const buying = around({
      'read a customer': async ask => {
        await db.update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, buyer.id));
        return ask();
      }
    });
    expect(await buyer.set({}, new Date(), buying)).toBe('lifetime');
    expect((await buyer.account()).topUpSince).toBeNull();
  });

  it('leaves alone the card the user changed to while a slower settling of the checkout was under way', async () => {
    const buyer = await newBuyer();
    await buyer.set();
    const checkout = await buyer.openCard();
    stripe.pay(checkout.sessionId!);
    const customer = (await buyer.customer());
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
    expect(await buyer.state()).toMatchObject({ on: true });
    await buyer.turnOff();
  });

  it('fails, and says why in the logs, when Stripe names no card it saved', async () => {
    const buyer = await newBuyer();
    await buyer.set();
    const checkout = await buyer.openCard();
    stripe.pay(checkout.sessionId!).setup_intent = null;
    const logs = captureLogs();
    await expect(settle(checkout, new Date(), logs)).rejects.toThrow(StripeFailed);
    expect(errorsIn(logs)).toEqual([expect.objectContaining({ checkoutId: checkout.id, workspaceId: buyer.id })]);
    expect((await buyer.account()).topUpSince).toBeNull();
  });
});

describe('the worker’s top-ups', () => {
  it('buy the pack once the credits left are fewer than the user set, on the saved card, with a receipt', async () => {
    const buyer = await toppedUp({ below: 100 });
    await run();
    expect(await buyer.balance()).toBe(1_500);
    const [payment, ...more] = await buyer.payments();
    expect(more).toEqual([]);
    expect(payment).toMatchObject({ amount: 999, payment_method: 'pm_card_visa', status: 'succeeded', receipt_email: 'buyer@clientsearch.example' });
    const { fields } = stripe.asked('POST', 'payment_intents').findLast(({ fields }) => fields.get('customer') === payment!.customer)!;
    expect(Object.fromEntries(fields)).toMatchObject({ currency: 'usd', off_session: 'true', confirm: 'true', 'allowed_payment_method_types[0]': 'card' });
    expect(await buyer.topUps()).toMatchObject([{ pack: 'credits_1500', outcome: 'paid' }]);
    await buyer.spend(1_400);
    await run();
    expect(await buyer.payments()).toHaveLength(1);
    await buyer.spend(1);
    await run();
    expect(await buyer.balance()).toBe(1_599);
  });

  it.each([MAP_HOLD, INSTAGRAM_HOLD, OPENINGS_HOLD, CHECK_HOLD, LOOK_HOLD])('buy none while credits are only held (%s), and one once they are taken', async reason => {
    const buyer = await toppedUp({ below: 100 });
    await buyer.grant(1_000);
    const [hold] = await db.insert(creditEntries).values({ workspaceId: buyer.id, amount: -950, reason }).returning();
    await run();
    expect(await buyer.topUps()).toEqual([]);
    await db.delete(creditEntries).where(eq(creditEntries.id, hold!.id));
    await buyer.spend(901);
    await run();
    expect(await buyer.payments()).toHaveLength(1);
  });

  it('buy the pack the user picked, at its price', async () => {
    for (const pack of PACK_IDS) {
      const buyer = await toppedUp({ pack });
      await run();
      expect((await buyer.payments()).map(({ amount }) => amount)).toEqual([PRODUCTS[pack].cents]);
      expect(await buyer.balance()).toBe(PRODUCTS[pack].credits);
    }
  });

  it('say so when Stripe has no address to send the receipt to', async () => {
    const buyer = await toppedUp();
    const { customerId } = await buyer.account();
    stripe.customers.get(customerId)!.email = null;
    const logs = captureLogs();
    await run(new Date(), logs);
    expect(await buyer.payments()).toMatchObject([{ status: 'succeeded', receipt_email: null }]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, customerId, msg: 'Top-up charged without a receipt: Stripe has no email address of its customer' }));
  });

  it('buy no more a calendar month than the user set, and go on in the next', async () => {
    const buyer = await toppedUp({ below: 10, most: 2 });
    const [late, next] = [new Date('2093-01-31T23:59:59.000Z'), new Date('2093-02-01T00:00:00.000Z')];
    for (let time = 0; time < 3; time += 1) {
      await run(late);
      await buyer.spend(1_500);
    }
    // The third run bought nothing, so nothing was there to spend.
    await db.insert(creditEntries).values({ workspaceId: buyer.id, amount: 1_500, reason: 'test grant' });
    expect(await buyer.payments()).toHaveLength(2);
    expect(await buyer.state(late)).toMatchObject({ on: true, bought: 2 });
    expect(await buyer.state(next)).toMatchObject({ bought: 0 });
    await run(next);
    expect(await buyer.payments()).toHaveLength(3);
    expect(await buyer.balance()).toBe(1_500);
  });

  it('stop when the card is refused or gone, end the charge, and ask for another card', async () => {
    for (const card of ['pm_card_visa_chargeDeclined', 'pm_card_authenticationRequired', null, 'link_1'] as const) {
      const now = new Date();
      const buyer = await toppedUp({}, card === null || card === 'link_1' ? undefined : card, now);
      const customer = (await buyer.customer());
      const charged = card !== null && card !== 'link_1';
      if (!charged) customer.invoice_settings.default_payment_method = card;
      const logs = captureLogs();
      await run(now, logs);
      await run(now);
      expect((await buyer.payments()).map(({ status }) => status)).toEqual(charged ? ['canceled'] : []);
      expect(await buyer.balance()).toBe(0);
      expect(await buyer.state()).toMatchObject({ on: false, bought: 0, refusedAt: now });
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, workspaceId: buyer.id, msg: 'Top-up not paid: the card was refused or there is none' }));
      expect(await buyer.set()).toBeInstanceOf(URL);
      const checkout = await buyer.openCard();
      stripe.pay(checkout.sessionId!);
      await settle(checkout);
      // The card saved since is not asked for again, also before it was ever charged.
      await buyer.turnOff();
      expect(await buyer.state()).toMatchObject({ refusedAt: null });
      expect(await buyer.set()).toBe('on');
      await run();
      expect(await buyer.balance()).toBe(1_500);
    }
  });

  it('end a refused charge once, also when the worker stopped before it wrote that down', async () => {
    const buyer = await toppedUp({}, 'pm_card_visa_chargeDeclined');
    const stopping = around({ 'end the charge of a top-up': async ask => (await ask(), lost()) });
    await expect(run(new Date(), captureLogs(), stopping)).rejects.toThrow('Failed to top up');
    expect(await buyer.state()).toMatchObject({ on: true, buying: true });
    await run();
    expect(await buyer.topUps()).toMatchObject([{ outcome: 'failed' }]);
    expect(await buyer.state()).toMatchObject({ on: false, buying: false, refusedAt: expect.any(Date) });
  });

  it('take no failure of Stripe’s for a refused card, and try again', async () => {
    const buyer = await toppedUp();
    await expect(run(new Date(), captureLogs(), around({ [CHARGE]: lost }))).rejects.toThrow('Failed to top up a workspace for 1 of 1');
    expect(await buyer.state()).toMatchObject({ on: true, bought: 0, buying: true, refusedAt: null });
    await run();
    expect(await buyer.payments()).toHaveLength(1);
    expect(await buyer.state()).toMatchObject({ on: true, bought: 1, buying: false });
  });

  it('add what was paid though Stripe’s answer was lost, even when it is not needed any more', async () => {
    for (const meanwhile of [async () => {}, (buyer: Buyer) => buyer.turnOff(), (buyer: Buyer) => buyer.grant(5_000)]) {
      const buyer = await toppedUp();
      const before = await buyer.balance();
      const losing = around({
        [CHARGE]: async ask => (await ask(), lost()),
        'find the charge of a top-up': async ask => ((await buyer.payments()).length > 0 ? lost() : ask())
      });
      await expect(run(new Date(), captureLogs(), losing)).rejects.toThrow('Failed to top up a workspace for 1 of 1');
      expect(await buyer.topUps()).toMatchObject([{ outcome: null }]);
      await meanwhile(buyer);
      const others = (await buyer.balance()) - before;
      stripe.forget();
      await run();
      expect(await buyer.payments()).toHaveLength(1);
      expect(await buyer.balance()).toBe(1_500 + others);
      expect(await buyer.topUps()).toMatchObject([{ outcome: 'paid' }]);
      await buyer.turnOff();
    }
  });

  it('charge once when two workers find the workspace low at once', async () => {
    const buyer = await toppedUp();
    const racing = appConnection('clientsearch-top-up-race');
    let runs!: Promise<unknown>;
    await db.transaction(async tx => {
      await lockCredits(tx, buyer.id);
      runs = Promise.all([0, 1].map(() => topUpCredits({ db: racing.db, ask: bench.ask, logger: quiet(), now: new Date() }, new AbortController().signal)));
      await expect.poll(() => sessionsWaitingForLock(db, 'clientsearch-top-up-race', workspaces), { timeout: 4_000 }).toBe(2);
    });
    await runs;
    await racing.pool.end();
    expect(await buyer.topUps()).toMatchObject([{ outcome: 'paid' }]);
    expect(await buyer.payments()).toHaveLength(1);
  });

  it('charge once when two workers settle a top-up at once', async () => {
    const buyer = await toppedUp();
    const topUp = await buyer.openTopUp();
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
    await Promise.all([0, 1_000].map(later => settleNow(topUp, together, new Date(now + later))));
    expect(await buyer.payments()).toHaveLength(1);
    expect(await buyer.balance()).toBe(1_500);
    await buyer.turnOff();
  });

  it('leave a top-up open while another worker may be charging its card', async () => {
    const changes = [(buyer: Buyer) => buyer.turnOff(), async (buyer: Buyer) => void ((await buyer.customer()).invoice_settings.default_payment_method = null)];
    for (const change of changes) {
      const buyer = await toppedUp();
      const crossing = around({
        [CHARGE]: async ask => {
          await change(buyer);
          const [topUp] = await buyer.topUps();
          await settleNow(topUp!);
          expect(await buyer.topUps()).toMatchObject([{ outcome: null }]);
          return ask();
        }
      });
      await run(new Date(), captureLogs(), crossing);
      expect(await buyer.topUps()).toMatchObject([{ outcome: 'paid' }]);
      expect(await buyer.balance()).toBe(1_500);
      await buyer.turnOff();
    }
    // No charge can still be on its way a quarter of an hour later.
    const now = new Date('2094-05-05T12:00:00.000Z');
    for (const [minutes, outcome] of [[15, 'expired'], [14, null]] as const) {
      const buyer = await toppedUp();
      await buyer.turnOff();
      await buyer.openTopUp({ startedAt: new Date(now.getTime() - 20 * 60_000), chargingAt: new Date(now.getTime() - minutes * 60_000) });
      await run(now);
      expect(await buyer.topUps()).toMatchObject([{ outcome }]);
      await buyer.dropTopUps();
    }
  });

  it('charge nothing when the user turns it off right before', async () => {
    const buyer = await toppedUp();
    await run(new Date(), captureLogs(), around({ 'read a customer': async ask => (await buyer.turnOff(), ask()) }));
    expect(await buyer.payments()).toEqual([]);
    expect(await buyer.topUps()).toMatchObject([{ outcome: 'expired' }]);
  });

  it('keep to the most a month when it is lowered, or the month ends, before the card is charged', async () => {
    const now = new Date('2095-03-01T00:01:00.000Z');
    const lowered = await toppedUp({ most: 2 });
    await lowered.openTopUp({ startedAt: now, outcome: 'paid', closedAt: now });
    await lowered.openTopUp({ startedAt: now });
    await lowered.set({ most: 1 });
    await run(now);
    expect((await lowered.topUps()).map(({ outcome }) => outcome).sort()).toEqual(['expired', 'paid']);
    expect(await lowered.payments()).toEqual([]);
    await lowered.turnOff();
    const late = await toppedUp({ most: 1 });
    await late.openTopUp({ startedAt: new Date('2095-02-28T23:59:00.000Z') });
    await run(now);
    expect(await late.topUps()).toMatchObject([{ outcome: 'expired' }]);
    await run(now);
    expect(await late.state(now)).toMatchObject({ bought: 1 });
  });

  it('find a charge Stripe’s slower clock dates before the top-up', async () => {
    const buyer = await toppedUp();
    const topUp = await buyer.openTopUp();
    const payment = await buyer.chargeInStripe({ created: Math.floor(topUp.startedAt.getTime() / 1000) - 240, metadata: { clientsearch_top_up: topUp.id } });
    await run();
    expect(await buyer.payments()).toEqual([payment]);
    expect(await buyer.balance()).toBe(1_500);
  });

  it('wait for a charge that is being paid, and drop one not made yet that is not needed any more', async () => {
    const buyer = await toppedUp();
    const customer = await buyer.takeTime();
    for (let time = 0; time < 2; time += 1) {
      await run();
      expect(await buyer.topUps()).toMatchObject([{ outcome: null }]);
      expect(await buyer.balance()).toBe(0);
    }
    stripe.finish(customer, 'succeeded');
    await run();
    expect(await buyer.payments()).toHaveLength(1);
    expect(await buyer.balance()).toBe(1_500);
    for (const change of [{ topUpSince: null }, { topUpPack: 'credits_5000' as const }, {}]) {
      const other = await toppedUp();
      const topUp = await other.openTopUp();
      if (Object.keys(change).length > 0) await other.change(change);
      else await other.grant(100);
      await settleNow(topUp);
      expect(await other.topUps()).toMatchObject([{ outcome: 'expired' }]);
      expect(await other.payments()).toEqual([]);
      await other.turnOff();
    }
  });

  it('find their charge behind the many a customer made since', async () => {
    const buyer = await toppedUp();
    const topUp = await buyer.openTopUp();
    const created = Math.floor(topUp.startedAt.getTime() / 1000);
    await buyer.chargeInStripe({ created, metadata: { clientsearch_top_up: topUp.id } });
    for (let each = 1; each <= 120; each += 1) await buyer.chargeInStripe({ created: created + each });
    await run();
    expect(await buyer.payments()).toHaveLength(121);
    expect(await buyer.balance()).toBe(1_500);
  });

  it('skip a charge of the customer that cannot be read, and never charge again while their own cannot', async () => {
    const buyer = await toppedUp();
    const { customerId } = await buyer.account();
    await buyer.chargeInStripe({ status: 'odd' });
    const logs = captureLogs();
    await run(new Date(), logs);
    expect(await buyer.balance()).toBe(1_500);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, customerId, skipped: 1, unread: ['status: invalid_value'] }));
    const other = await toppedUp();
    const topUp = await other.openTopUp();
    const own = await other.chargeInStripe({ status: 'odd', metadata: { clientsearch_top_up: topUp.id } });
    await expect(run()).rejects.toThrow('Failed to top up a workspace for 1 of 1');
    expect(await other.payments()).toEqual([own]);
    expect(await other.state()).toMatchObject({ on: true, buying: true });
    stripe.payments.get(own.id)!.status = 'succeeded';
    await run();
    expect(await other.balance()).toBe(1_500);
  });

  it('say as an error when Stripe charged one twice, and add its credits once', async () => {
    const buyer = await toppedUp();
    const topUp = await buyer.openTopUp();
    const metadata = { clientsearch_top_up: topUp.id };
    const now = Math.floor(Date.now() / 1000);
    const paid = [await buyer.chargeInStripe({ metadata, created: now }), await buyer.chargeInStripe({ metadata, created: now + 1 })];
    // One that was refused is no money taken, and never hides the one that was paid.
    await buyer.chargeInStripe({ metadata, created: now + 2, status: 'canceled' });
    const logs = captureLogs();
    await run(new Date(), logs);
    expect(await buyer.balance()).toBe(1_500);
    expect(errorsIn(logs)).toEqual([expect.objectContaining({ topUpId: topUp.id, msg: 'A top-up was charged more than once: refund its extra payments in Stripe' })]);
    const { paymentId: credited, extra } = z.object({ paymentId: z.string(), extra: z.array(z.string()) }).parse(errorsIn(logs)[0]);
    expect([credited, ...extra].sort()).toEqual(paid.map(({ id }) => id).sort());
    const refund = (paymentId: string) => work(STRIPE_EVENT_JOB, { type: 'charge.refunded', id: stripe.refund({ payment_intent: paymentId }) });
    await refund(extra[0]!);
    expect(await buyer.balance()).toBe(1_500);
    expect(await buyer.state()).toMatchObject({ on: true });
    await refund(credited);
    expect(await buyer.balance()).toBe(0);
    expect(await buyer.state()).toMatchObject({ on: false });
  });

  it('charge nothing while Stripe asks another price for the pack than the page says', async () => {
    const buyer = await toppedUp();
    const price = stripe.prices.get(PRODUCTS.credits_1500.lookupKey)!;
    price.unit_amount = 1_099;
    const logs = captureLogs();
    try {
      await expect(run(new Date(), logs)).rejects.toThrow('Failed to top up a workspace for 1 of 1');
    } finally {
      price.unit_amount = PRODUCTS.credits_1500.cents;
    }
    expect(await buyer.payments()).toEqual([]);
    expect(errorsIn(logs)).toContainEqual(expect.objectContaining({ msg: 'Stripe’s price for a product is missing or is not what the app says it costs' }));
    await run();
    expect(await buyer.balance()).toBe(1_500);
  });

  it('end a charge that is still being paid once the workspace has the lifetime plan', async () => {
    const buyer = await toppedUp();
    await buyer.takeTime();
    await run();
    await bought('lifetime', buyer.id);
    const logs = captureLogs();
    await run(new Date(), logs);
    expect(await buyer.payments()).toMatchObject([{ status: 'canceled' }]);
    expect(await buyer.topUps()).toMatchObject([{ outcome: 'expired' }]);
    expect(await buyer.balance()).toBe(0);
    expect(errorsIn(logs)).toEqual([]);
  });

  it('go on with the other workspaces when one fails', async () => {
    const [broken, fine] = [await toppedUp(), await toppedUp()];
    const { customerId } = await broken.account();
    await broken.change({ customerId: `cus_gone_${randomUUID()}` });
    await expect(run()).rejects.toThrow('Failed to top up a workspace for 1 of 2');
    expect(await fine.balance()).toBe(1_500);
    await broken.change({ customerId });
    await run();
    expect(await broken.balance()).toBe(1_500);
  });

  it('say as an error that a person must refund one that was closed, or whose account was deleted, as it was paid', async () => {
    for (const meanwhile of [({ id }: Buyer) => db.delete(workspaces).where(eq(workspaces.id, id)), (buyer: Buyer) => buyer.changeTopUps({ outcome: 'expired', closedAt: new Date() })]) {
      const buyer = await toppedUp();
      const logs = captureLogs();
      await run(new Date(), logs, around({ [CHARGE]: async ask => (await meanwhile(buyer), ask()) }));
      expect(errorsIn(logs)).toEqual([expect.objectContaining({ topUpId: expect.any(String), paymentId: expect.any(String), msg: PAID_IN_VAIN })]);
      await buyer.turnOff();
    }
  });

  it('end with their account: what was paid is for a person to refund, and what was not never will be', async () => {
    for (const status of ['succeeded', 'processing', 'canceled', null] as const) {
      const buyer = await toppedUp();
      const { customerId } = await buyer.account();
      const topUp = await buyer.openTopUp();
      if (status !== null) {
        stripe.takeTime(customerId);
        await run();
      }
      if (status === 'succeeded' || status === 'canceled') stripe.finish(customerId, status);
      const [payment] = await buyer.payments();
      await db.transaction(async tx => {
        await queueEndOfBilling(tx, quiet(), [buyer.id], new Date());
        await tx.delete(workspaces).where(eq(workspaces.id, buyer.id));
      });
      const [job] = await db.select({ payload: jobs.payload }).from(jobs).where(and(eq(jobs.kind, END_BILLING_JOB), sql`${jobs.payload}::text like ${`%${topUp.id}%`}`));
      const logs = captureLogs();
      await work(END_BILLING_JOB, job!.payload, new Date(), logs);
      expect(errorsIn(logs)).toEqual(status === 'succeeded' ? [expect.objectContaining({ topUpId: topUp.id, paymentId: payment!.id, msg: PAID_IN_VAIN })] : []);
      expect(payment?.status).toBe({ succeeded: 'succeeded', processing: 'canceled', canceled: 'canceled' }[status!]);
      expect(stripe.customers.get(customerId)).toMatchObject({ deleted: true });
    }
  });

  it('charge no one while the worker has no working Stripe key', async () => {
    const buyer = await toppedUp();
    const logs = captureLogs();
    await run(new Date(), logs, null);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Billing waits: this worker has no working STRIPE_SECRET_KEY' }));
    expect(await buyer.topUps()).toEqual([]);
    expect(await buyer.payments()).toEqual([]);
    expect(await buyer.state()).toMatchObject({ on: true, buying: false });
    await buyer.turnOff();
  });

  it('never leave a workspace low below its most, nor buy past it, whatever it spends', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1_500 }), fc.integer({ min: 1, max: 3 }), fc.array(fc.integer({ min: 1, max: 1_600 }), { minLength: 1, maxLength: 5 }), async (below, most, spends) => {
        const buyer = await toppedUp({ below, most });
        let [left, buys] = [0, 0];
        for (const wanted of [0, ...spends]) {
          const spent = Math.min(wanted, left);
          if (spent > 0) await buyer.spend(spent);
          left -= spent;
          if (left < below && buys < most) [left, buys] = [left + 1_500, buys + 1];
          await run();
          expect(await buyer.balance()).toBe(left);
          expect(await buyer.payments()).toHaveLength(buys);
        }
        await buyer.turnOff();
      }),
      { numRuns: 12 }
    );
  }, 30_000);
});

describe('a refund', () => {
  const refund = (id: string) => work(STRIPE_EVENT_JOB, { type: 'charge.refunded', id });

  it('of a top-up takes its credits back once and turns automatic top-up off', async () => {
    const buyer = await toppedUp();
    await run();
    await buyer.spend(200);
    const [payment] = await buyer.payments();
    const charge = stripe.refund({ payment_intent: payment!.id });
    for (let time = 0; time < 2; time += 1) await refund(charge);
    expect(await buyer.balance()).toBe(0);
    expect(await buyer.topUps()).toMatchObject([{ outcome: 'refunded' }]);
    expect(await buyer.state()).toMatchObject({ on: false, bought: 1, refusedAt: null });
    await run();
    expect(await buyer.payments()).toHaveLength(1);
  });

  it('told of again leaves on what the user turned on since', async () => {
    const buyer = await toppedUp();
    await run();
    const [payment] = await buyer.payments();
    const topUpCharge = stripe.refund({ payment_intent: payment!.id });
    const packCharge = stripe.refund((await bought('credits_1500', buyer.id)).paid);
    for (const charge of [topUpCharge, packCharge]) await refund(charge);
    expect(await buyer.state()).toMatchObject({ on: false });
    expect(await buyer.set()).toBe('on');
    for (const charge of [topUpCharge, packCharge]) await refund(charge);
    expect(await buyer.state()).toMatchObject({ on: true });
    await buyer.turnOff();
  });

  it.each([
    ['that is not over', false],
    ['that ran out before', true]
  ])('of a month %s turns it off the first time only', async (_, over) => {
    const { workspaceId, invoiceId } = await bench.subscriber();
    const buyer = buyerOf(workspaceId);
    const turnOn = () => buyer.change({ topUpPack: 'credits_1500', topUpBelow: 1, topUpMost: 1, topUpSince: new Date() });
    await turnOn();
    if (over) await db.update(creditEntries).set({ expiredAt: new Date() }).where(eq(creditEntries.source, `invoice:${invoiceId}`));
    const charge = stripe.refund(stripe.invoices.get(invoiceId)!);
    await refund(charge);
    expect(await buyer.state()).toMatchObject({ on: false });
    await turnOn();
    await refund(charge);
    expect(await buyer.state()).toMatchObject({ on: true });
    await buyer.turnOff();
  });

  it('of a top-up not settled yet leaves nothing of it', async () => {
    const buyer = await toppedUp();
    const customer = await buyer.takeTime();
    await run();
    stripe.finish(customer, 'succeeded');
    const [payment] = await buyer.payments();
    await refund(stripe.refund({ payment_intent: payment!.id }));
    expect(await buyer.balance()).toBe(0);
    expect(await buyer.topUps()).toMatchObject([{ outcome: 'refunded' }]);
  });

  it('of a pack or a month turns it off too, so its credits are not bought again', async () => {
    const buyer = await toppedUp();
    const { paid } = await bought('credits_1500', buyer.id);
    await refund(stripe.refund(paid));
    expect(await buyer.state()).toMatchObject({ on: false });
    const { workspaceId, invoiceId } = await bench.subscriber();
    const subscriber = buyerOf(workspaceId);
    expect(await subscriber.set()).toBeInstanceOf(URL);
    const checkout = await subscriber.openCard();
    stripe.pay(checkout.sessionId!);
    await settle(checkout);
    await refund(stripe.refund(stripe.invoices.get(invoiceId)!));
    expect(await subscriber.state()).toMatchObject({ on: false });
    expect(await subscriber.balance()).toBe(0);
  });

  it('turns it off at once, though it waits to take back credits while some are held', async () => {
    const buyer = await toppedUp({ below: 1_500 });
    const { paid } = await bought('credits_1500', buyer.id);
    // Never old enough for the sweep of lost reply ideas, which another test may run meanwhile.
    const [hold] = await db.insert(creditEntries).values({ workspaceId: buyer.id, amount: -5, reason: REPLY_HOLD, createdAt: new Date('2460-01-01T00:00:00.000Z') }).returning();
    const charge = stripe.refund(paid);
    await expect(refund(charge)).rejects.toThrow('are held');
    await run();
    expect(await buyer.payments()).toEqual([]);
    await db.delete(creditEntries).where(eq(creditEntries.id, hold!.id));
    await refund(charge);
    expect(await buyer.balance()).toBe(0);
  });

  it('of a top-up of a deleted workspace changes nothing', async () => {
    const topUpId = randomUUID();
    const payment = chargeInStripe({ customer: 'cus_gone', metadata: { clientsearch_top_up: topUpId } });
    const logs = captureLogs();
    await work(STRIPE_EVENT_JOB, { type: 'charge.refunded', id: stripe.refund({ payment_intent: payment.id }) }, new Date(), logs);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Refund changes nothing: its top-up is no workspace’s' }));
    expect(await db.$count(topUps, eq(topUps.id, topUpId))).toBe(0);
    expect(await db.$count(creditEntries, like(creditEntries.source, `%${payment.id}`))).toBe(0);
  });
});
