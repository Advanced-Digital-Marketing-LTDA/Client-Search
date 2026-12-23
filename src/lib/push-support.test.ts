import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { madeWith, missingForPush } from './push-support.js';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

describe('missingForPush', () => {
  it('sends an iPhone or iPad to its Home Screen, says any other browser without notifications has none, and passes one that has them', () => {
    const missing = (userAgent: string, touchPoints: number, hasPush = false) => missingForPush({ userAgent, touchPoints, hasPush });
    expect(missing(IPHONE, 5)).toBe('home-screen');
    expect(missing(IPAD, 5)).toBe('home-screen');
    // A Mac, which names itself as an iPad does, and a Windows computer with a touch screen.
    expect(missing(IPAD, 0)).toBe('unsupported');
    expect(missing(WINDOWS, 10)).toBe('unsupported');
    for (const agent of [IPHONE, IPAD, WINDOWS]) expect(missing(agent, 5, true)).toBeNull();
  });
});

describe('madeWith', () => {
  const key = fc.uint8Array({ minLength: 65, maxLength: 65 });
  const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

  it('knows a subscription made with the key of the app from one made with another or with none', async () => {
    await fc.assert(
      fc.property(key, key, (own, other) => {
        fc.pre(text(own) !== text(other));
        return madeWith(text(own), own.slice().buffer) && !madeWith(text(own), other.slice().buffer);
      })
    );
    expect(madeWith('', null)).toBe(false);
  });
});
