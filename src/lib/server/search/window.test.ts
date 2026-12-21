import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { chooseWindow, DAY_MS, dayBounds, HOUR_MS, inSpan, isoDay, nextDay, startOfDay, type Window, type WindowSupport } from './window.js';

const now = new Date('2026-12-21T15:30:00.000Z');
/** How long a range filter of each kind reaches, written out from the rule rather than taken from the code. */
const spanOfRange = (range: NonNullable<WindowSupport['range']>, since: Date, until: Date | null) => {
  const end = (until ?? now).getTime();
  const firstDay = Math.floor(since.getTime() / DAY_MS) * DAY_MS - DAY_MS;
  if (range === 'exact') return end - since.getTime();
  if (range === 'after') return now.getTime() - firstDay;
  return Math.floor(end / DAY_MS) * DAY_MS + 2 * DAY_MS - firstDay;
};
const ago = (ms: number) => new Date(now.getTime() - ms);
const RECENCY: WindowSupport['recency'] = [
  { value: 'hour', ms: HOUR_MS },
  { value: 'day', ms: DAY_MS },
  { value: 'week', ms: 7 * DAY_MS }
];

describe('chooseWindow', () => {
  it('maps each look-back the builder offers to the narrowest filter that covers it, by hand', () => {
    const cases: [number, WindowSupport['range'], Window][] = [
      [HOUR_MS, null, { kind: 'recency', value: 'hour' }],
      [6 * HOUR_MS, null, { kind: 'recency', value: 'day' }],
      [DAY_MS, null, { kind: 'recency', value: 'day' }],
      [3 * DAY_MS, null, { kind: 'recency', value: 'week' }],
      [7 * DAY_MS, null, { kind: 'recency', value: 'week' }],
      [HOUR_MS, 'day', { kind: 'recency', value: 'hour' }],
      [3 * DAY_MS, 'day', { kind: 'range', since: ago(3 * DAY_MS), until: now, toNow: true }],
      [30 * DAY_MS, 'day', { kind: 'range', since: ago(30 * DAY_MS), until: now, toNow: true }],
      [6 * HOUR_MS, 'exact', { kind: 'range', since: ago(6 * HOUR_MS), until: now, toNow: true }],
      [DAY_MS, 'after', { kind: 'recency', value: 'day' }],
      [3 * DAY_MS, 'after', { kind: 'range', since: ago(3 * DAY_MS), until: now, toNow: true }]
    ];
    for (const [back, range, window] of cases) expect([back, range, chooseWindow('Test', { recency: RECENCY, range }, { since: ago(back), until: null }, now)]).toEqual([back, range, window]);
  });

  it('counts a range of days as reaching from the day before the span to the end of the day after it', () => {
    const twoDays = [{ value: 'twoDays', ms: 2 * DAY_MS }];
    const threeDays = [{ value: 'threeDays', ms: 3 * DAY_MS }];
    expect(chooseWindow('Test', { recency: twoDays, range: 'day' }, { since: ago(HOUR_MS), until: null }, now)).toEqual({ kind: 'recency', value: 'twoDays' });
    expect(chooseWindow('Test', { recency: threeDays, range: 'day' }, { since: ago(HOUR_MS), until: null }, now)).toEqual({ kind: 'recency', value: 'threeDays' });
    expect(chooseWindow('Test', { recency: [{ value: 'more', ms: 3 * DAY_MS + 1 }], range: 'day' }, { since: ago(HOUR_MS), until: null }, now)).toMatchObject({ kind: 'range' });
  });

  it('takes the first of two filters that cover the same span', () => {
    const twice = [
      { value: 'first', ms: DAY_MS },
      { value: 'second', ms: DAY_MS }
    ];
    expect(chooseWindow('Test', { recency: twice, range: null }, { since: ago(HOUR_MS), until: null }, now)).toEqual({ kind: 'recency', value: 'first' });
  });

  it('covers a span that ends before now only with a range of days or times', () => {
    const span = { since: ago(10 * DAY_MS), until: ago(5 * DAY_MS) };
    expect(chooseWindow('Test', { recency: RECENCY, range: 'day' }, span, now)).toEqual({ kind: 'range', ...span, toNow: false });
    expect(chooseWindow('Test', { recency: [], range: 'exact' }, span, now)).toEqual({ kind: 'range', ...span, toNow: false });
    expect(() => chooseWindow('Brave', { recency: RECENCY, range: 'after' }, span, now)).toThrow(`Brave has no time filter that covers ${span.since.toISOString()} to ${span.until.toISOString()}`);
    expect(() => chooseWindow('Brave', { recency: RECENCY, range: null }, span, now)).toThrow(/^Brave has no time filter/);
  });

  it('refuses a look-back wider than every filter the provider has', () => {
    const since = ago(8 * DAY_MS);
    expect(() => chooseWindow('Google', { recency: RECENCY, range: null }, { since, until: null }, now)).toThrow(`Google has no time filter that covers ${since.toISOString()} to now`);
  });

  it('always picks a filter that covers the whole span, and none narrower that does', async () => {
    const support = fc.record({ recency: fc.uniqueArray(fc.record({ value: fc.string(), ms: fc.integer({ min: 1, max: 400 * DAY_MS }) }), { maxLength: 6, selector: recency => recency.value }), range: fc.constantFrom('exact', 'day', 'after', null) }) as fc.Arbitrary<WindowSupport>;
    await fc.assert(
      fc.property(support, fc.integer({ min: 1, max: 400 * DAY_MS }), fc.option(fc.integer({ min: 0, max: 400 * DAY_MS }), { nil: null }), (support, back, before) => {
        const since = ago(back);
        const until = before === null || before >= back ? null : ago(before);
        const covering = support.recency.filter(recency => until === null && recency.ms >= back);
        let window: Window;
        try {
          window = chooseWindow('Test', support, { since, until }, now);
        } catch {
          expect(covering).toEqual([]);
          expect(support.range === null || (support.range === 'after' && until !== null)).toBe(true);
          return;
        }
        if (window.kind === 'range') {
          expect(support.range).not.toBeNull();
          const rangeMs = spanOfRange(support.range!, since, until);
          for (const other of covering) expect(other.ms).toBeGreaterThan(rangeMs);
          expect(window).toEqual({ kind: 'range', since, until: until ?? now, toNow: until === null });
        } else {
          const chosen = support.recency.find(recency => recency.value === window.value)!;
          expect(until).toBeNull();
          expect(chosen.ms).toBeGreaterThanOrEqual(back);
          for (const other of covering) expect(chosen.ms).toBeLessThanOrEqual(other.ms);
        }
      })
    );
  });
});

describe('days', () => {
  it('starts, ends and writes UTC days', () => {
    const time = new Date('2026-12-21T23:59:59.999Z');
    expect(startOfDay(time)).toEqual(new Date('2026-12-21T00:00:00.000Z'));
    expect(nextDay(time)).toEqual(new Date('2026-12-22T00:00:00.000Z'));
    expect(nextDay(new Date('2026-12-21T00:00:00.000Z'))).toEqual(new Date('2026-12-22T00:00:00.000Z'));
    expect(isoDay(time)).toBe('2026-12-21');
  });

  it('asks a day wider than the span at each end', () => {
    expect(dayBounds({ since: new Date('2026-12-18T10:00:00Z'), until: new Date('2026-12-21T15:00:00Z') })).toEqual({ first: new Date('2026-12-17T00:00:00Z'), last: new Date('2026-12-22T00:00:00Z') });
  });
});

describe('inSpan', () => {
  const span = { since: new Date('2026-12-20T12:00:00Z'), until: new Date('2026-12-21T12:00:00Z') };

  it('keeps a result timed inside the span, its ends included, and drops one outside', () => {
    const at = (text: string) => ({ at: new Date(text), precision: 'time' as const });
    expect(inSpan(at('2026-12-20T12:00:00Z'), span)).toBe(true);
    expect(inSpan(at('2026-12-21T12:00:00Z'), span)).toBe(true);
    expect(inSpan(at('2026-12-20T11:59:59.999Z'), span)).toBe(false);
    expect(inSpan(at('2026-12-21T12:00:00.001Z'), span)).toBe(false);

  });

  it('keeps a result dated by day when any part of that day is in the span', () => {
    const day = (text: string) => ({ at: new Date(`${text}T00:00:00Z`), precision: 'day' as const });
    expect(inSpan(day('2026-12-20'), span)).toBe(true);
    expect(inSpan(day('2026-12-21'), span)).toBe(true);
    expect(inSpan(day('2026-12-19'), span)).toBe(false);
    expect(inSpan(day('2026-12-22'), span)).toBe(false);
    expect(inSpan(day('2026-12-20'), { since: new Date('2026-12-20T23:59:59.999Z'), until: now })).toBe(true);
    expect(inSpan(day('2026-12-20'), { since: new Date('2026-12-21T00:00:00Z'), until: now })).toBe(false);
  });

  it('keeps a result with no date', () => {
    expect(inSpan(null, span)).toBe(true);
  });

  it('never keeps a dated result older than the look-back or newer than its end', async () => {
    await fc.assert(
      fc.property(fc.date({ noInvalidDate: true }), fc.date({ noInvalidDate: true }), fc.constantFrom('day', 'time'), (since, at, precision) => {
        const kept = inSpan({ at, precision }, { since, until: now });
        const end = precision === 'day' ? at.getTime() + DAY_MS - 1 : at.getTime();
        expect(kept).toBe(end >= since.getTime() && at.getTime() <= now.getTime());
      })
    );
  });
});
