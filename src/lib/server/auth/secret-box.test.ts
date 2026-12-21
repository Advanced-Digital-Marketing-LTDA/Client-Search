import { randomBytes } from 'node:crypto';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { open, seal } from './secret-box.js';

const key = randomBytes(32);

describe('seal and open', () => {
  it('round-trips any bytes and never repeats a ciphertext', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), bytes => {
        const plaintext = Buffer.from(bytes);
        const first = seal(key, plaintext);
        expect(open(key, first)).toEqual(plaintext);
        expect(first.length).toBe(1 + 12 + 16 + plaintext.length);
        expect(seal(key, plaintext).equals(first)).toBe(false);
      })
    );
  });

  it('does not contain the plaintext', () => {
    const secret = Buffer.from('a twenty byte secret');
    expect(seal(key, secret).includes(secret)).toBe(false);
  });

  it('refuses a changed byte anywhere after the version, or another key', async () => {
    const box = seal(key, Buffer.from('authenticator secret'));
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: box.length - 1 }), fc.integer({ min: 1, max: 255 }), (index, flip) => {
        const changed = Buffer.from(box);
        changed[index] = (changed[index] ?? 0) ^ flip;
        expect(() => open(key, changed)).toThrow();
      })
    );
    expect(() => open(randomBytes(32), box)).toThrow('Unsupported state or unable to authenticate data');
  });

  it('refuses a value written by another format version', () => {
    const box = seal(key, Buffer.from('x'));
    box[0] = 2;
    expect(() => open(key, box)).toThrow('Encrypted value has version 2; expected 1');
  });

  it('opens a box only with the context it was sealed with', () => {
    const box = seal(key, Buffer.from('provider key'), Buffer.from('workspace-a:perplexity'));
    expect(open(key, box, Buffer.from('workspace-a:perplexity'))).toEqual(Buffer.from('provider key'));
    expect(() => open(key, box, Buffer.from('workspace-b:perplexity'))).toThrow('Unsupported state or unable to authenticate data');
    expect(() => open(key, box)).toThrow('Unsupported state or unable to authenticate data');
    expect(() => open(key, seal(key, Buffer.from('authenticator secret')), Buffer.from('workspace-a:perplexity'))).toThrow('Unsupported state or unable to authenticate data');
  });
});
