export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** A provider's "past hour", "past week" and so on: its value, and the shortest span it can mean. */
export interface Recency {
  value: string;
  ms: number;
}

/**
 * The time filters a provider documents. A range is `exact` when it takes times, `day` when it takes whole days, and
 * `after` when it takes only a first day, so it can only reach up to now.
 */
export interface WindowSupport {
  recency: readonly Recency[];
  range: 'exact' | 'day' | 'after' | null;
}

/** Recency named day, week, month and year, as Tavily and You.com take it, a month read as its shortest, or a range of days. */
export const NAMED_WINDOW: WindowSupport = {
  recency: [
    { value: 'day', ms: DAY_MS },
    { value: 'week', ms: 7 * DAY_MS },
    { value: 'month', ms: 28 * DAY_MS },
    { value: 'year', ms: 365 * DAY_MS }
  ],
  range: 'day'
};

/** The time a search covers: from `since` up to `until`, or up to now when `until` is null. */
export interface Span {
  since: Date;
  until: Date | null;
}

/**
 * The filter a call sends: one of the provider's recency values, or a range built from the span. A range's `until` is
 * the span's end, or the time of the search when the span runs up to now, which `toNow` says.
 */
export type Window = { kind: 'recency'; value: string } | { kind: 'range'; since: Date; until: Date; toNow: boolean };

export const startOfDay = (time: Date) => new Date(Math.floor(time.getTime() / DAY_MS) * DAY_MS);
export const nextDay = (time: Date) => new Date(startOfDay(time).getTime() + DAY_MS);
/** A UTC day as YYYY-MM-DD. */
export const isoDay = (time: Date) => time.toISOString().slice(0, 10);

/**
 * The first and last days to ask for when a provider takes whole days. Its docs leave open whether each bound is
 * inclusive, so each goes a day wider; the results from outside the span are dropped by date.
 */
export function dayBounds(range: { since: Date; until: Date }): { first: Date; last: Date } {
  return { first: new Date(startOfDay(range.since).getTime() - DAY_MS), last: nextDay(range.until) };
}

/**
 * The narrowest of the provider's filters that covers the whole span, as the scope asks: where no filter matches it
 * exactly, the next wider one, and the results it brings from outside the span are dropped by date. A recency filter
 * reaches up to now, so it can only cover a span that does. Throws when no filter covers the span.
 */
export function chooseWindow(name: string, support: WindowSupport, span: Span, now: Date): Window {
  const { since, until } = span;
  const end = until ?? now;
  const candidates: { window: Window; ms: number }[] = [];
  if (until === null) {
    for (const { value, ms } of support.recency) if (now.getTime() - ms <= since.getTime()) candidates.push({ window: { kind: 'recency', value }, ms });
  }
  const range: Window = { kind: 'range', since, until: end, toNow: until === null };
  if (support.range === 'exact') candidates.push({ window: range, ms: end.getTime() - since.getTime() });
  if (support.range === 'day') {
    const { first, last } = dayBounds({ since, until: end });
    candidates.push({ window: range, ms: last.getTime() + DAY_MS - first.getTime() });
  }
  if (support.range === 'after' && until === null) candidates.push({ window: range, ms: now.getTime() - dayBounds({ since, until: end }).first.getTime() });
  const narrowest = candidates.reduce<(typeof candidates)[number] | undefined>((best, candidate) => (best && best.ms <= candidate.ms ? best : candidate), undefined);
  if (!narrowest) throw new Error(`${name} has no time filter that covers ${since.toISOString()} to ${until ? until.toISOString() : 'now'}`);
  return narrowest.window;
}

/** When a result was published, to the precision its provider gives. */
export interface Published {
  at: Date;
  precision: 'day' | 'time';
}

/** Why a span cannot be searched yet, or null when it can: no search reads what has not been posted. */
export function spanRefusal({ since, until }: { since: Date; until: Date | null }, now: Date): string | null {
  if (since > now) return 'it starts after now';
  if ((until ?? now) > now) return 'it ends after now';
  return null;
}

/** Whether a result falls between `since` and `until`. A result with no date is kept, since only the provider's filter can place it. */
export function inSpan(published: Published | null, { since, until }: { since: Date; until: Date }): boolean {
  if (published === null) return true;
  const start = published.at.getTime();
  const end = published.precision === 'day' ? start + DAY_MS - 1 : start;
  return end >= since.getTime() && start <= until.getTime();
}
