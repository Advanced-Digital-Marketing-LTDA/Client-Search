import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { OPENERS, sample } from './talk.js';

describe('sample', () => {
  it('takes as many as asked for, each once and only of those given, and leaves the list as it was', async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(fc.integer(), { maxLength: 30 }), fc.nat({ max: 40 }), (items, most) => {
        const given = [...items];
        const taken = sample(items, most);
        expect(taken).toHaveLength(Math.min(most, items.length));
        expect(new Set(taken).size).toBe(taken.length);
        expect(items).toEqual(expect.arrayContaining(taken));
        expect(items).toEqual(given);
      })
    );
  });

  it('gives each of them a turn in every place', () => {
    const seen = new Set(Array.from({ length: 500 }, () => sample(['a', 'b', 'c'], 2).join('')));
    expect([...seen].sort()).toEqual(['ab', 'ac', 'ba', 'bc', 'ca', 'cb']);
    expect(new Set(Array.from({ length: 5_000 }, () => sample(OPENERS, 1)[0])).size).toBe(OPENERS.length);
  });
});
