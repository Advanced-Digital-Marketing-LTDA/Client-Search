import { describe, expect, it } from 'vitest';
import { single } from './rows.js';

describe('single', () => {
  it('returns the first row and fails loudly when there is none', () => {
    expect(single([{ id: 1 }, { id: 2 }])).toEqual({ id: 1 });
    expect(() => single([])).toThrow('A statement that must return a row returned none');
  });
});
