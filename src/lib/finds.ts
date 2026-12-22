import type { FindType } from './server/ai/find-types.js';
import type { FindQuery, FindStatus } from './server/finds.js';

/** What each kind of find is called. */
export const KIND_NAMES: Record<FindType, string> = { request: 'Request for work', job: 'Job', gig: 'Gig', discussion: 'Discussion', seller: 'Someone selling' };

/** What each status is called. */
export const STATUS_NAMES: Record<FindStatus, string> = { new: 'New', opened: 'Opened', contacted: 'Contacted', won: 'Won', lost: 'Lost', hidden: 'Hidden' };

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

/** An amount of cents as dollars, such as $1,200 or $99.50. */
export function dollars(cents: number): string {
  return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD', trailingZeroDisplay: 'stripIfInteger' });
}

const FIRST_LIST: FindQuery = { show: 'inbox', kind: '', score: '', search: '', page: 1 };

/** The query of the address that asks for a list of finds, without what the first page of the inbox leaves out. */
export function listQuery(query: FindQuery): string {
  const asked = (Object.keys(FIRST_LIST) as (keyof FindQuery)[]).filter(name => query[name] !== FIRST_LIST[name]);
  return new URLSearchParams(asked.map(name => [name, String(query[name])])).toString();
}
