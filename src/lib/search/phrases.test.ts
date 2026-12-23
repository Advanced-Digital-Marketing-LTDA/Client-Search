import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalPhrase, phrasesIn } from './phrases.js';

describe('phrasesIn', () => {
  it('reads one phrase a line as it was typed, without empty lines, outer spaces or repeats', () => {
    expect(phrasesIn('  Need a pool  \r\n\n \t \nneed  a POOL\nPool builder wanted')).toEqual(['Need a pool', 'Pool builder wanted']);
    expect(phrasesIn(' \n ')).toEqual([]);
  });

  it('keeps the first spelling of every phrase, in order, and reads its own list back the same', async () => {
    await fc.assert(
      fc.property(fc.array(fc.string()), typed => {
        const read = phrasesIn(typed.join('\n'));
        const lines = typed.join('\n').split(/\r?\n/);
        expect(new Set(read.map(normalPhrase))).toEqual(new Set(lines.map(normalPhrase).filter(phrase => phrase !== '')));
        expect(new Set(read.map(normalPhrase)).size).toBe(read.length);
        expect(phrasesIn(read.join('\n'))).toEqual(read);
      })
    );
  });
});
