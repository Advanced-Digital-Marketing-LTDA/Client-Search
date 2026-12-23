import { matchesGlob } from 'node:path';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { patternFor } from './mutation-patterns.mjs';

describe('patternFor', () => {
  it('matches a route with a parameter, and not the one-letter route its plain path would match', () => {
    const pattern = patternFor('src/routes/x/[id]/+server.ts');
    expect(matchesGlob('src/routes/x/[id]/+server.ts', pattern)).toBe(true);
    expect(matchesGlob('src/routes/x/i/+server.ts', pattern)).toBe(false);
  });

  it('matches its own file for every route name SvelteKit allows', async () => {
    const segment = fc.constantFrom('[id]', '[[lang]]', '[...rest]', '[x+2e]well-known', '(app)', 'plain', '[a]-[b]');
    await fc.assert(
      fc.property(fc.array(segment, { minLength: 1, maxLength: 5 }), segments => {
        const file = `src/routes/${segments.join('/')}/+page.server.ts`;
        expect(matchesGlob(file, patternFor(file))).toBe(true);
      })
    );
  });

  it('refuses a path no pattern can match, instead of leaving the file out', () => {
    expect(() => patternFor('src/lib/{a,b}.ts')).toThrow('No pattern matches src/lib/{a,b}.ts, so Stryker would skip it');
  });
});
