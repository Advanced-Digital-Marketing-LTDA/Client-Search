import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { base32 } from './base32.js';
import { hotp, newTotpKey, totpStep, totpUri, verifyTotp } from './totp.js';

const RFC_KEY = Buffer.from('12345678901234567890');
const at = (seconds: number) => new Date(seconds * 1000);

describe('hotp', () => {
  it('matches the RFC 4226 test vectors', () => {
    const codes = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    codes.forEach((code, counter) => expect(hotp(RFC_KEY, counter)).toBe(code));
  });
});

describe('totpStep', () => {
  it('counts 30-second steps from the epoch', () => {
    expect([0, 29.999, 30, 59, 1_111_111_109].map(seconds => totpStep(at(seconds)))).toEqual([0, 0, 1, 1, 37_037_036]);
  });
});

describe('verifyTotp', () => {
  it('accepts the RFC 6238 codes, returning their step', () => {
    const vectors: [number, string][] = [[59, '287082'], [1_111_111_109, '081804'], [1_111_111_111, '050471'], [1_234_567_890, '005924'], [2_000_000_000, '279037'], [20_000_000_000, '353130']];
    for (const [seconds, code] of vectors) expect(verifyTotp(RFC_KEY, code, at(seconds), null)).toBe(totpStep(at(seconds)));
  });

  it('allows one step of drift either way and no more', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 3, max: 2 ** 31 - 1 }), fc.integer({ min: -3, max: 3 }), (step, drift) => {
        const key = newTotpKey();
        const code = hotp(key, step + drift);
        const result = verifyTotp(key, code, at(step * 30), null);
        if (Math.abs(drift) <= 1) expect(result).toBe(step + drift);
        else if (![-1, 0, 1].some(near => hotp(key, step + near) === code)) expect(result).toBeUndefined();
      })
    );
  });

  it('refuses a code from the last used step or before, so it cannot be replayed', () => {
    const key = newTotpKey();
    const now = at(3_000);
    const step = totpStep(now);
    expect(verifyTotp(key, hotp(key, step), now, step - 1)).toBe(step);
    expect(verifyTotp(key, hotp(key, step), now, step)).toBeUndefined();
    expect(verifyTotp(key, hotp(key, step + 1), now, step)).toBe(step + 1);
    expect(verifyTotp(key, hotp(key, step - 1), now, step - 1)).toBeUndefined();
  });

  it('refuses a wrong code, a code of another length and another key', () => {
    const key = newTotpKey();
    const now = at(9_000);
    const code = hotp(key, totpStep(now));
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
    for (const attempt of [`${code}0`, code.slice(1), '', ' '.repeat(6)]) expect(verifyTotp(key, attempt, now, null)).toBeUndefined();
    if (![-1, 0, 1].some(drift => hotp(key, totpStep(now) + drift) === wrong)) expect(verifyTotp(key, wrong, now, null)).toBeUndefined();
    expect(verifyTotp(newTotpKey(), code, now, null)).toBeUndefined();
  });
});

describe('newTotpKey', () => {
  it('makes a different 20-byte key each time', () => {
    const keys = Array.from({ length: 20 }, () => newTotpKey().toString('hex'));
    expect(new Set(keys).size).toBe(20);
    expect(keys.every(key => key.length === 40)).toBe(true);
  });
});

describe('totpUri', () => {
  it('names the issuer and account and carries the base32 secret and code settings', () => {
    const key = newTotpKey();
    const url = new URL(totpUri(key, 'a+b@clientsearch.example'));
    expect(url.protocol).toBe('otpauth:');
    expect(url.host).toBe('totp');
    expect(decodeURIComponent(url.pathname)).toBe('/ClientSearch:a+b@clientsearch.example');
    expect(Object.fromEntries(url.searchParams)).toEqual({ secret: base32(key), issuer: 'ClientSearch', algorithm: 'SHA1', digits: '6', period: '30' });
  });
});
