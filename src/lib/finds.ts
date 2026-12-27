import type { Currency } from './search/budgets.js';
import type { FindType } from './server/ai/find-types.js';
import type { FindButton } from './server/find-actions.js';
import type { ActionType } from './server/actions.js';
import type { FindQuery, FindStatus } from './server/finds.js';

/** What each kind of find is called. */
export const KIND_NAMES: Record<FindType, string> = { request: 'Request', job: 'Job', gig: 'Gig', discussion: 'Discussion', seller: 'Someone selling' };

/** What stands in the budget's place for a post that gives none. */
export const NO_BUDGET = 'No budget given';

/** What a budget at or over a smallest one is called. */
export const GOOD_BUDGET = 'Good budget';

/** What each status is called. */
export const STATUS_NAMES: Record<FindStatus, string> = { new: 'New', opened: 'Opened', contacted: 'Contacted', won: 'Won', lost: 'Lost', hidden: 'Hidden' };

/** What each thing a user can do about a find is called. */
export const ACTION_NAMES: Record<ActionType, string> = { comment: 'Comment', bid: 'Bid', reply: 'Reply', message: 'Message', post: 'Post' };

/** What a user can do about an ordinary post, where there is nothing to bid on. */
export const ORDINARY_TYPES = ['comment', 'reply', 'post', 'message'] as const satisfies readonly ActionType[];

/** What a page says once a find's button did its work. */
export const DONE: Record<FindButton, string> = { save: 'Saved. It stays until you unsave it.', unsave: 'Unsaved. Unless you marked it done, the daily cleanup deletes it once 90 days have passed since ClientSearch first found it.', hide: 'Hidden. It is in the Hidden list.', unhide: 'Unhidden. It stands where it did before.' };

const UNITS = [
  ['minute', 60_000],
  ['hour', 3_600_000],
  ['day', 86_400_000]
] as const;
const relative = new Intl.RelativeTimeFormat('en', { numeric: 'always' });

/** How long before `now` something was, in whole minutes, hours or days: the largest that fits. */
export function ago(time: Date, now: Date): string {
  const passed = now.getTime() - time.getTime();
  const unit = UNITS.findLast(([, length]) => passed >= length);
  return unit === undefined ? 'just now' : relative.format(-Math.floor(passed / unit[1]), unit[0]);
}

/** An amount of cents in a currency, such as $1,200, R$99.50 or €50. */
export function money(cents: number, currency: Currency): string {
  return (cents / 100).toLocaleString('en-US', { style: 'currency', currency, trailingZeroDisplay: 'stripIfInteger' });
}

/** An amount of cents as dollars, such as $1,200 or $99.50. */
export const dollars = (cents: number) => money(cents, 'USD');

const FIRST_LIST: FindQuery = { show: 'inbox', kind: '', platform: '', score: '', search: '', budget: '', order: '', page: 1 };

/** The address of a list of finds, without what the first page of the inbox leaves out, or of one of its finds' buttons, which comes back to it. */
export function listAddress(query: FindQuery, button?: FindButton): string {
  // Only its path and query are used, so the page's own origin stands.
  const url = new URL('/app', 'https://clientsearch.invalid');
  if (button) url.searchParams.set(`/${button}`, '');
  for (const name of Object.keys(FIRST_LIST) as (keyof FindQuery)[]) if (query[name] !== FIRST_LIST[name]) url.searchParams.set(name, String(query[name]));
  return `${url.pathname}${url.search}`;
}
