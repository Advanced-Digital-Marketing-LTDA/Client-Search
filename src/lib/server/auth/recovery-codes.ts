import { randomInt } from 'node:crypto';
import { and, count, eq, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../db/client.js';
import { single } from '../db/rows.js';
import { recoveryCodes, users } from '../db/schema.js';
import { hashToken } from './tokens.js';

export const RECOVERY_CODE_COUNT = 10;
/** Letters and digits that can't be mistaken for each other when copied by hand. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** A code such as k7m2p-x9qrt: 10 characters from a 31-letter alphabet, about 49 bits. */
function newCode(): string {
  const chars = Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

/** The form a code is stored in: lower case without spaces or dashes, so it can be typed either way. */
export function normalizeRecoveryCode(input: string): string {
  return input.toLowerCase().replace(/[\s-]/g, '');
}

/** Replaces a user's recovery codes with ten new ones and returns them; they are shown once and stored only as hashes. */
export async function replaceRecoveryCodes(db: Database, logger: Logger, userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newCode);
  await db.transaction(async tx => {
    // Locks the user's row so overlapping replacements run one after another and leave exactly one set.
    await tx.select().from(users).where(eq(users.id, userId)).for('update');
    await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
    await tx.insert(recoveryCodes).values(codes.map(code => ({ userId, codeHash: hashToken(normalizeRecoveryCode(code)) })));
  });
  logger.info({ userId, count: codes.length }, 'Recovery codes replaced');
  return codes;
}

/** Deletes a user's recovery codes, used when their last second factor is removed. Returns how many there were. */
export async function removeRecoveryCodes(db: Database, logger: Logger, userId: string): Promise<number> {
  const removed = await db.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).returning({ id: recoveryCodes.id });
  logger.info({ userId, count: removed.length }, 'Recovery codes removed');
  return removed.length;
}

/** Uses one of a user's recovery codes, once. Returns whether it was valid and unused. */
export async function useRecoveryCode(db: Database, logger: Logger, userId: string, input: string, now: Date): Promise<boolean> {
  const used = await db
    .update(recoveryCodes)
    .set({ usedAt: now })
    .where(and(eq(recoveryCodes.userId, userId), eq(recoveryCodes.codeHash, hashToken(normalizeRecoveryCode(input))), isNull(recoveryCodes.usedAt)))
    .returning({ id: recoveryCodes.id });
  logger.debug({ userId, accepted: used.length > 0 }, 'Recovery code checked');
  return used.length > 0;
}

export async function recoveryCodesLeft(db: Database, userId: string): Promise<number> {
  return single(await db.select({ n: count() }).from(recoveryCodes).where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)))).n;
}
