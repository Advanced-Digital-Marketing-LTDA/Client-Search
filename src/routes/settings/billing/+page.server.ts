import { redirect, type RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { appServices } from '#lib/server/app.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { accountOf, subscribed, waitForCredits, type BillingAccount } from '#lib/server/billing/accounts.js';
import { CHECKOUT_PARAM, checkoutOf, settleCheckout, startCheckout, type Checkout, type CheckoutStart } from '#lib/server/billing/checkouts.js';
import { creditsLeft, grantsOf } from '#lib/server/billing/credits.js';
import { placesFor } from '#lib/server/billing/lifetime.js';
import { openPortal } from '#lib/server/billing/portal.js';
import { creditsIn, PACK_IDS, PRODUCT_IDS, PRODUCTS, PriceUnfit } from '#lib/server/billing/products.js';
import { StripeFailed } from '#lib/server/billing/stripe.js';
import { saveTopUp } from '#lib/server/billing/top-up-settings.js';
import { topUpOf, turnOffTopUps } from '#lib/server/billing/top-ups.js';
import { webDatabase } from '#lib/server/db/web.js';
import { fieldError, formError, readForm, type FormFailure } from '#lib/server/forms.js';
import { httpError } from '#lib/server/http-error.js';
import { LIMITS, limitForm, limitRequest } from '#lib/server/limits.js';
import { ownWorkspace, type OwnedWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

type Billing = NonNullable<ReturnType<typeof appServices>['billing']>;

type Outcome = 'open' | 'unknown' | NonNullable<Checkout['outcome']>;

/** The checkout the user comes back from, or null when the page was opened without one. One that is not their workspace's is a 404. */
async function checkoutFrom({ url, locals }: RequestEvent, workspace: OwnedWorkspace): Promise<Checkout | null> {
  const id = url.searchParams.get(CHECKOUT_PARAM);
  if (id === null) return null;
  const checkout = z.uuid().safeParse(id).success ? await checkoutOf(webDatabase().db, workspace.id, id) : null;
  if (checkout !== null) return checkout;
  locals.log.warn({ workspaceId: workspace.id }, 'Checkout come back from is not one of the workspace’s');
  return httpError(locals, 404, 'That checkout was not found.');
}

/** What the page tells of a checkout that went so: of one that saves a card, whether it did. */
function toldOf({ product }: Checkout, outcome: Outcome): Outcome | 'card' | 'card-unknown' | 'no-card' {
  if (product !== 'card') return outcome;
  if (outcome === 'unknown') return 'card-unknown';
  return outcome === 'paid' ? 'card' : 'no-card';
}

/** How the checkout the user comes back from went, after giving the workspace what it paid for, or whether it saved their card. Null when the page was opened without one. */
async function cameBack(event: RequestEvent, { ask }: Billing, workspace: OwnedWorkspace): Promise<ReturnType<typeof toldOf> | null> {
  const { log } = event.locals;
  const checkout = await checkoutFrom(event, workspace);
  if (checkout === null) return null;
  await limitRequest(event, [[LIMITS.billing, signedIn(event).user.id]]);
  try {
    const state = await settleCheckout(webDatabase().db, ask, log, checkout, new Date());
    return toldOf(checkout, state.open ? 'open' : state.outcome);
  } catch (err) {
    if (!(err instanceof StripeFailed)) throw err;
    log.error({ err, checkoutId: checkout.id }, 'Checkout come back from could not be looked up');
    return toldOf(checkout, 'unknown');
  }
}

/** The monthly plan a workspace is on, which one with the lifetime plan is not, or null. */
const planOf = ({ lifetime }: OwnedWorkspace, account: BillingAccount | null) => (!lifetime && account && subscribed(account) ? { status: account.subscriptionStatus, renewsAt: account.renewsAt, endsAt: account.endsAt } : null);

export const load: PageServerLoad = async event => {
  const { billing } = appServices();
  if (billing === null) return { billing: null };
  const { log } = event.locals;
  const { db } = webDatabase();
  const checkout = await cameBack(event, billing, await ownWorkspace(event, 'plan and credits'));
  // Read once the checkout is settled, which can have given it the lifetime plan.
  const workspace = await ownWorkspace(event, 'plan and credits');
  const account = await accountOf(db, workspace.id);
  const plan = planOf(workspace, account);
  const [credits, grants] = [await creditsLeft(db, workspace.id), await grantsOf(db, workspace.id)];
  log.debug({ workspaceId: workspace.id, plan: plan?.status ?? null, credits: credits.total, checkout }, 'Plan and credits read');
  return {
    billing: {
      workspace: workspace.name,
      lifetime: workspace.lifetime,
      checkout,
      plan,
      customer: account !== null,
      credits,
      wait: await waitForCredits(db, workspace.id),
      topUp: await topUpOf(db, account, new Date()),
      grants,
      ...(await placesFor(db, workspace.id)),
      products: PRODUCT_IDS.map(id => ({ id, credits: PRODUCTS[id].credits, cents: PRODUCTS[id].cents, kind: PRODUCTS[id].kind }))
    }
  };
};

const topUpForm = z.object({
  pack: z.enum(PACK_IDS, 'Pick a pack.'),
  below: z.coerce.number('Type a number of credits.').int('Type a whole number.').min(1, 'Type at least 1.'),
  most: z.coerce.number('Type a number of packs.').int('Type a whole number.').min(1, 'Type at least 1.').max(30, 'Type 30 or less.')
});
const buyForm = z.object({ product: z.enum(PRODUCT_IDS, 'Pick a plan or a pack.') });

/** Why a checkout was not opened. */
const NOT_OPENED: Record<Exclude<CheckoutStart, URL>, string> = {
  subscribed: 'You already have the monthly plan.',
  lifetime: 'You have the lifetime plan. Its searches run on your own provider keys and use no credits.',
  'sold-out': 'Every lifetime place is taken.',
  opening: 'A checkout for this is opening already. Try again in five minutes.'
};

const refused = (why: keyof typeof NOT_OPENED) => formError(409, NOT_OPENED[why]);

/** Says that Stripe's page could not be opened. Throws what is no failure of Stripe's. */
function stripeFailed({ locals }: RequestEvent, workspace: OwnedWorkspace, err: unknown): FormFailure {
  if (!(err instanceof StripeFailed || err instanceof PriceUnfit)) throw err;
  locals.log.error({ err, workspaceId: workspace.id }, 'Stripe’s page could not be opened');
  // Trying again does not help until the price in Stripe is put right.
  if (err instanceof PriceUnfit) return formError(502, 'This is not for sale right now, and this try charged nothing.');
  return formError(502, 'Stripe did not open its page, and this try charged nothing. Try again in a minute.');
}

/** Runs a step on the billing of the workspace of its owner, who goes on to the page of Stripe's it returns, or says why it could not. */
async function toStripe(event: RequestEvent, step: (billing: Billing, workspace: OwnedWorkspace) => Promise<URL | FormFailure | { saved: true }>) {
  const { billing } = appServices();
  if (billing === null) {
    event.locals.log.warn('Billing refused: this server sells nothing');
    return formError(404, 'This server sells no plans or credits.');
  }
  const workspace = await ownWorkspace(event, 'plan and credits');
  const limited = await limitForm(event, [[LIMITS.billing, signedIn(event).user.id]]);
  if (limited) return limited;
  let next;
  try {
    next = await step(billing, workspace);
  } catch (err) {
    return stripeFailed(event, workspace, err);
  }
  if (next instanceof URL) redirect(303, next, { external: true });
  return next;
}

export const actions: Actions = {
  buy: event =>
    toStripe(event, async ({ ask }, workspace) => {
      const form = await readForm(event.request, buyForm);
      if (!form.ok) {
        event.locals.log.warn({ workspaceId: workspace.id }, 'Checkout not opened: no such product');
        return formError(400, form.failure.data.errors.product!);
      }
      const { email } = signedIn(event).user;
      const started = await startCheckout(webDatabase().db, ask, event.locals.log, appServices().origin, { workspaceId: workspace.id, email }, form.data.product, new Date());
      return started instanceof URL ? started : refused(started);
    }),
  topUp: event =>
    toStripe(event, async ({ ask }, workspace) => {
      const { log } = event.locals;
      const form = await readForm(event.request, topUpForm);
      if (!form.ok) {
        log.warn({ workspaceId: workspace.id, fields: Object.keys(form.failure.data.errors) }, 'Automatic top-up not set: the form is not valid');
        return form.failure;
      }
      const { pack, below, most } = form.data;
      const credits = creditsIn(pack);
      if (below > credits) {
        log.warn({ workspaceId: workspace.id, pack, below }, 'Automatic top-up not set: one pack would not bring the credits back up');
        return fieldError(400, 'below', `Type ${credits.toLocaleString('en')} or less, the credits in the pack.`, { pack, below: String(below), most: String(most) });
      }
      const { email } = signedIn(event).user;
      const saved = await saveTopUp({ db: webDatabase().db, ask, logger: log, now: new Date() }, { workspaceId: workspace.id, email, origin: appServices().origin }, form.data);
      if (saved === 'on') return { saved: true };
      return saved instanceof URL ? saved : refused(saved);
    }),
  // Asks nothing of Stripe, so no one who pressed the other buttons too often is kept from stopping what charges them.
  stopTopUp: async event => {
    const { id } = await ownWorkspace(event, 'plan and credits');
    await turnOffTopUps(webDatabase().db, event.locals.log, id, 'its user turned it off');
    return { saved: true };
  },
  manage: event =>
    toStripe(event, async ({ ask }, workspace) => {
      const account = await accountOf(webDatabase().db, workspace.id);
      if (account) return openPortal(ask, event.locals.log, appServices().origin, account);
      event.locals.log.warn({ workspaceId: workspace.id }, 'Billing not opened: the workspace never bought anything');
      return formError(409, 'You have not bought anything yet.');
    })
};
