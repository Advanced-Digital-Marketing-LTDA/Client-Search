import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { base32 } from './base32.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** A plain bit-by-bit decoder, written independently of the encoder, to check round trips. */
function decode(text: string): number[] {
  const bits = [...text].flatMap(char => ALPHABET.indexOf(char).toString(2).padStart(5, '0').split(''));
  const bytes: number[] = [];
  for (let at = 0; at + 8 <= bits.length; at += 8) bytes.push(parseInt(bits.slice(at, at + 8).join(''), 2));
  return bytes;
}

describe('base32', () => {
  it('matches the RFC 4648 test vectors, without padding', () => {
    const vectors: [string, string][] = [['', ''], ['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI']];
    for (const [input, output] of vectors) expect(base32(Buffer.from(input))).toBe(output);
  });

  it('round-trips any bytes, at the length the bits need', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 200 }), bytes => {
        const text = base32(bytes);
        expect(text).toMatch(/^[A-Z2-7]*$/);
        expect(text.length).toBe(Math.ceil((bytes.length * 8) / 5));
        expect(decode(text)).toEqual([...bytes]);
      })
    );
  });
});
