import type { Logger } from 'pino';
import { z } from 'zod';
import { LIFETIME_CENTS, PACKS, PLAN_CENTS, PLAN_CREDITS } from '../../pricing.js';
import type { AskStripe } from './stripe.js';

export type PackId = `credits_${(typeof PACKS)[number]['credits']}`;
export type ProductId = 'monthly' | 'lifetime' | PackId;
/** What a checkout is for: a product, or saving the card automatic top-up charges, which costs nothing. */
export type Purchase = ProductId | 'card';

export interface Product {
  /** The lookup key of its price in Stripe. */
  lookupKey: string;
  cents: number;
  credits: number;
  /** The monthly plan is paid each month; the lifetime plan, which uses no credits, and a pack once. */
  kind: 'monthly' | 'lifetime' | 'pack';
}

/** Everything the hosted service sells, by the id its checkouts are recorded under. */
export const PRODUCTS = {
  monthly: { lookupKey: 'clientsearch_monthly', cents: PLAN_CENTS, credits: PLAN_CREDITS, kind: 'monthly' },
  lifetime: { lookupKey: 'clientsearch_lifetime', cents: LIFETIME_CENTS, credits: 0, kind: 'lifetime' },
  ...(Object.fromEntries(PACKS.map(({ credits, cents }) => [`credits_${credits}`, { lookupKey: `clientsearch_credits_${credits}`, cents, credits, kind: 'pack' }])) as Record<PackId, Product>)
} as const satisfies Record<ProductId, Product>;
export const PRODUCT_IDS = Object.keys(PRODUCTS) as [ProductId, ...ProductId[]];
export const PACK_IDS = PRODUCT_IDS.filter(id => PRODUCTS[id].kind === 'pack') as [PackId, ...PackId[]];

/** How many credits a pack holds. */
export const creditsIn = (pack: PackId) => PRODUCTS[pack].credits;

export const kindOf = (purchase: Purchase) => (purchase === 'card' ? 'card' : PRODUCTS[purchase].kind);

const prices = z.object({
  data: z.array(z.object({ id: z.string().min(1), currency: z.string(), unit_amount: z.int().nullable(), recurring: z.object({ interval: z.string(), interval_count: z.int() }).nullable() }))
});

/** Stripe has no price for a product that asks what ClientSearch says it costs. */
export class PriceUnfit extends Error {}

type Price = z.infer<typeof prices>['data'][number];

const isMonthly = ({ recurring }: Price) => recurring?.interval === 'month' && recurring.interval_count === 1;

/** Whether a price asks exactly what the app says the product costs. */
const asks = (price: Price, { cents, kind }: Product) => price.currency === 'usd' && price.unit_amount === cents && (kind === 'monthly' ? isMonthly(price) : price.recurring === null);

/** The id of a product's price in Stripe, found by its lookup key. Throws, after logging, unless it asks exactly what the app says the product costs. */
export async function priceOf(ask: AskStripe, logger: Logger, id: ProductId): Promise<string> {
  const product: Product = PRODUCTS[id];
  const { lookupKey, cents } = product;
  const monthly = product.kind === 'monthly';
  const { data } = await ask(logger, 'find a price', prices, stripe => stripe.prices.list({ lookup_keys: [lookupKey], active: true }));
  const [price] = data;
  if (price && asks(price, product)) return price.id;
  logger.error({ lookupKey, wanted: { currency: 'usd', unitAmount: cents, monthly }, found: price ?? null }, 'Stripe’s price for a product is missing or is not what the app says it costs');
  throw new PriceUnfit(`Stripe has no active price ${lookupKey} of ${cents} US cents ${monthly ? 'a month' : 'paid once'}`);
}
