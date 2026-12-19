import { and, eq, isNotNull, isNull, lt, or } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../db/client.js';
import { totpCredentials } from '../db/schema.js';
import { open, seal } from './secret-box.js';
import { newTotpKey, verifyTotp } from './totp.js';

/** Starts setting up an authenticator app, replacing any unconfirmed secret. Returns the secret to show as a QR code. */
export async function startTotpSetup(db: Database, logger: Logger, encryptionKey: Buffer, userId: string): Promise<Buffer> {
  const key = newTotpKey();
  const secret = seal(encryptionKey, key);
  const written = await db
    .insert(totpCredentials)
    .values({ userId, secret })
    .onConflictDoUpdate({ target: totpCredentials.userId, set: { secret, lastUsedStep: null }, setWhere: isNull(totpCredentials.confirmedAt) })
    .returning({ userId: totpCredentials.userId });
  if (written.length === 0) throw new Error('An authenticator app is already set up; remove it before adding another');
  logger.debug({ userId }, 'Authenticator app setup started');
  return key;
}

/** The secret of a setup that hasn't been confirmed yet, to show again, or undefined. */
export async function pendingTotpKey(db: Database, encryptionKey: Buffer, userId: string): Promise<Buffer | undefined> {
  const row = await db.query.totpCredentials.findFirst({ where: and(eq(totpCredentials.userId, userId), isNull(totpCredentials.confirmedAt)) });
  return row ? open(encryptionKey, row.secret) : undefined;
}

/**
 * Checks a code against the user's secret, confirmed or not as asked, and records its step so it can't be used again.
 * Returns whether the code was accepted.
 */
export async function checkTotp(db: Database, logger: Logger, encryptionKey: Buffer, userId: string, code: string, now: Date, confirmed: boolean): Promise<boolean> {
  const row = await db.query.totpCredentials.findFirst({ where: and(eq(totpCredentials.userId, userId), confirmed ? isNotNull(totpCredentials.confirmedAt) : isNull(totpCredentials.confirmedAt)) });
  if (!row) {
    logger.debug({ userId, confirmed }, 'No authenticator app to check a code against');
    return false;
  }
  const step = verifyTotp(open(encryptionKey, row.secret), code, now, row.lastUsedStep);
  if (step === undefined) {
    logger.debug({ userId, confirmed }, 'Authenticator code refused');
    return false;
  }
  // The step condition makes two requests with the same code race to one winner.
  const updated = await db
    .update(totpCredentials)
    .set(confirmed ? { lastUsedStep: step } : { lastUsedStep: step, confirmedAt: now })
    .where(and(eq(totpCredentials.userId, userId), or(isNull(totpCredentials.lastUsedStep), lt(totpCredentials.lastUsedStep, step))))
    .returning({ userId: totpCredentials.userId });
  logger.debug({ userId, confirmed, accepted: updated.length > 0 }, 'Authenticator code checked');
  return updated.length > 0;
}

export async function removeTotp(db: Database, logger: Logger, userId: string): Promise<boolean> {
  const removed = await db.delete(totpCredentials).where(eq(totpCredentials.userId, userId)).returning({ userId: totpCredentials.userId });
  logger.info({ userId, removed: removed.length > 0 }, 'Authenticator app removed');
  return removed.length > 0;
}
