import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { monthlyBill, PACKS, packsFor, placesText } from './pricing.js';

/** The least money that buys the credits, found by trying every count of each pack. */
function cheapest(credits: number): number {
  let best = Infinity;
  const most = (pack: { credits: number }) => Math.ceil(credits / pack.credits);
  for (let large = 0; large <= most(PACKS[2]); large += 1)
    for (let medium = 0; medium <= most(PACKS[1]); medium += 1) {
      const left = Math.max(0, credits - large * PACKS[2].credits - medium * PACKS[1].credits);
      best = Math.min(best, large * PACKS[2].cents + medium * PACKS[1].cents + Math.ceil(left / PACKS[0].credits) * PACKS[0].cents);
    }
  return best;
}

describe('packsFor', () => {
  it('picks the packs that cost the least, not the ones that fit closest', () => {
    const picked = (credits: number) => {
      const { packs, cents } = packsFor(credits);
      return [packs.map(({ pack, count }) => [pack.credits, count]), cents];
    };
    expect(picked(0)).toEqual([[], 0]);
    expect(picked(1)).toEqual([[[1_500, 1]], 999]);
    expect(picked(1_501)).toEqual([[[1_500, 2]], 1_998]);
    expect(picked(6_000)).toEqual([[[1_500, 4]], 3_996]);
    expect(picked(6_500)).toEqual([[[1_500, 1], [5_000, 1]], 4_198]);
    expect(picked(9_000)).toEqual([[[10_000, 1]], 5_799]);
    expect(picked(20_001)).toEqual([[[1_500, 1], [10_000, 2]], 12_597]);
  });

  it('always holds enough credits, for the least money any packs could', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 60_000 }), credits => {
        const { packs, cents } = packsFor(credits);
        expect(packs.reduce((sum, { pack, count }) => sum + pack.credits * count, 0)).toBeGreaterThanOrEqual(credits);
        expect(packs.reduce((sum, { pack, count }) => sum + pack.cents * count, 0)).toBe(cents);
        expect(packs.every(({ count }) => Number.isInteger(count) && count > 0)).toBe(true);
        expect(cents).toBe(cheapest(credits));
      }),
      { numRuns: 300 }
    );
  });
});

describe('monthlyBill', () => {
  it('counts what a month leaves of the plan’s 2,000 credits, or takes over them with the packs that cover it', () => {
    expect(monthlyBill(0)).toEqual({ total: 0, over: 0, left: 2_000, packs: [], cents: 0 });
    expect(monthlyBill(1_999.6)).toEqual({ total: 2_000, over: 0, left: 0, packs: [], cents: 0 });
    expect(monthlyBill(2_001)).toEqual({ total: 2_001, over: 1, left: 0, packs: [{ pack: PACKS[0], count: 1 }], cents: 999 });
    expect(monthlyBill(12_000)).toMatchObject({ over: 10_000, left: 0, packs: [{ pack: PACKS[2], count: 1 }], cents: 5_799 });
  });
});

describe('placesText', () => {
  it('tells a workspace that holds the last place that it can still buy, and any other that there is none', () => {
    expect(placesText(0, true)).toBe('Your open checkout holds a place for you. All other places are taken.');
    expect(placesText(0, false)).toBe('All 1,000 places are taken.');
    expect(placesText(1_000, false)).toBe('1,000 of 1,000 places left.');
    expect(placesText(999, true)).toBe('Your open checkout holds a place for you. 999 of 1,000 places left.');
  });
});
