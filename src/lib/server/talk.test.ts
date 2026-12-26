import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { looksFor, OPENERS, sample } from './talk.js';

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

describe('looksFor', () => {
  it('takes random ways to start when no keyword is given', () => {
    const [once, again] = [looksFor(null, 12), looksFor(null, 12)];
    for (const texts of [once, again]) {
      expect(new Set(texts).size).toBe(12);
      expect(OPENERS).toEqual(expect.arrayContaining(texts));
    }
    expect(once).not.toEqual(again);
  });

  it('takes a keyword alone first, then with random ways to start, each text once', async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.integer({ min: 1, max: OPENERS.length }), (keyword, most) => {
        const [first, ...rest] = looksFor(keyword, most);
        expect(first).toBe(keyword);
        expect(rest).toHaveLength(most - 1);
        expect(new Set(rest).size).toBe(rest.length);
        expect(OPENERS.map(opener => `${keyword} ${opener}`)).toEqual(expect.arrayContaining(rest));
      })
    );
    expect(looksFor('pool care', 12)).not.toEqual(looksFor('pool care', 12));
  });
});
