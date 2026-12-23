import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { RatedExample } from '../server/ai/score.js';
import { markOf, withMark } from './marks.js';

const anyFind = fc.record({ title: fc.constantFrom('Pool wanted', 'Spa wanted', null), summary: fc.constantFrom('Wants a pool.', 'Wants a spa.') });

describe('withMark', () => {
  it('keeps the last mark of each find, the latest first, up to the most allowed', async () => {
    await fc.assert(
      fc.property(fc.array(fc.tuple(anyFind, fc.boolean())), fc.integer({ min: 1, max: 5 }), (clicks, most) => {
        const marks = clicks.reduce<RatedExample[]>((kept, [find, relevant]) => withMark(kept, find, relevant, most), []);
        const latest = new Map([...clicks].reverse().map(([find, relevant]) => [JSON.stringify([find.title, find.summary]), { ...find, relevant }] as const).filter(([key], at, all) => all.findIndex(([other]) => other === key) === at));
        expect(marks).toEqual([...latest.values()].slice(0, most));
        for (const [key, mark] of latest) expect(markOf(marks, mark)).toBe([...latest.keys()].indexOf(key) < most ? mark.relevant : undefined);
      })
    );
  });

  it('keeps only the title, the summary and the mark of a find', () => {
    const find = { title: 'Pool wanted', summary: 'Wants a pool.', url: 'https://www.reddit.com/r/pools/comments/1/', intent: 80 };
    expect(withMark([], find, false, 20)).toEqual([{ title: 'Pool wanted', summary: 'Wants a pool.', relevant: false }]);
  });
});
