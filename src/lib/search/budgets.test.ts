import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CURRENCIES, isGood, isLow, MINIMUM_LIMITS, minimumIn, minimumText, type Currency, type Minimum } from './budgets.js';

const word = fc.stringMatching(/^[a-z]{1,10}$/);
const currency = fc.constantFrom(...CURRENCIES);
const minimum: fc.Arbitrary<Minimum> = fc.record({ currency, amount: fc.integer({ min: 1, max: MINIMUM_LIMITS.amount * 100 }).map(cents => cents / 100), unit: fc.array(word, { minLength: 1, maxLength: 3 }).map(words => words.join(' ')) });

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
    expect(minimumIn(line)).toEqual({ amount, unit, currency: 'USD' });
  });

  it.each<[string, number, string, Currency]>([
    ['R$50 per design', 50, 'design', 'BRL'],
    ['r$ 1.500,50 por mês', 1500.5, 'mês', 'BRL'],
    ['R$1,500.50 per project', 1500.5, 'project', 'BRL'],
    ['R$1.500/projeto', 1500, 'projeto', 'BRL'],
    ['R$ 20.000.000 cada projeto', 20_000_000, 'projeto', 'BRL'],
    ['R$49,90 por hora', 49.9, 'hora', 'BRL'],
    ['R$49.9 a post', 49.9, 'post', 'BRL'],
    ['€50 per design', 50, 'design', 'EUR'],
    ['€ 1.200 por proyecto', 1200, 'proyecto', 'EUR'],
    ['50 € por diseño', 50, 'diseño', 'EUR'],
    ['1.200,50€/mes', 1200.5, 'mes', 'EUR'],
    ['US$50 per design', 50, 'design', 'USD'],
    ['US$ 1,500 por projeto', 1500, 'projeto', 'USD']
  ])('reads %s in its currency, however its country writes numbers', (line, amount, unit, currency) => {
    expect(minimumIn(line)).toEqual({ amount, unit, currency });
  });

  it.each(['', '$50', 'per design', 'fifty per design', '$0 per design', '$-5 per design', '£50 per design', '$5,00 per design', '$1.234 per design', '50$ per design', 'R50 per design', '€50€ per design', 'R$50€ per design', 'R$1.500.50 per design', 'R$1,500,50 per design', 'R$1.50.000 per design', 'R$1.500,500 per design', 'R$20.000.001 per project', '$50 design', '$50 perdesign', '$50 per', '$50 per 12', '$50 per !!', '$50k per month', '$20,000,001 per project', `$1 per ${'a'.repeat(41)}`, 'at least $50 per design'])('does not read %j', line => {
    expect(minimumIn(line)).toBeNull();
  });

  it('reads back every minimum as it is written out', async () => {
    await fc.assert(fc.property(minimum, each => {
      expect(minimumIn(minimumText(each))).toEqual(each);
    }));
  });
});

describe('isLow', () => {
  const minimums: Minimum[] = [{ amount: 50, unit: 'design', currency: 'USD' }, { amount: 100, unit: 'month', currency: 'BRL' }];

  it.each<[number | null, string | null, Currency | null, boolean]>([
    [49.99, 'design', 'USD', true],
    [50, 'design', 'USD', false],
    [60, 'month', 'BRL', true],
    [60, 'design', 'USD', false],
    [1, 'design', 'BRL', false],
    [1, 'month', 'USD', false],
    [1, 'hour', 'USD', false],
    [null, null, null, false]
  ])('of a budget of %s for each %s in %s says %s', (budgetAmount, budgetUnit, budgetCurrency, low) => {
    expect(isLow(minimums, { budgetAmount, budgetUnit, budgetCurrency })).toBe(low);
  });

  it.each<[number | null, string | null, Currency | null, boolean]>([
    [100, 'month', 'BRL', true],
    [100.01, 'month', 'BRL', true],
    [99.99, 'month', 'BRL', false],
    [1_000, 'month', 'USD', false],
    [1_000, 'hour', 'BRL', false],
    [null, null, null, false]
  ])('has a good budget in %s for each %s in %s: %s', (budgetAmount, budgetUnit, budgetCurrency, good) => {
    expect(isGood(minimums, { budgetAmount, budgetUnit, budgetCurrency })).toBe(good);
  });

  it('calls every budget in the unit and currency of a minimum either low or good, by which side of it it is on', async () => {
    await fc.assert(fc.property(minimum, fc.double({ min: 0, max: 20_000_000, noNaN: true }), ({ amount, unit, currency }, budgetAmount) => {
      const budget = { budgetAmount, budgetUnit: unit, budgetCurrency: currency };
      expect([isLow([{ amount, unit, currency }], budget), isGood([{ amount, unit, currency }], budget)]).toEqual([budgetAmount < amount, budgetAmount >= amount]);
    }));
  });

  it('never calls a budget low without a minimum', async () => {
    await fc.assert(fc.property(minimum, ({ amount, unit, currency }) => {
      expect(isLow([], { budgetAmount: amount, budgetUnit: unit, budgetCurrency: currency })).toBe(false);
    }));
  });
});
