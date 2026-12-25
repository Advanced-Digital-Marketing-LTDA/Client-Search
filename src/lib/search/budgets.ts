import { dollars } from '../finds.js';
import { normalPhrase } from './phrases.js';

/** The smallest budget a search's user takes, in dollars, for one of a unit in their own words, such as a design or a month. */
export interface Minimum {
  amount: number;
  /** In lower case, as `minimumIn` reads it. */
  unit: string;
}

/** The most a minimum may be in dollars, the longest unit in characters, and how many minimums a search may have. */
export const MINIMUM_LIMITS = { amount: 20_000_000, unit: 40, minimums: 10 } as const;

/** An amount, what stands between it and its unit, and the unit. */
const WRITTEN = /^\$? ?([\d,]+)(\.\d{1,2})?(?: ?\/ ?| (?:per|an?|each|every) )(.+)$/;
/** The dollars of an amount, with a comma after every thousand or with none. */
const DOLLARS = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/;

/** Whether a text is a unit as a minimum keeps it. */
export const isUnit = (text: string) => text === normalPhrase(text) && text.length <= MINIMUM_LIMITS.unit && /\p{L}/u.test(text);

/** The minimum a line such as "$50 per design" gives, or null when it gives none. */
export function minimumIn(line: string): Minimum | null {
  const [, whole = '', cents = '', unit] = WRITTEN.exec(normalPhrase(line)) ?? [];
  if (unit === undefined || !DOLLARS.test(whole)) return null;
  const amount = Number(whole.replaceAll(',', '') + cents);
  return amount > 0 && amount <= MINIMUM_LIMITS.amount && isUnit(unit) ? { amount, unit } : null;
}

/** A minimum as its user may write it, such as "$1,000 per project". */
export const minimumText = ({ amount, unit }: Minimum) => `${dollars(Math.round(amount * 100))} per ${unit}`;

/** What a post pays, in dollars, for one of a unit of its search; both null when it gives no budget in any of them. */
export interface PricedBudget {
  budgetAmount: number | null;
  budgetUnit: string | null;
}

/** Whether a budget is under the minimum for its own unit. `paysEnough` tells the same of stored finds. */
export const isLow = (minimums: readonly Minimum[], { budgetAmount, budgetUnit }: PricedBudget) => budgetAmount !== null && minimums.some(({ amount, unit }) => unit === budgetUnit && budgetAmount < amount);
