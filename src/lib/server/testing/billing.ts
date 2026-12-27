import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect } from 'vitest';
import { accountOf } from '../billing/accounts.js';
import { settleCheckout, startCheckout, type Checkout } from '../billing/checkouts.js';
import type { ProductId } from '../billing/products.js';
import { stripeAt, type AskStripe } from '../billing/stripe.js';
import type { Database } from '../db/client.js';
import { checkouts } from '../db/schema.js';
import { jobHandlers } from '../jobs/kinds.js';
import type { ClaimedJob } from '../jobs/queue.js';
import { NO_EMAILS } from './alerts.js';
import { ORIGIN } from './auth.js';
import { appConnection } from './database.js';
import { newWorkspace } from './finds.js';
import { captureLogs, type CapturedLogs } from './log-capture.js';
import { startSearchStandIn, type SearchStandIn } from './search-stand-in.js';
import { answerAsStripe, TEST_STRIPE_KEY, type TestStripe } from './stripe.js';

export const quiet = () => captureLogs().logger;
export const errorsIn = (logs: CapturedLogs) => logs.lines().filter(line => Number(line.level) >= 50);
const runner = { keys: { mode: 'hosted' as const, appKeys: {}, sealKey: Buffer.alloc(32, 6) }, endpoints: {} as never, sources: {} as never, claude: '', camera: '' };

/** A database and a stand-in for Stripe, there while a file's tests run, and the steps its tests of billing take. */
export function billingBench() {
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

  /** Runs a job as the worker does. */
  const work = (kind: string, payload: unknown, now = new Date(), logs = captureLogs(), as: AskStripe | null = ask) =>
    jobHandlers(db, runner, NO_EMAILS, as)[kind]!(payload, { job: { id: randomUUID(), kind } as ClaimedJob, logger: logs.logger, now, signal: new AbortController().signal });
  const start = (workspaceId: string, product: ProductId, now = new Date(), logs = captureLogs(), on: Database = db) => startCheckout(on, ask, logs.logger, ORIGIN, { workspaceId, email: 'buyer@clientsearch.example' }, product, now);
  const checkoutsOf = (workspaceId: string, on: Database = db) => on.select().from(checkouts).where(eq(checkouts.workspaceId, workspaceId)).orderBy(checkouts.startedAt);
  /** Opens a checkout for a workspace, a new one unless told otherwise. */
  async function opened(product: ProductId, workspaceId?: string, now = new Date()) {
    const id = workspaceId ?? (await newWorkspace(db)).id;
    const url = await start(id, product, now);
    expect(url).toBeInstanceOf(URL);
    const checkout = (await checkoutsOf(id)).find(each => each.product === product && each.closedAt === null)!;
    return { workspaceId: id, url: url as URL, checkout, sessionId: checkout.sessionId! };
  }
  const settle = (checkout: Checkout, now = new Date(), logs = captureLogs()) => settleCheckout(db, ask, logs.logger, checkout, now);
  /** Buys a product at the checkout, for a new workspace unless told otherwise. */
  async function bought(product: ProductId, workspaceId?: string, now = new Date()) {
    const { checkout, sessionId, workspaceId: id } = await opened(product, workspaceId, now);
    const paid = stripe.pay(sessionId);
    await settle(checkout, now);
    return { workspaceId: id, checkout, paid };
  }
  /** A workspace with the monthly plan, bought at the checkout. */
  async function subscriber() {
    const { workspaceId, paid } = await bought('monthly');
    return { workspaceId, subscriptionId: paid.subscription!, invoiceId: paid.invoice!, customer: paid.customer };
  }
  const settingsOf = async (workspaceId: string) => {
    const account = (await accountOf(db, workspaceId))!;
    return { id: account.subscriptionId, status: account.subscriptionStatus, renewsAt: account.renewsAt, endsAt: account.endsAt };
  };
  return {
    db,
    get stripe() {
      return stripe;
    },
    get ask() {
      return ask;
    },
    get service() {
      return service;
    },
    work,
    start,
    checkoutsOf,
    opened,
    settle,
    bought,
    subscriber,
    settingsOf
  };
}
