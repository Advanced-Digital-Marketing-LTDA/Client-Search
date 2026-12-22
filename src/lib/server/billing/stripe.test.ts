import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { answerAsStripe, TEST_STRIPE_KEY, type TestStripe } from '../testing/stripe.js';
import { priceOf, PriceUnfit, PRODUCT_IDS, PRODUCTS } from './products.js';
import { stripeAt, StripeFailed, type AskStripe } from './stripe.js';

let service: SearchStandIn;
let stripe: TestStripe;
let ask: AskStripe;
beforeAll(async () => {
  service = await startSearchStandIn();
  stripe = answerAsStripe(service);
  ask = stripeAt(service.origin, TEST_STRIPE_KEY);
});
afterAll(() => service.close());

const CUSTOMERS = '/v1/customers';
const makeCustomer = (logs = captureLogs(), to = ask) => to(logs.logger, 'make a customer', z.object({ id: z.string() }), each => each.customers.create({ email: 'someone@clientsearch.example' }));
const failed = async (asked: Promise<unknown>) => {
  const err = await asked.then(
    () => undefined,
    (caught: unknown) => caught
  );
  expect(err).toBeInstanceOf(StripeFailed);
  return err as StripeFailed;
};

describe('stripeAt', () => {
  it('signs in with the app’s key and returns only the parts of the answer it was asked for', async () => {
    const { id, ...rest } = await makeCustomer();
    expect(stripe.customers.get(id)?.email).toBe('someone@clientsearch.example');
    expect(rest).toEqual({});
    await failed(makeCustomer(captureLogs(), stripeAt(service.origin, 'sk_test_other')));
  });

  it('tries again when Stripe is busy, as one and the same request', async () => {
    const before = stripe.asked('POST', 'customers').length;
    service.answer(CUSTOMERS, { status: 500, body: { error: { type: 'api_error', message: 'busy' } } });
    await makeCustomer();
    const sent = stripe.asked('POST', 'customers').slice(before);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.request.headers['idempotency-key']).toMatch(/./);
    expect(sent[1]!.request.headers['idempotency-key']).toBe(sent[0]!.request.headers['idempotency-key']);
  });

  it('says what Stripe refused by its codes, and leaves out Stripe’s own words, which can quote an email address', async () => {
    const logs = captureLogs();
    service.answer(CUSTOMERS, { status: 400, headers: { 'request-id': 'req_1' }, body: { error: { type: 'invalid_request_error', code: 'email_invalid', param: 'email', message: 'Invalid email address: someone@clientsearch.example' } } });
    const err = await failed(makeCustomer(logs));
    expect(err).toMatchObject({ message: 'Stripe failed to make a customer', code: 'email_invalid' });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, what: 'make a customer', code: 'email_invalid', param: 'email', status: 400, stripeRequestId: 'req_1' }));
    expect(logs.raw()).not.toContain('someone@');
  });

  it('counts an answer that does not fit as a failure, and logs where it does not without what it holds', async () => {
    const logs = captureLogs();
    service.answer(CUSTOMERS, { body: { id: 7, email: 'someone@clientsearch.example' } });
    await failed(makeCustomer(logs));
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, unread: ['id: invalid_type'] }));
    expect(logs.raw()).not.toContain('someone@');
  });

  it('fails when nothing answers at its address, and passes on an error that is not Stripe’s', async () => {
    await failed(makeCustomer(captureLogs(), stripeAt('http://127.0.0.1:2', TEST_STRIPE_KEY)));
    const logs = captureLogs();
    await expect(ask(logs.logger, 'break', z.unknown(), () => Promise.reject(new RangeError('ours')))).rejects.toThrow(RangeError);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, what: 'break', err: expect.objectContaining({ type: 'RangeError' }) }));
  });
});

describe('priceOf', () => {
  it('finds each product’s price by its lookup key', async () => {
    for (const id of PRODUCT_IDS) expect(await priceOf(ask, captureLogs().logger, id)).toBe(`price_${id}`);
  });

  it('refuses a price that is missing or asks anything but what the app says', async () => {
    const wrong = (id: (typeof PRODUCT_IDS)[number], change: object) => {
      const { lookupKey } = PRODUCTS[id];
      const right = stripe.prices.get(lookupKey)!;
      stripe.prices.set(lookupKey, { ...right, ...change });
      return () => stripe.prices.set(lookupKey, right);
    };
    const cases: [(typeof PRODUCT_IDS)[number], object][] = [
      ['monthly', { unit_amount: PRODUCTS.monthly.cents + 1 }],
      ['monthly', { currency: 'brl' }],
      ['monthly', { recurring: null }],
      ['monthly', { recurring: { interval: 'year', interval_count: 1 } }],
      ['monthly', { recurring: { interval: 'month', interval_count: 3 } }],
      ['credits_1500', { unit_amount: null }],
      ['credits_1500', { recurring: { interval: 'month', interval_count: 1 } }]
    ];
    for (const [id, change] of cases) {
      const putBack = wrong(id, change);
      const logs = captureLogs();
      await expect(priceOf(ask, logs.logger, id)).rejects.toThrow(PriceUnfit);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, lookupKey: PRODUCTS[id].lookupKey }));
      putBack();
    }
    const { lookupKey } = PRODUCTS.credits_5000;
    const right = stripe.prices.get(lookupKey)!;
    stripe.prices.delete(lookupKey);
    await expect(priceOf(ask, captureLogs().logger, 'credits_5000')).rejects.toThrow(`Stripe has no active price ${lookupKey} of 3199 US cents paid once`);
    stripe.prices.set(lookupKey, right);
  });
});
