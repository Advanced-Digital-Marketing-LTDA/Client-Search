import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { LIFETIME_PLACES } from '../../pricing.js';
import type { Database, Queryable } from '../db/client.js';
import { billingAccounts, checkouts, creditEntries, jobs, lifetimePlaces, queries, searches, searchQueries, workspaces } from '../db/schema.js';
import { saveSearch } from '../runner/searches.js';
import { billingBench, errorsIn, quiet } from '../testing/billing.js';
import { ORIGIN } from '../testing/auth.js';
import { newWorkspace, randomWord } from '../testing/finds.js';
import { unseen } from '../testing/jobs.js';
import { appConnection } from '../testing/database.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { captureLogs } from '../testing/log-capture.js';
import type { ProductId } from './products.js';
import type { TestStripe } from '../testing/stripe.js';
import { syncSubscription } from './accounts.js';
import { settleCheckout, startCheckout } from './checkouts.js';
import { creditBalance, creditsLeft, grantPack, grantsOf } from './credits.js';
import { END_BILLING_JOB, queueEnd } from './end.js';
import { STRIPE_EVENT_JOB } from './events.js';
import { settleInvoice } from './invoices.js';
import { freePlace, holdPlace, placesFor, startLifetime } from './lifetime.js';
import { StripeFailed, type AskStripe } from './stripe.js';

const bench = billingBench();
const { db, work, start, checkoutsOf, opened, settle, bought, subscriber, settingsOf } = bench;
let stripe: TestStripe;
beforeAll(() => {
  ({ stripe } = bench);
});

/** Later than every dispatch of the runner's tests, which would take up these searches. */
const LATER = new Date('2460-01-01T00:00:00.000Z');
const keys = { mode: 'hosted' as const, appKeys: { brave: { apiKey: 'b' }, anthropic: { apiKey: 'a' } }, sealKey: Buffer.alloc(32, 6) };
const lifetimeAt = async (workspaceId: string) => (await db.select({ at: workspaces.lifetimeAt }).from(workspaces).where(eq(workspaces.id, workspaceId)))[0]!.at;
const placeOf = async (workspaceId: string, on: Queryable = db) => (await on.select({ number: lifetimePlaces.number }).from(lifetimePlaces).where(eq(lifetimePlaces.workspaceId, workspaceId)))[0]?.number;
const save = (workspaceId: string, phrase: string) =>
  saveSearch(db, quiet(), keys, workspaceId, { name: 'Pools', language: 'en', sells: 'service', offer: 'Pools', audience: 'Homeowners', painPoints: ['no builder calls back'], charges: 'job', phrases: [phrase], exclusions: [], routes: [{ provider: 'brave', sites: ['reddit'] }], lookBack: '7d', frequency: '1d' }, LATER);
/** Whose keys each paid query of a workspace's searches runs on: null for the app's. */
const ownersOf = async (workspaceId: string) =>
  (await db.select({ owner: queries.workspaceId, provider: queries.provider }).from(searchQueries).innerJoin(queries, eq(queries.id, searchQueries.queryId)).innerJoin(searches, eq(searches.id, searchQueries.searchId)).where(eq(searches.workspaceId, workspaceId))).filter(({ provider }) => provider === 'brave').map(({ owner }) => owner);
/** The jobs that end something in Stripe, of those that name one of these ids. */
const endsOf = async (id: string) => (await db.select({ payload: jobs.payload }).from(jobs).where(and(eq(jobs.kind, END_BILLING_JOB), sql`${jobs.payload}::text like ${`%${id}%`}`))).map(({ payload }) => payload);

describe('the lifetime plan', () => {
  it('starts once it is paid, in the place its checkout held, and is not sold twice', async () => {
    const { workspaceId, checkout, sessionId } = await opened('lifetime');
    const place = await placeOf(workspaceId);
    expect(place).toBeGreaterThan(0);
    expect(await lifetimeAt(workspaceId)).toBeNull();
    expect(stripe.sessions.get(sessionId)!.mode).toBe('payment');
    stripe.pay(sessionId);
    const now = new Date();
    expect(await Promise.all([settle(checkout, now), settle(checkout, now)])).toEqual([{ open: false, outcome: 'paid' }, { open: false, outcome: 'paid' }]);
    expect(await lifetimeAt(workspaceId)).toEqual(now);
    expect(await placeOf(workspaceId)).toBe(place);
    expect(await creditBalance(db, workspaceId)).toBe(0);
    for (const product of ['lifetime', 'monthly', 'credits_1500'] as const) expect(await start(workspaceId, product)).toBe('lifetime');
  });

  it('moves every search of the workspace, and no other’s, to its own keys, and back when it is refunded', async () => {
    const [{ id }, other] = [await newWorkspace(db), await newWorkspace(db)];
    const phrase = `pool ${randomWord()}`;
    for (const each of [phrase, `spa ${randomWord()}`]) await save(id, each);
    await save(other.id, phrase);
    const linked = () => db.select({ provider: queries.provider, id: queries.id }).from(searchQueries).innerJoin(queries, eq(queries.id, searchQueries.queryId)).innerJoin(searches, eq(searches.id, searchQueries.searchId)).where(eq(searches.workspaceId, id));
    const free = async () => (await linked()).filter(({ provider }) => provider !== 'brave').map(query => query.id).sort();
    const freeBefore = await free();
    const { paid } = await bought('lifetime', id, LATER);
    expect([await ownersOf(id), await ownersOf(other.id)]).toEqual([[id, id], [null]]);
    expect(await free()).toEqual(freeBefore);
    await work(STRIPE_EVENT_JOB, { type: 'charge.refunded', id: stripe.refund(paid) }, LATER);
    expect(await ownersOf(id)).toEqual([null, null]);
    expect(await lifetimeAt(id)).toBeNull();
    expect(await placeOf(id)).toBeUndefined();
  });

  it('ends the monthly plan at once and closes the workspace’s other checkouts', async () => {
    const { workspaceId, subscriptionId } = await subscriber();
    const { sessionId: pack } = await opened('credits_1500', workspaceId);
    await bought('lifetime', workspaceId);
    const [queued, ...more] = await endsOf(subscriptionId);
    expect(more).toEqual([]);
    expect(queued).toEqual({ sessionIds: [pack], subscriptionIds: [subscriptionId] });
    const logs = captureLogs();
    for (let time = 0; time < 2; time += 1) await work(END_BILLING_JOB, queued, undefined, logs);
    expect(errorsIn(logs)).toEqual([]);
    expect(stripe.subscriptions.get(subscriptionId)!.status).toBe('canceled');
    expect(stripe.sessions.get(pack)!.status).toBe('expired');
  });

  it('ends a monthly plan that Stripe’s message is being acted on as it starts', async () => {
    const { workspaceId, subscriptionId } = await subscriber();
    await db.update(billingAccounts).set({ subscriptionStatus: 'canceled' }).where(eq(billingAccounts.workspaceId, workspaceId));
    const name = `lifetime-${randomUUID()}`;
    const [own, observer] = [appConnection(name), appConnection()];
    try {
      let starting!: Promise<boolean>;
      await db.transaction(async tx => {
        await tx.update(billingAccounts).set({ subscriptionStatus: 'active' }).where(eq(billingAccounts.workspaceId, workspaceId));
        starting = own.db.transaction(on => startLifetime(on, quiet(), workspaceId, new Date()));
        await expect.poll(() => sessionsWaitingForLock(observer.db, name, billingAccounts), { timeout: 5_000 }).toBe(1);
      });
      await starting;
      expect(await endsOf(subscriptionId)).toEqual([{ sessionIds: [], subscriptionIds: [subscriptionId] }]);
    } finally {
      await Promise.all([own.pool.end(), observer.pool.end()]);
    }
  });

  /** Starts a checkout for a workspace that buys the lifetime plan while Stripe is asked for something. */
  const startWhileBuying = async (workspaceId: string, product: ProductId, asked: string) => {
    let buying = false;
    const buyingMeanwhile: AskStripe = async (logger, what, answer, call) => {
      const answered = await bench.ask(logger, what, answer, call);
      if (what === asked && !buying) {
        buying = true;
        await bought('lifetime', workspaceId);
      }
      return answered;
    };
    return startCheckout(db, buyingMeanwhile, quiet(), ORIGIN, { workspaceId, email: 'buyer@clientsearch.example' }, product, new Date());
  };

  it('is the last thing sold to a workspace that buys it while another checkout is made', async () => {
    for (const product of ['credits_1500', 'lifetime'] as const) {
      const { id } = await newWorkspace(db);
      const before = stripe.sessions.size;
      expect(await startWhileBuying(id, product, 'find a price')).toBe('lifetime');
      expect(stripe.sessions.size).toBe(before + 1);
      expect(await checkoutsOf(id)).toMatchObject([{ product: 'lifetime', outcome: 'paid' }]);
    }
  });

  it('closes a checkout Stripe opened while the plan was bought, giving out no address for it', async () => {
    const { id } = await newWorkspace(db);
    expect(await startWhileBuying(id, 'credits_1500', 'open a checkout')).toBe('lifetime');
    const pack = (await checkoutsOf(id)).find(({ product }) => product === 'credits_1500')!;
    for (const payload of await endsOf(pack.sessionId!)) await work(END_BILLING_JOB, payload);
    expect(stripe.sessions.get(pack.sessionId!)!.status).toBe('expired');
    expect(await settle(pack)).toEqual({ open: false, outcome: 'expired' });
  });

  it('frees the place of a checkout Stripe refused to open or never named, for the next try', async () => {
    const { id } = await newWorkspace(db);
    bench.service.answer('/v1/checkout/sessions', { status: 400, body: { error: { type: 'invalid_request_error', code: 'parameter_missing', message: 'no' } } });
    await expect(start(id, 'lifetime')).rejects.toThrow(StripeFailed);
    expect(await placeOf(id)).toBeUndefined();
    const { checkout } = await opened('lifetime', id);
    await db.update(checkouts).set({ sessionId: null }).where(eq(checkouts.id, checkout.id));
    const later = new Date(checkout.startedAt.getTime() + 5 * 60_000);
    expect(await settle({ ...checkout, sessionId: null }, later)).toEqual({ open: false, outcome: 'failed' });
    expect(await placeOf(id)).toBeUndefined();
    await opened('lifetime', id);
    expect(await placeOf(id)).toBeGreaterThan(0);
  });

  it('says as an error that a person must refund a pack paid after it, once', async () => {
    const { workspaceId, checkout, sessionId } = await opened('credits_1500');
    await bought('lifetime', workspaceId);
    stripe.pay(sessionId);
    const logs = captureLogs();
    for (let time = 0; time < 2; time += 1) await settle(checkout, new Date(), logs);
    expect(errorsIn(logs)).toEqual([expect.objectContaining({ workspaceId, source: `checkout:${sessionId}` })]);
  });

  it('has nothing to end in Stripe for a workspace that only bought it', async () => {
    const { paid } = await bought('lifetime');
    expect(await endsOf(paid.id)).toEqual([]);
  });

  it('ends a monthly plan paid after it, and says as an error that a person must refund it', async () => {
    const { workspaceId, checkout, sessionId } = await opened('monthly');
    await bought('lifetime', workspaceId);
    const { subscription } = stripe.pay(sessionId);
    const logs = captureLogs();
    await settle(checkout, new Date(), logs);
    expect(errorsIn(logs)).toEqual([expect.objectContaining({ workspaceId, source: expect.stringMatching(/^invoice:/), msg: 'A workspace on the lifetime plan paid for credits it has no use for: refund it in Stripe' })]);
    for (const payload of await endsOf(subscription!)) await work(END_BILLING_JOB, payload);
    expect(stripe.subscriptions.get(subscription!)!.status).toBe('canceled');
    const before = (await endsOf(subscription!)).length;
    await syncSubscription(db, bench.ask, quiet(), subscription!, new Date());
    expect((await settingsOf(workspaceId)).status).toBe('canceled');
    expect(await endsOf(subscription!)).toHaveLength(before);
  });

  it('gives checkouts opened at once a place each', async () => {
    const buyers = await Promise.all(Array.from({ length: 6 }, () => newWorkspace(db)));
    await Promise.all(buyers.map(({ id }) => start(id, 'lifetime')));
    const places = await Promise.all(buyers.map(({ id }) => placeOf(id)));
    expect(new Set(places).size).toBe(6);
    expect(places).not.toContain(undefined);
  });

  it('has a checkout wait for the place another one is taking, and then take the next', async () => {
    const [first, second] = [await newWorkspace(db), await newWorkspace(db)];
    const name = `place-${randomUUID()}`;
    const [own, observer] = [appConnection(name), appConnection()];
    try {
      let taking!: Promise<boolean>;
      await db.transaction(async tx => {
        expect(await holdPlace(tx, quiet(), first.id)).toBe(true);
        taking = own.db.transaction(on => holdPlace(on, quiet(), second.id));
        await expect.poll(() => sessionsWaitingForLock(observer.db, name, lifetimePlaces), { timeout: 5_000 }).toBe(1);
      });
      expect(await taking).toBe(true);
      expect(await placeOf(second.id)).toBeGreaterThan((await placeOf(first.id))!);
    } finally {
      await Promise.all([own.pool.end(), observer.pool.end()]);
    }
  });

  it('gives out the lowest free place, also one that was freed', async () => {
    const step = fc.record({ buyer: fc.nat({ max: 4 }), refunded: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 15 }), steps =>
        unseen(db, async tx => {
          // Locked, so no other test takes a place meanwhile.
          await tx.execute(sql`lock table ${lifetimePlaces} in share row exclusive mode`);
          const buyers = await tx.insert(workspaces).values(Array.from({ length: 5 }, () => ({ name: 'Buyer' }))).returning({ id: workspaces.id });
          const taken = new Set((await tx.select({ number: lifetimePlaces.number }).from(lifetimePlaces)).map(({ number }) => number));
          const has = new Map<string, number>();
          for (const { buyer, refunded } of steps) {
            const { id } = buyers[buyer]!;
            const place = has.get(id);
            if (place !== undefined) {
              // A place that is paid for stays taken until the payment is refunded.
              await tx.insert(checkouts).values({ workspaceId: id, product: 'lifetime', startedAt: LATER, closedAt: LATER, outcome: 'paid' });
              if (refunded) await tx.update(checkouts).set({ outcome: 'refunded' }).where(eq(checkouts.workspaceId, id));
              await freePlace(tx, quiet(), id);
              if (refunded) has.delete(id);
              if (refunded) taken.delete(place);
            } else {
              let lowest = 1;
              while (taken.has(lowest)) lowest += 1;
              expect(await holdPlace(tx, quiet(), id)).toBe(true);
              has.set(id, lowest);
              taken.add(lowest);
            }
            expect(await placeOf(id, tx)).toBe(has.get(id));
            expect((await placesFor(tx, id)).places).toBe(LIFETIME_PLACES - taken.size);
          }
        })
      ),
      { numRuns: 25 }
    );
  });

  it('sells no more places than there are, and sells one again once a checkout for it ran out', async () => {
    // Unseen, because no other test could buy the plan while its places are taken.
    await unseen(db, async tx => {
      const on = tx as Database;
      const { places: left } = await placesFor(tx, randomUUID());
      const made = await tx.insert(workspaces).values(Array.from({ length: left - 1 }, () => ({ name: 'Taken' }))).returning({ id: workspaces.id });
      const taken = new Set((await tx.select({ number: lifetimePlaces.number }).from(lifetimePlaces)).map(({ number }) => number));
      const free = Array.from({ length: LIFETIME_PLACES }, (_, at) => at + 1).filter(number => !taken.has(number));
      const last = free.pop()!;
      await tx.insert(lifetimePlaces).values(free.map((number, at) => ({ number, workspaceId: made[at]!.id })));
      const [first, second] = [await newWorkspace(tx), await newWorkspace(tx)];
      expect(await start(first.id, 'lifetime', undefined, undefined, on)).toBeInstanceOf(URL);
      expect(await placesFor(tx, first.id)).toEqual({ places: 0, holdsPlace: true });
      expect(await placeOf(first.id, tx)).toBe(last);
      expect(await start(second.id, 'lifetime', undefined, undefined, on)).toBe('sold-out');
      expect(await checkoutsOf(second.id, on)).toEqual([]);
      expect(await placesFor(tx, second.id)).toEqual({ places: 0, holdsPlace: false });
      const [checkout] = await checkoutsOf(first.id, on);
      Object.assign(stripe.sessions.get(checkout!.sessionId!)!, { status: 'expired', url: null });
      expect(await settleCheckout(on, bench.ask, quiet(), checkout!, new Date())).toEqual({ open: false, outcome: 'expired' });
      expect(await start(second.id, 'lifetime', undefined, undefined, on)).toBeInstanceOf(URL);
      expect(await placeOf(second.id, tx)).toBe(last);
    });
  });
});

describe('a refund', () => {
  const refunded = (id: string) => work(STRIPE_EVENT_JOB, { type: 'charge.refunded', id });

  it('takes back what is left of a pack, once, and nothing of the plan or of another pack', async () => {
    const { workspaceId } = await subscriber();
    const { paid } = await bought('credits_1500', workspaceId);
    await db.insert(creditEntries).values({ workspaceId, amount: -2_100, reason: 'test run' });
    const charge = stripe.refund(paid);
    await refunded(charge);
    expect(await creditsLeft(db, workspaceId)).toEqual({ total: 0, plan: 0 });
    await db.transaction(tx => grantPack(tx, quiet(), { workspaceId, credits: 5_000, source: randomUUID() }, new Date()));
    await refunded(charge);
    expect(await creditsLeft(db, workspaceId)).toEqual({ total: 5_000, plan: 0 });
    expect((await checkoutsOf(workspaceId)).map(({ product, outcome }) => [product, outcome])).toEqual([['monthly', 'paid'], ['credits_1500', 'refunded']]);
  });

  it('of a pack that is used up leaves the pack bought after it, and of that one takes the rest', async () => {
    const { workspaceId, paid: first } = await bought('credits_1500');
    const { paid: second } = await bought('credits_5000', workspaceId);
    await db.insert(creditEntries).values({ workspaceId, amount: -1_600, reason: 'test run' });
    await refunded(stripe.refund(first));
    expect(await creditBalance(db, workspaceId)).toBe(4_900);
    await refunded(stripe.refund(second));
    expect(await creditBalance(db, workspaceId)).toBe(0);
    expect((await grantsOf(db, workspaceId)).map(({ credits }) => credits)).toEqual([-4_900, 5_000, 1_500]);
  });

  it('takes back what is left of a month and leaves the packs', async () => {
    const { workspaceId, invoiceId } = await subscriber();
    await bought('credits_1500', workspaceId);
    await db.insert(creditEntries).values({ workspaceId, amount: -300, reason: 'test run' });
    for (let time = 0; time < 2; time += 1) await refunded(stripe.refund(stripe.invoices.get(invoiceId)!));
    expect(await creditsLeft(db, workspaceId)).toEqual({ total: 1_500, plan: 0 });
  });

  it('of an earlier month leaves the month that is on', async () => {
    const { workspaceId, subscriptionId, invoiceId } = await subscriber();
    await settleInvoice(db, bench.ask, quiet(), stripe.renew(subscriptionId).id, new Date());
    await refunded(stripe.refund(stripe.invoices.get(invoiceId)!));
    expect(await creditsLeft(db, workspaceId)).toEqual({ total: 2_000, plan: 2_000 });
  });

  it('of a month told of before the month’s own message leaves nothing of it', async () => {
    const { workspaceId, subscriptionId } = await subscriber();
    const invoice = stripe.renew(subscriptionId);
    await refunded(stripe.refund(invoice));
    await work(STRIPE_EVENT_JOB, { type: 'invoice.paid', id: invoice.id });
    expect(await creditsLeft(db, workspaceId)).toEqual({ total: 0, plan: 0 });
  });

  it('of a purchase not settled yet leaves nothing of it, whenever it is settled', async () => {
    const { workspaceId, checkout, sessionId } = await opened('lifetime');
    await refunded(stripe.refund(stripe.pay(sessionId)));
    expect(await lifetimeAt(workspaceId)).toBeNull();
    // As a page that read the checkout before the refund would.
    await settle(checkout);
    expect(await lifetimeAt(workspaceId)).toBeNull();
    expect(await placeOf(workspaceId)).toBeUndefined();
  });

  it('in part, or of what ClientSearch did not sell, changes nothing', async () => {
    const { workspaceId, paid } = await bought('credits_1500');
    await refunded(stripe.refund(paid, false));
    await refunded(stripe.refund({ ...paid, payment_intent: 'pi_of_another_app' }));
    const { invoice } = stripe.subscribe('cus_unknown');
    await refunded(stripe.refund(invoice));
    expect(await creditBalance(db, workspaceId)).toBe(1_500);
    expect((await checkoutsOf(workspaceId))[0]!.outcome).toBe('paid');
  });

  it('by the buyer’s bank counts once the dispute is lost, and not when it is won', async () => {
    const { workspaceId, paid } = await bought('credits_1500');
    for (const [status, left] of [['won', 1_500], ['lost', 0]] as const) {
      await work(STRIPE_EVENT_JOB, { type: 'charge.dispute.closed', id: stripe.dispute(paid, status) });
      expect(await creditBalance(db, workspaceId)).toBe(left);
    }
  });
});

describe('ending what Stripe would charge for', () => {
  it('goes on with the rest when one fails, and fails so that it is tried again', async () => {
    const { subscriptionId } = await subscriber();
    await queueEnd(db, quiet(), { subscriptionIds: ['sub_unknown', subscriptionId] }, new Date());
    const [queued] = await endsOf(subscriptionId);
    await expect(work(END_BILLING_JOB, queued)).rejects.toThrow('for 1 of 2');
    expect(stripe.subscriptions.get(subscriptionId)!.status).toBe('canceled');
  });
});
