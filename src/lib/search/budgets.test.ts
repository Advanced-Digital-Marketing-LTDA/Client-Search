import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isLow, MINIMUM_LIMITS, minimumIn, minimumText, type Minimum } from './budgets.js';

const word = fc.stringMatching(/^[a-z]{1,10}$/);
const minimum: fc.Arbitrary<Minimum> = fc.record({ amount: fc.integer({ min: 1, max: MINIMUM_LIMITS.amount * 100 }).map(cents => cents / 100), unit: fc.array(word, { minLength: 1, maxLength: 3 }).map(words => words.join(' ')) });

describe('minimumIn', () => {
  it.each([
    ['$50 per design', 50, 'design'],
    ['100 per month', 100, 'month'],
    ['$1,250.50 a Project', 1250.5, 'project'],
    ['$75/hour', 75, 'hour'],
    ['  $ 20   an  hour ', 20, 'hour'],
    ['$5 per month per user', 5, 'month per user'],
    ['$30 each logo', 30, 'logo'],
    ['$0.05 every word', 0.05, 'word'],
    ['$20,000,000 per 3-page site', 20_000_000, '3-page site'],
    [`$1 per ${'a'.repeat(40)}`, 1, 'a'.repeat(40)]
  ])('reads %s', (line, amount, unit) => {
    expect(minimumIn(line)).toEqual({ amount, unit });
  });

  it.each(['', '$50', 'per design', 'fifty per design', '$0 per design', '$-5 per design', '€50 per design', '$5,00 per design', '$1.234 per design', '$50 design', '$50 perdesign', '$50 per', '$50 per 12', '$50 per !!', '$50k per month', '$20,000,001 per project', `$1 per ${'a'.repeat(41)}`, 'at least $50 per design'])('does not read %j', line => {
    expect(minimumIn(line)).toBeNull();
  });

  it('reads back every minimum as it is written out', async () => {
    await fc.assert(fc.property(minimum, each => {
      expect(minimumIn(minimumText(each))).toEqual(each);
    }));
  });
});

describe('isLow', () => {
  const minimums = [{ amount: 50, unit: 'design' }, { amount: 100, unit: 'month' }];

  it.each([
    [49.99, 'design', true],
    [50, 'design', false],
    [60, 'month', true],
    [60, 'design', false],
    [1, 'hour', false],
    [null, null, false]
  ])('of a budget of %s for each %s says %s', (budgetAmount, budgetUnit, low) => {
    expect(isLow(minimums, { budgetAmount, budgetUnit })).toBe(low);
  });

  it('never calls a budget low without a minimum', async () => {
    await fc.assert(fc.property(minimum, ({ amount, unit }) => {
      expect(isLow([], { budgetAmount: amount, budgetUnit: unit })).toBe(false);
    }));
  });
});
