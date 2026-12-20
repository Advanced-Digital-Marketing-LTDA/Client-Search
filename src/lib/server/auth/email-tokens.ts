import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { emailTokens } from '../db/schema.js';
import { hashToken, newToken } from './tokens.js';
import { lockUser } from './users.js';

export type EmailTokenPurpose = (typeof emailTokens.$inferSelect)['purpose'];
export type EmailToken = typeof emailTokens.$inferSelect;

const MINUTE = 60 * 1000;

/** How long each kind of link works: a day to confirm an address, 15 minutes to sign in, 30 to reset a password, an hour to confirm a new address. */
export const EMAIL_TOKEN_LIFETIME_MS: Record<EmailTokenPurpose, number> = {
  verify_email: 24 * 60 * MINUTE,
  sign_in: 15 * MINUTE,
  reset_password: 30 * MINUTE,
  change_email: 60 * MINUTE
};

export interface EmailTokenRequest {
  purpose: EmailTokenPurpose;
  email: string;
  userId: string | null;
}

/** Stores a new single-use link token and returns it for the email; only its hash is stored. */
export async function issueEmailToken(db: Queryable, logger: Logger, request: EmailTokenRequest, now: Date): Promise<string> {
  const token = newToken();
  await db.insert(emailTokens).values({ ...request, id: hashToken(token), expiresAt: new Date(now.getTime() + EMAIL_TOKEN_LIFETIME_MS[request.purpose]) });
  logger.debug({ purpose: request.purpose, userId: request.userId }, 'Email link issued');
  return token;
}

/** A token that is unused, unexpired and for this purpose. */
function usable(token: string, purpose: EmailTokenPurpose, now: Date) {
  return and(eq(emailTokens.id, hashToken(token)), eq(emailTokens.purpose, purpose), isNull(emailTokens.usedAt), gt(emailTokens.expiresAt, now));
}

/** Looks up a link token without using it, for a step that must pass a check before the link is spent. */
export async function findEmailToken(db: Queryable, logger: Logger, token: string, purpose: EmailTokenPurpose, now: Date): Promise<EmailToken | undefined> {
  const [row] = await db.select().from(emailTokens).where(usable(token, purpose, now));
  logger.debug({ purpose, found: row !== undefined }, 'Email link looked up');
  return row;
}

/**
 * Uses a link token once, inside the caller's transaction. Returns its row if it was unused, unexpired and for this
 * purpose; marking it used and checking that happen in one statement, so two clicks can't both succeed. A link for an
 * account locks that account first, the order every change to an account's links takes, so they cannot deadlock; a link
 * revoked while the lock was awaited is refused.
 */
export async function consumeEmailToken(db: Queryable, logger: Logger, token: string, purpose: EmailTokenPurpose, now: Date): Promise<EmailToken | undefined> {
  const found = await findEmailToken(db, logger, token, purpose, now);
  if (found?.userId) await lockUser(db, found.userId);
  const [row] = await db.update(emailTokens).set({ usedAt: now }).where(usable(token, purpose, now)).returning();
  logger.debug({ purpose, accepted: row !== undefined }, 'Email link checked');
  return row;
}

/**
 * Deletes a user's unused links, of one purpose or of every purpose, so a link sent before a sign-out everywhere, a newer
 * request or a change of address stops working.
 */
export async function revokeEmailTokens(db: Queryable, logger: Logger, userId: string, purpose?: EmailTokenPurpose): Promise<number> {
  const revoked = await db
    .delete(emailTokens)
    .where(and(eq(emailTokens.userId, userId), purpose === undefined ? undefined : eq(emailTokens.purpose, purpose), isNull(emailTokens.usedAt)))
    .returning({ id: emailTokens.id });
  logger.debug({ userId, purpose: purpose ?? 'all', revoked: revoked.length }, 'Email links revoked');
  return revoked.length;
}
