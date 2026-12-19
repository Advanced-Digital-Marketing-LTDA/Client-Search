import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { hashPassword, newPassword, PASSWORD_MAX_LENGTH, verifyPassword } from './password.js';

describe('hashPassword and verifyPassword', () => {
  it('hashes with Argon2id at 19 MiB, 2 passes and 1 lane, salted so equal passwords differ', async () => {
    const first = await hashPassword('correct horse battery');
    expect(first).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(await hashPassword('correct horse battery')).not.toBe(first);
    expect(first).not.toContain('correct horse battery');
  });

  it('matches only the same password', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1, maxLength: 40 }), fc.string({ minLength: 1, maxLength: 40 }), async (password, other) => {
        const stored = await hashPassword(password);
        expect(await verifyPassword(stored, password)).toBe(true);
        expect(await verifyPassword(stored, other)).toBe(other === password);
      }),
      { numRuns: 15 }
    );
  });

  it('never matches a password longer than the maximum', async () => {
    const long = 'x'.repeat(PASSWORD_MAX_LENGTH + 1);
    expect(await verifyPassword(await hashPassword(long), long)).toBe(false);
    const longest = 'y'.repeat(PASSWORD_MAX_LENGTH);
    expect(await verifyPassword(await hashPassword(longest), longest)).toBe(true);
  });
});

describe('newPassword', () => {
  it('accepts 12 to 256 characters and names the limit it breaks', () => {
    expect(newPassword.parse('a'.repeat(12))).toBe('a'.repeat(12));
    expect(newPassword.parse('a'.repeat(256))).toBe('a'.repeat(256));
    expect(newPassword.safeParse('a'.repeat(11)).error?.issues[0]?.message).toBe('Use at least 12 characters');
    expect(newPassword.safeParse('a'.repeat(257)).error?.issues[0]?.message).toBe('Use at most 256 characters');
  });
});
