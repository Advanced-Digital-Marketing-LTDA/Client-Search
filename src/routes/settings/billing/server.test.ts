import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountOf } from '#lib/server/billing/accounts.js';
import { creditBalance } from '#lib/server/billing/credits.js';
import { PRODUCTS } from '#lib/server/billing/products.js';
import { billingAccounts, checkouts, memberships, workspaces } from '#lib/server/db/schema.js';
import { LIMITS } from '#lib/server/limits.js';
import { newOwner, type Owned } from '#lib/server/testing/alerts.js';
import { ORIGIN } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '#lib/server/testing/search-stand-in.js';
import { answerAsStripe, type TestStripe } from '#lib/server/testing/stripe.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
let service: SearchStandIn;
let stripe: TestStripe;
beforeAll(async () => {
  service = await startSearchStandIn();
  stripe = answerAsStripe(service);
  app = await startWebApp({}, { stripe: service.origin });
});
afterAll(async () => {
  await app.close();
  await service.close();
});

const PATH = '/settings/billing';
const tokenOf = (user: Owned) => tokenFor(app.connection, { id: user.userId });
async function press(action: keyof typeof actions & string, user: Owned | undefined, form: Record<string, string> = {}, logs = captureLogs()) {
  const event = await webEvent(app.connection, `${PATH}?/${action}`, { method: 'POST', token: user && (await tokenOf(user)), form });
  Object.assign(event.locals, { log: logs.logger });
  return outcomeOf(() => actions[action]!(event as never));
}
const open = (user: Owned | undefined, search = '') => outcomeOf(async () => load((await webEvent(app.connection, `${PATH}${search}`, { token: user && (await tokenOf(user)) })) as never));
const page = async (user: Owned, search = '') => {
  const shown = await open(user, search);
  if (!('data' in shown)) throw new Error(`The page did not open: ${JSON.stringify(shown)}`);
  return (shown.data as { billing: Record<string, unknown> }).billing;
};
const refused = (status: number, message: string): Outcome => ({ failure: { status, data: { errors: { form: message }, values: {} } } });
/** Presses Buy, follows it to Stripe and pays there or not, and returns the address Stripe sends the user back to. */
async function buy(user: Owned, product: string, pay = true) {
  const sent = (await press('buy', user, { product })) as { redirect: { status: number; location: string } };
  expect(sent.redirect.status).toBe(303);
  const session = [...stripe.sessions.values()].find(each => each.url === sent.redirect.location)!;
  if (pay) stripe.pay(session.id);
  return new URL(session.success_url).search;
}
const FAILED = 'Stripe did not open its page, and this try charged nothing. Try again in a minute.';

describe('the plan and credits page', () => {
  it('shows a new workspace that it has no plan, and what there is to buy', async () => {
    expect(await page(await newOwner(app.connection.db))).toMatchObject({
      lifetime: false,
      checkout: null,
      plan: null,
      customer: false,
      credits: { total: 0, plan: 0 },
      wait: 'every',
      grants: [],
      products: [
        { id: 'monthly', credits: 2_000, cents: 1_399, kind: 'monthly' },
        { id: 'lifetime', credits: 0, cents: 7_299, kind: 'lifetime' },
        { id: 'credits_1500', credits: 1_500, cents: 999, kind: 'pack' },
        { id: 'credits_5000', credits: 5_000, cents: 3_199, kind: 'pack' },
        { id: 'credits_10000', credits: 10_000, cents: 5_799, kind: 'pack' }
      ]
    });
  });

  it('has the credits there when the user comes back from paying, though Stripe sent no word yet', async () => {
    const user = await newOwner(app.connection.db);
    const back = await buy(user, 'credits_1500');
    for (let time = 0; time < 2; time += 1) expect(await page(user, back)).toMatchObject({ checkout: 'paid', customer: true, credits: { total: 1_500, plan: 0 }, wait: 'none', grants: [{ credits: 1_500, reason: 'credit pack', expiresAt: null }] });
    const planned = await buy(user, 'monthly');
    expect(await page(user, planned)).toMatchObject({ checkout: 'paid', plan: { status: 'active', endsAt: null, renewsAt: expect.any(Date) }, credits: { total: 3_500, plan: 2_000 } });
    // A plan that is over is no plan.
    await app.connection.db.update(billingAccounts).set({ subscriptionStatus: 'canceled' }).where(eq(billingAccounts.workspaceId, user.workspaceId));
    expect(await page(user)).toMatchObject({ checkout: null, plan: null, customer: true });
  });

  it('has the lifetime plan there when the user comes back from paying, in place of the monthly one', async () => {
    const user = await newOwner(app.connection.db);
    await page(user, await buy(user, 'monthly'));
    const { places } = await page(user) as { places: number };
    expect(places).toBeGreaterThan(0);
    const back = await buy(user, 'lifetime');
    expect(await page(user)).toMatchObject({ lifetime: false, holdsPlace: true });
    expect(await page(user, back)).toMatchObject({ checkout: 'paid', lifetime: true, plan: null, holdsPlace: true });
  });

  it('says so when a checkout is not paid, or Stripe cannot tell', async () => {
    const user = await newOwner(app.connection.db);
    const back = await buy(user, 'credits_1500', false);
    expect(await page(user, back)).toMatchObject({ checkout: 'open', credits: { total: 0 } });
    const [checkout] = await app.connection.db.select().from(checkouts).where(eq(checkouts.workspaceId, user.workspaceId));
    service.answer(`/v1/checkout/sessions/${checkout!.sessionId}`, { status: 400, body: { error: { type: 'invalid_request_error', message: 'no' } } });
    expect(await page(user, back)).toMatchObject({ checkout: 'unknown' });
  });

  it('answers 404 for a checkout of another workspace, or one that never was, and gives nobody its credits', async () => {
    const [buyer, other] = [await newOwner(app.connection.db), await newOwner(app.connection.db)];
    const back = await buy(buyer, 'credits_1500');
    for (const search of [back, `?checkout=${randomUUID()}`, '?checkout=nonsense']) expect(await open(other, search)).toEqual({ error: { status: 404, message: 'That checkout was not found.' } });
    for (const { workspaceId } of [buyer, other]) expect(await creditBalance(app.connection.db, workspaceId)).toBe(0);
  });

  it('is for the workspace’s owner, signed in', async () => {
    const [owner, member] = [await newOwner(app.connection.db), await newOwner(app.connection.db)];
    await app.connection.db.delete(workspaces).where(eq(workspaces.id, member.workspaceId));
    await app.connection.db.insert(memberships).values({ workspaceId: owner.workspaceId, userId: member.userId, role: 'member' });
    const no = { error: { status: 403, message: 'Only the workspace’s owner can see and change its plan and credits.' } };
    expect(await open(member)).toEqual(no);
    expect(await press('buy', member, { product: 'monthly' })).toEqual(no);
    for (const action of ['manage', 'topUp', 'stopTopUp']) expect(await press(action, member)).toEqual(no);
    await expect(open(undefined)).rejects.toThrow('A guarded route ran without a session');
    for (const action of ['buy', 'manage', 'topUp', 'stopTopUp']) await expect(press(action, undefined, { product: 'monthly' })).rejects.toThrow('A guarded route ran without a session');
  });
});

describe('buying', () => {
  it('refuses what is not sold, a second monthly plan, and credits for the lifetime plan', async () => {
    const user = await newOwner(app.connection.db);
    for (const form of [{}, { product: '' }, { product: 'credits_1' }, { product: 'toString' }] as Record<string, string>[]) expect(await press('buy', user, form)).toEqual(refused(400, 'Pick a plan or a pack.'));
    await page(user, await buy(user, 'monthly'));
    expect(await press('buy', user, { product: 'monthly' })).toEqual(refused(409, 'You already have the monthly plan.'));
    const lifetime = await newOwner(app.connection.db);
    await app.connection.db.update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, lifetime.workspaceId));
    expect(await press('buy', lifetime, { product: 'credits_1500' })).toEqual(refused(409, 'You have the lifetime plan. Its searches run on your own provider keys and use no credits.'));
    expect(await page(lifetime)).toMatchObject({ lifetime: true });
    expect(await accountOf(app.connection.db, lifetime.workspaceId)).toBeNull();
  });

  it('says a checkout is opening while Stripe has not named it yet', async () => {
    const user = await newOwner(app.connection.db);
    await app.connection.db.insert(checkouts).values({ workspaceId: user.workspaceId, product: 'credits_1500', startedAt: new Date() });
    expect(await press('buy', user, { product: 'credits_1500' })).toEqual(refused(409, 'A checkout for this is opening already. Try again in five minutes.'));
  });

  it('says nothing was charged when Stripe refuses, or asks another price than the page shows', async () => {
    const user = await newOwner(app.connection.db);
    service.answer('/v1/customers', { status: 400, body: { error: { type: 'invalid_request_error', message: 'no' } } });
    const logs = captureLogs();
    expect(await press('buy', user, { product: 'credits_1500' }, logs)).toEqual(refused(502, FAILED));
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, workspaceId: user.workspaceId, msg: 'Stripe’s page could not be opened' }));
    const { lookupKey } = PRODUCTS.credits_10000;
    const right = stripe.prices.get(lookupKey)!;
    stripe.prices.set(lookupKey, { ...right, unit_amount: 1 });
    expect(await press('buy', user, { product: 'credits_10000' })).toEqual(refused(502, 'This is not for sale right now, and this try charged nothing.'));
    stripe.prices.set(lookupKey, right);
  });
});

describe('automatic top-up', () => {
  const form = { pack: 'credits_1500', below: '100', most: '2' };
  /** A user with credits, so the worker's tests never find them low. */
  const withCredits = async () => {
    const user = await newOwner(app.connection.db);
    await page(user, await buy(user, 'credits_1500'));
    return user;
  };
  /** Follows the button to Stripe's page for saving a card, and saves one there or not. */
  const savingCard = async (user: Owned, save: boolean) => {
    const sent = (await press('topUp', user, form)) as { redirect: { status: number; location: string } };
    expect(sent.redirect.status).toBe(303);
    const session = [...stripe.sessions.values()].find(each => each.url === sent.redirect.location)!;
    if (save) stripe.pay(session.id);
    return new URL(session.success_url).search;
  };

  it('goes on once the user saved a card at Stripe, is changed there and then, and goes off when they say so', async () => {
    const user = await withCredits();
    expect(await page(user)).toMatchObject({ topUp: null });
    const early = await savingCard(user, false);
    expect(await page(user, early)).toMatchObject({ checkout: 'no-card', topUp: { on: false, pack: 'credits_1500', below: 100, most: 2 } });
    const back = await savingCard(user, true);
    expect(back).toBe(early);
    expect(await page(user, back)).toMatchObject({ checkout: 'card', topUp: { on: true, bought: 0, refusedAt: null }, credits: { total: 1_500 } });
    expect(await press('topUp', user, { ...form, below: '1500' })).toEqual({ data: { saved: true } });
    expect(await page(user)).toMatchObject({ topUp: { on: true, below: 1_500 } });
    expect(await press('stopTopUp', user)).toEqual({ data: { saved: true } });
    expect(await page(user)).toMatchObject({ topUp: { on: false, below: 1_500, refusedAt: null } });
  });

  it('says a card may be saved when Stripe cannot tell, for top-up turns on once it can', async () => {
    const user = await withCredits();
    const back = await savingCard(user, true);
    const [checkout] = await app.connection.db.select().from(checkouts).where(and(eq(checkouts.workspaceId, user.workspaceId), eq(checkouts.product, 'card')));
    service.answer(`/v1/checkout/sessions/${checkout!.sessionId}`, { status: 400, body: { error: { type: 'invalid_request_error', message: 'no' } } });
    expect(await page(user, back)).toMatchObject({ checkout: 'card-unknown', topUp: { on: false } });
  });

  it('refuses a pack, a number of credits or a number of packs that makes no sense, keeping what was typed', async () => {
    const user = await newOwner(app.connection.db);
    const wrong: [Partial<typeof form>, Record<string, string>][] = [
      [{ pack: 'monthly' }, { pack: 'Pick a pack.' }],
      [{ below: '' }, { below: 'Type at least 1.' }],
      [{ below: '0' }, { below: 'Type at least 1.' }],
      [{ below: 'few' }, { below: 'Type a number of credits.' }],
      [{ below: '1.5' }, { below: 'Type a whole number.' }],
      [{ below: '1501' }, { below: 'Type 1,500 or less, the credits in the pack.' }],
      [{ most: '0' }, { most: 'Type at least 1.' }],
      [{ most: '31' }, { most: 'Type 30 or less.' }],
      [{ most: 'x' }, { most: 'Type a number of packs.' }],
      [{ most: '1.5' }, { most: 'Type a whole number.' }]
    ];
    for (const [change, errors] of wrong) {
      const typed = { ...form, ...change };
      expect(await press('topUp', user, typed)).toEqual({ failure: { status: 400, data: { errors, values: typed } } });
    }
    expect(await page(user)).toMatchObject({ customer: false, topUp: null });
  });

  it('can be turned off however often the user pressed the other buttons', async () => {
    const user = await withCredits();
    await page(user, await savingCard(user, true));
    await app.connection.db.update(billingAccounts).set({ customerId: 'cus_gone' }).where(eq(billingAccounts.workspaceId, user.workspaceId));
    for (let time = 0; time < LIMITS.billing.max; time += 1) await press('manage', user);
    expect(await press('topUp', user, form)).toMatchObject({ failure: { status: 429 } });
    expect(await press('stopTopUp', user)).toEqual({ data: { saved: true } });
    expect(await page(user)).toMatchObject({ topUp: { on: false } });
  });

  it('is refused on the lifetime plan', async () => {
    const user = await newOwner(app.connection.db);
    await app.connection.db.update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, user.workspaceId));
    expect(await press('topUp', user, form)).toEqual(refused(409, 'You have the lifetime plan. Its searches run on your own provider keys and use no credits.'));
  });
});

describe('managing billing', () => {
  it('leads the owner to their own pages in Stripe and back', async () => {
    const user = await newOwner(app.connection.db);
    expect(await press('manage', user)).toEqual(refused(409, 'You have not bought anything yet.'));
    await buy(user, 'credits_1500', false);
    const { customerId } = (await accountOf(app.connection.db, user.workspaceId))!;
    expect(await press('manage', user)).toEqual({ redirect: { status: 303, location: `${service.origin}/portal/${customerId}` } });
    expect(Object.fromEntries(stripe.asked('POST', 'billing_portal/sessions').at(-1)!.fields)).toEqual({ customer: customerId, return_url: `${ORIGIN}${PATH}` });
  });

  it('stops a user who keeps pressing', async () => {
    const user = await newOwner(app.connection.db);
    for (let time = 0; time < LIMITS.billing.max; time += 1) expect(await press('manage', user)).toMatchObject({ failure: { status: 409 } });
    for (const action of ['manage', 'buy'] as const) expect(await press(action, user, { product: 'monthly' })).toMatchObject({ failure: { status: 429 } });
  });
});
