import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { PRODUCTS, type ProductId } from '../billing/products.js';
import type { Answer, Received, SearchStandIn } from './search-stand-in.js';

/** The hosted test app's keys, as Stripe shows them. */
export const TEST_STRIPE_KEY = 'sk_test_clientsearch';
export const TEST_WEBHOOK_SECRET = 'whsec_clientsearch';

const DAY_SECONDS = 86_400;
export const MONTH_SECONDS = 30 * DAY_SECONDS;

interface Customer {
  id: string;
  email: string | null;
  metadata: Record<string, string>;
  deleted?: true;
}
interface Session {
  id: string;
  mode: string;
  customer: string;
  status: 'open' | 'complete' | 'expired';
  payment_intent: string | null;
  payment_status: 'paid' | 'unpaid';
  url: string | null;
  subscription: string | null;
  invoice: string | null;
  success_url: string;
  cancel_url: string;
}
interface Subscription {
  id: string;
  customer: string;
  status: string;
  cancel_at: number | null;
  latest_invoice: string | null;
  items: { data: { current_period_end: number }[] };
}
interface Invoice {
  id: string;
  customer: string;
  status: string;
  billing_reason: string;
  lines: { data: { period: { end: number } }[] };
  /** Not on Stripe's own invoices, which name their payments in a list of their own. */
  payment_intent: string;
}

interface Charge {
  id: string;
  payment_intent: string;
  refunded: boolean;
}

export interface TestStripe {
  customers: Map<string, Customer>;
  sessions: Map<string, Session>;
  subscriptions: Map<string, Subscription>;
  invoices: Map<string, Invoice>;
  /** What each product's price is; change one to have Stripe ask something else. */
  prices: Map<string, { id: string; currency: string; unit_amount: number | null; recurring: { interval: string; interval_count: number } | null }>;
  /** Pays an open checkout, as its buyer does, and returns it. Fails for one that is over. */
  pay: (sessionId: string) => Session;
  /** Starts a customer's monthly plan and its first invoice, paid. */
  subscribe: (customer: string, start?: number) => { subscription: Subscription; invoice: Invoice };
  /** Adds the invoice of a subscription's next month and moves the subscription on to it. */
  renew: (subscriptionId: string) => Invoice;
  /** Refunds what a checkout or an invoice was paid with, in full or in part, and returns the id of its charge. */
  refund: (paid: Session | Invoice, inFull?: boolean) => string;
  /** Ends a dispute over what a checkout or an invoice was paid with, and returns the dispute's id. */
  dispute: (paid: Session | Invoice, status: 'won' | 'lost') => string;
  /** The requests of one method to one path, latest last, with the fields of their form or address. */
  asked: (method: string, path: string) => { fields: URLSearchParams; request: Received }[];
}

const idOf = (kind: string) => `${kind}_test_${randomUUID().replaceAll('-', '')}`;
const failure = (status: number, code: string, message: string): Answer => ({ status, body: { error: { type: 'invalid_request_error', code, message } } });
const fieldsOf = (request: Received) => (request.method === 'GET' ? request.query : new URLSearchParams(request.body));
const priceIdOf = (id: ProductId) => `price_${id}`;

/**
 * Has a local server answer as Stripe does for the calls the app makes: it keeps customers, checkouts, subscriptions and
 * invoices, opens each checkout at `/pay/<its id>`, a page with a button that pays it, and answers a second request with the same idempotency key as the first.
 */
export function answerAsStripe(service: SearchStandIn, path = ''): TestStripe {
  const customers: TestStripe['customers'] = new Map();
  const sessions: TestStripe['sessions'] = new Map();
  const subscriptions: TestStripe['subscriptions'] = new Map();
  const invoices: TestStripe['invoices'] = new Map();
  const prices: TestStripe['prices'] = new Map(
    Object.entries(PRODUCTS).map(([id, { lookupKey, cents, kind }]) => [lookupKey, { id: priceIdOf(id as ProductId), currency: 'usd', unit_amount: cents, recurring: kind === 'monthly' ? { interval: 'month', interval_count: 1 } : null }])
  );
  const answered = new Map<string, Answer>();
  const at = (name: string) => `${path}/v1/${name}`;
  const respond = (name: string, answers: Partial<Record<string, (fields: URLSearchParams, request: Received) => Answer>>) =>
    service.respond(at(name), request => {
      if (request.headers.authorization !== `Bearer ${TEST_STRIPE_KEY}`) return failure(401, 'api_key_invalid', 'Invalid API Key provided');
      const repeat = answered.get(String(request.headers['idempotency-key']));
      // As it was then, whatever became of what it is about.
      if (repeat) return repeat;
      const answer = answers[request.method]?.(fieldsOf(request), request) ?? failure(405, 'method', `No ${request.method} at ${name}`);
      if (request.headers['idempotency-key'] !== undefined) answered.set(String(request.headers['idempotency-key']), structuredClone(answer));
      return answer;
    });

  const keepSubscription = (subscription: Subscription) => {
    subscriptions.set(subscription.id, subscription);
    respond(`subscriptions/${subscription.id}`, {
      GET: () => ({ body: subscription }),
      DELETE: () => {
        if (subscription.status === 'canceled') return failure(404, 'resource_missing', `No such subscription: ${subscription.id}`);
        subscription.status = 'canceled';
        return { body: subscription };
      }
    });
  };
  const keepInvoice = (customer: string, reason: string, end: number): Invoice => {
    const invoice = { id: idOf('in'), customer, status: 'paid', billing_reason: reason, lines: { data: [{ period: { end } }] }, payment_intent: idOf('pi') };
    invoices.set(invoice.id, invoice);
    respond(`invoices/${invoice.id}`, { GET: () => ({ body: { ...invoice, payment_intent: undefined } }) });
    return invoice;
  };
  const subscribe: TestStripe['subscribe'] = (customer, start = Math.floor(Date.now() / 1000)) => {
    const end = start + MONTH_SECONDS;
    const invoice = keepInvoice(customer, 'subscription_create', end);
    const subscription = { id: idOf('sub'), customer, status: 'active', cancel_at: null, latest_invoice: invoice.id, items: { data: [{ current_period_end: end }] } };
    keepSubscription(subscription);
    return { subscription, invoice };
  };

  const pay: TestStripe['pay'] = sessionId => {
    const session = sessions.get(sessionId)!;
    if (session.status !== 'open') throw new Error(`Checkout ${sessionId} is ${session.status}, so it cannot be paid`);
    Object.assign(session, { status: 'complete', payment_status: 'paid', url: null });
    if (session.mode === 'subscription') {
      const { subscription, invoice } = subscribe(session.customer);
      Object.assign(session, { subscription: subscription.id, invoice: invoice.id });
    } else session.payment_intent = idOf('pi');
    return session;
  };
  const chargeOf = (paid: Session | Invoice, refunded: boolean): Charge => {
    const charge = { id: idOf('ch'), payment_intent: paid.payment_intent!, refunded };
    respond(`charges/${charge.id}`, { GET: () => ({ body: charge }) });
    return charge;
  };
  const list = (data: unknown[]): Answer => ({ body: { object: 'list', data } });

  respond('prices', {
    GET: fields => {
      const price = prices.get(fields.get('lookup_keys[0]') ?? '');
      return list(price ? [price] : []);
    }
  });
  respond('customers', {
    POST: fields => {
      const workspace = fields.get('metadata[workspace]');
      const customer: Customer = { id: idOf('cus'), email: fields.get('email'), metadata: workspace === null ? {} : { workspace } };
      customers.set(customer.id, customer);
      respond(`customers/${customer.id}`, {
        GET: () => ({ body: customer }),
        DELETE: () => {
          if (customer.deleted) return failure(404, 'resource_missing', `No such customer: ${customer.id}`);
          Object.assign(customer, { deleted: true, email: null });
          for (const subscription of subscriptions.values()) if (subscription.customer === customer.id) subscription.status = 'canceled';
          return { body: customer };
        }
      });
      return { body: customer };
    }
  });
  respond('customers/search', {
    GET: fields => {
      const [, workspace] = /^metadata\['workspace'\]:'([\w-]+)'$/.exec(fields.get('query') ?? '') ?? [];
      if (workspace === undefined) return failure(400, 'parameter_invalid', 'The query cannot be read');
      return { body: { object: 'search_result', has_more: false, data: [...customers.values()].filter(customer => !customer.deleted && customer.metadata.workspace === workspace) } };
    }
  });
  respond('billing_portal/sessions', { POST: fields => ({ body: { id: idOf('bps'), url: `${service.origin}${path}/portal/${fields.get('customer')}` } }) });
  respond('invoice_payments', {
    GET: fields => list([...invoices.values()].filter(invoice => invoice.payment_intent === fields.get('payment[payment_intent]')).map(invoice => ({ invoice: invoice.id })))
  });
  respond('checkout/sessions', {
    GET: fields => list([...sessions.values()].filter(session => session.payment_intent === fields.get('payment_intent'))),
    POST: fields => {
      const id = idOf('cs');
      const session: Session = {
        id,
        mode: fields.get('mode')!,
        customer: fields.get('customer')!,
        status: 'open',
        payment_status: 'unpaid',
        payment_intent: null,
        url: `${service.origin}${path}/pay/${id}`,
        subscription: null,
        invoice: null,
        success_url: fields.get('success_url')!,
        cancel_url: fields.get('cancel_url')!
      };
      sessions.set(id, session);
      service.respond(`${path}/pay/${id}`, ({ method }): Answer => {
        if (session.status !== 'open') return { status: 410, headers: { 'content-type': 'text/html' }, body: '<!doctype html><html lang="en"><title>Checkout over</title><p>This checkout is over.</p></html>' };
        if (method === 'POST') return { status: 303, headers: { location: pay(id).success_url } };
        return { headers: { 'content-type': 'text/html' }, body: '<!doctype html><html lang="en"><title>Checkout</title><link rel="icon" href="data:,"><form method="post"><button>Pay</button></form></html>' };
      });
      respond(`checkout/sessions/${id}`, { GET: () => ({ body: session }) });
      respond(`checkout/sessions/${id}/expire`, {
        POST: () => {
          if (session.status !== 'open') return failure(400, 'checkout_session_not_open', 'Only Checkout Sessions with a status in ["open"] can be expired.');
          Object.assign(session, { status: 'expired', url: null });
          return { body: session };
        }
      });
      return { body: session };
    }
  });

  return {
    customers,
    sessions,
    subscriptions,
    invoices,
    prices,
    pay,
    subscribe,
    renew: subscriptionId => {
      const subscription = subscriptions.get(subscriptionId)!;
      const [item] = subscription.items.data;
      item!.current_period_end += MONTH_SECONDS;
      const invoice = keepInvoice(subscription.customer, 'subscription_cycle', item!.current_period_end);
      subscription.latest_invoice = invoice.id;
      return invoice;
    },
    refund: (paid, inFull = true) => chargeOf(paid, inFull).id,
    dispute: (paid, status) => {
      const dispute = { id: idOf('du'), status, charge: chargeOf(paid, false).id };
      respond(`disputes/${dispute.id}`, { GET: () => ({ body: dispute }) });
      return dispute.id;
    },
    asked: (method, name) =>
      service
        .received()
        .filter(request => request.method === method && request.path === at(name))
        .map(request => ({ fields: fieldsOf(request), request }))
  };
}

/** An event as Stripe sends it, and the header that signs it. */
export function signedEvent(type: string, objectId: string, now: Date, { id = idOf('evt'), secret = TEST_WEBHOOK_SECRET } = {}) {
  const body = JSON.stringify({ id, object: 'event', type, data: { object: { id: objectId } } });
  return { id, body, signature: Stripe.webhooks.generateTestHeaderString({ payload: body, secret, timestamp: Math.floor(now.getTime() / 1000) }) };
}
