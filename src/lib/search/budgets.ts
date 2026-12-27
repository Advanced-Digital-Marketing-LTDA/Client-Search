import { money } from '../finds.js';
import { normalPhrase } from './phrases.js';

/** The currencies a smallest budget can be in: US dollars, Brazilian reais and euros. */
export const CURRENCIES = ['USD', 'BRL', 'EUR'] as const;
export type Currency = (typeof CURRENCIES)[number];

/** The smallest budget a search's user takes, for one of a unit in their own words, such as a design or a month. */
export interface Minimum {
  amount: number;
  currency: Currency;
  /** In lower case, as `minimumIn` reads it. */
  unit: string;
}

/** The most a minimum may be in its currency, the longest unit in characters, and how many minimums a search may have. */
export const MINIMUM_LIMITS = { amount: 20_000_000, unit: 40, minimums: 10 } as const;

/** A price, what stands between it and the unit, and the unit. */
const WRITTEN = /^(.+?)(?: ?\/ ?| (?:per|an?|each|every|por|cada) )(.+)$/;
/** A price's sign, its amount, and a euro sign after it. */
const PRICE = /^(us\$|r\$|\$|€)? ?([\d.,]+)( ?€)?$/;
/** An amount with a comma after every thousand or with none, and cents after a point. */
const POINT_CENTS = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/;
/** The same the other way round, as Brazil and much of Europe write it. */
const COMMA_CENTS = /^(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d{1,2})?$/;

/** Whether a text is a unit as a minimum keeps it. */
export const isUnit = (text: string) => text === normalPhrase(text) && text.length <= MINIMUM_LIMITS.unit && /\p{L}/u.test(text);

/** The currency the signs around an amount say it is in, dollars when there is none, or null when there is one on each side. */
function currencyOf(before: string | undefined, after: string | undefined): Currency | null {
  if (after !== undefined) return before === undefined ? 'EUR' : null;
  if (before === '€') return 'EUR';
  return before === 'r$' ? 'BRL' : 'USD';
}

/** The number an amount is, or NaN when it is not written as its currency is. Dollars are written in one way only, so a slip such as $5,00 is not read as a guess. */
function amountOf(text: string, currency: Currency): number {
  if (POINT_CENTS.test(text)) return Number(text.replaceAll(',', ''));
  if (currency !== 'USD' && COMMA_CENTS.test(text)) return Number(text.replaceAll('.', '').replace(',', '.'));
  return Number.NaN;
}

/** The minimum a line such as "$50 per design", "R$1.500 por mês" or "50 € / hour" gives, or null when it gives none. */
export function minimumIn(line: string): Minimum | null {
  const [, price = '', unit = ''] = WRITTEN.exec(normalPhrase(line)) ?? [];
  const [, before, text = '', after] = PRICE.exec(price) ?? [];
  const currency = currencyOf(before, after);
  if (currency === null || !isUnit(unit)) return null;
  const amount = amountOf(text, currency);
  return amount > 0 && amount <= MINIMUM_LIMITS.amount ? { amount, currency, unit } : null;
}

/** A minimum as its user may write it, such as "$1,000 per project". */
export const minimumText = ({ amount, currency, unit }: Minimum) => `${money(Math.round(amount * 100), currency)} per ${unit}`;

/** What a post pays for one of a unit of its search, in the currency of that unit's minimum; all null when it gives no budget in any of them. */
export interface PricedBudget {
  budgetAmount: number | null;
  budgetUnit: string | null;
  budgetCurrency: Currency | null;
}

/** The minimum for a budget's own unit in its own currency, if there is one. */
const minimumFor = (minimums: readonly Minimum[], { budgetUnit, budgetCurrency }: PricedBudget) => minimums.find(({ unit, currency }) => unit === budgetUnit && currency === budgetCurrency);

/** Whether a budget is under the minimum for its own unit in its own currency. `paysEnough` tells the same of stored finds. */
export function isLow(minimums: readonly Minimum[], priced: PricedBudget): boolean {
  const minimum = minimumFor(minimums, priced);
  return minimum !== undefined && priced.budgetAmount !== null && priced.budgetAmount < minimum.amount;
}

/** Whether a budget is at or over the minimum for its own unit in its own currency. `goodBudget` tells the same of stored finds. */
export function isGood(minimums: readonly Minimum[], priced: PricedBudget): boolean {
  const minimum = minimumFor(minimums, priced);
  return minimum !== undefined && priced.budgetAmount !== null && priced.budgetAmount >= minimum.amount;
}
