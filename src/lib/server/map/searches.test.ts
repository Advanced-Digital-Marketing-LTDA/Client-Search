import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { creditsAtMost, pagesAtMost } from './searches.js';

describe('the most a run may take', () => {
  it.each([
    [100, 180],
    [200, 355],
    [500, 880],
    [1_000, 1_755]
  ])('for %i businesses is %i credits', (most, credits) => {
    expect(creditsAtMost(most)).toBe(credits);
  });

  it('is as many pages of 20 as hold the businesses, and no more', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), most => {
        const pages = pagesAtMost(most);
        expect(pages * 20).toBeGreaterThanOrEqual(most);
        expect((pages - 1) * 20).toBeLessThan(most);
        expect(creditsAtMost(most)).toBe(5 + 35 * pages);
      })
    );
  });
});
