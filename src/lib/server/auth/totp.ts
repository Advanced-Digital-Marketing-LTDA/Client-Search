import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { base32 } from './base32.js';

const PERIOD_SECONDS = 30;
const DIGITS = 6;
const ISSUER = 'ClientSearch';

/** A new 160-bit TOTP secret, the size RFC 4226 recommends for HMAC-SHA1. */
export function newTotpKey(): Buffer {
  return randomBytes(20);
}

/** The RFC 4226 one-time code for a counter. */
export function hotp(key: Buffer, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', key).update(message).digest();
  const offset = (digest[19] ?? 0) & 0xf;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** The RFC 6238 time step a moment falls in. */
export function totpStep(now: Date): number {
  return Math.floor(now.getTime() / 1000 / PERIOD_SECONDS);
}

/**
 * The step a code matches, allowing one step of clock drift either way, or undefined. A step at or before the last one
 * used is refused, so a code can't be replayed.
 */
export function verifyTotp(key: Buffer, code: string, now: Date, lastUsedStep: number | null): number | undefined {
  const given = Buffer.from(code);
  const current = totpStep(now);
  for (const step of [current - 1, current, current + 1]) {
    if (lastUsedStep !== null && step <= lastUsedStep) continue;
    const expected = Buffer.from(hotp(key, step));
    if (given.length === expected.length && timingSafeEqual(given, expected)) return step;
  }
  return undefined;
}

/** The otpauth:// link an authenticator app reads from a QR code. */
export function totpUri(key: Buffer, email: string): string {
  const url = new URL(`otpauth://totp/${encodeURIComponent(`${ISSUER}:${email}`)}`);
  url.searchParams.set('secret', base32(key));
  url.searchParams.set('issuer', ISSUER);
  url.searchParams.set('algorithm', 'SHA1');
  url.searchParams.set('digits', String(DIGITS));
  url.searchParams.set('period', String(PERIOD_SECONDS));
  return url.href;
}
