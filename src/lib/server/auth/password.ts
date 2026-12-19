import { hash, verify, type Algorithm } from '@node-rs/argon2';
import { z } from 'zod';

/** Argon2id, as the binding numbers it; the enum is declared const, so it can't be imported as a value. */
const ARGON2ID = 2 as Algorithm;

/** OWASP's Argon2id baseline: 19 MiB of memory, 2 passes, 1 lane. */
const OPTIONS = { algorithm: ARGON2ID, memoryCost: 19_456, timeCost: 2, parallelism: 1 };

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

/** A new password: long enough to resist guessing, short enough that hashing it can't be used to tie up the server. */
export const newPassword = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `Use at most ${PASSWORD_MAX_LENGTH} characters`);

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

/** Whether the password matches the stored hash; a password over the maximum never matches and is never hashed. */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  if (password.length > PASSWORD_MAX_LENGTH) return false;
  return verify(passwordHash, password);
}
