import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ago, dollars, listAddress } from './finds.js';
import { FIND_TYPES } from './server/ai/find-types.js';
import { PLATFORM_IDS } from './search/sites.js';
import { findQuery, LISTS, ORDERS, SCORES } from './server/finds.js';

const now = new Date('2026-12-22T15:00:00.000Z');
const before = (ms: number) => ago(new Date(now.getTime() - ms), now);

describe('ago', () => {
  it.each([
    [0, 'just now'],
    [59_999, 'just now'],
    [60_000, '1 minute ago'],
    [3_599_999, '59 minutes ago'],
    [3_600_000, '1 hour ago'],
    [86_399_999, '23 hours ago'],
    [86_400_000, '1 day ago'],
    [90 * 86_400_000, '90 days ago'],
    [-60_000, 'just now']
  ])('says of %i ms: %s', (ms, words) => {
    expect(before(ms)).toBe(words);
  });

  it('never claims more time than has passed', async () => {
    const lengths = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };
    await fc.assert(
      fc.property(fc.integer({ min: 60_000, max: 400 * 86_400_000 }), ms => {
        const [, count, unit] = /^([\d,]+) (minute|hour|day)s? ago$/.exec(before(ms))!;
        const claimed = Number(count!.replaceAll(',', '')) * lengths[unit as keyof typeof lengths];
        expect(claimed).toBeLessThanOrEqual(ms);
        expect(ms - claimed).toBeLessThan(lengths[unit as keyof typeof lengths]);
      })
    );
  });
});

describe('dollars', () => {
  it.each([
    [120_000, '$1,200'],
    [9_950, '$99.50'],
    [0, '$0']
  ])('writes %i cents as %s', (cents, words) => {
    expect(dollars(cents)).toBe(words);
  });
});

describe('listAddress', () => {
  it('leaves out what the first page of the inbox does not need', () => {
    expect(listAddress(findQuery.parse({}))).toBe('/app');
    expect(listAddress(findQuery.parse({ show: 'won', page: '3' }))).toBe('/app?show=won&page=3');
  });

  it('is read back by the page as the list it was made for', async () => {
    const query = fc.record({ show: fc.constantFrom(...LISTS), kind: fc.constantFrom('' as const, ...FIND_TYPES), platform: fc.constantFrom('' as const, ...PLATFORM_IDS), score: fc.constantFrom('' as const, ...SCORES), search: fc.oneof(fc.constant(''), fc.uuid()), budget: fc.constantFrom('' as const, 'low' as const), order: fc.constantFrom('' as const, ...ORDERS), page: fc.integer({ min: 1, max: 10_000 }) });
    await fc.assert(
      fc.property(query, asked => {
        const [list, pressed] = [listAddress(asked), listAddress(asked, 'save')].map(address => new URL(address, 'https://clientsearch.example').searchParams);
        expect(findQuery.parse(Object.fromEntries(list!))).toEqual(asked);
        // SvelteKit runs the action the address names, on the same list.
        expect([...pressed!]).toEqual([['/save', ''], ...list!]);
      })
    );
  });
});
