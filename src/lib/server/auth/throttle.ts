import { and, count, eq, gt, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../db/client.js';
import { single } from '../db/rows.js';
import { securityEvents } from '../db/schema.js';

/** Wrong passwords allowed for one email in the window before sign-in by password is paused. */
export const PASSWORD_FAILURE_LIMIT = 10;
export const PASSWORD_FAILURE_WINDOW_MS = 15 * 60 * 1000;

/** The audit reason of a wrong email or password, the only refusal that counts toward the pause. */
export const WRONG_PASSWORD = 'wrong email or password';

/**
 * Whether an email has had too many wrong passwords recently, counted from the audit log. Attempts refused while paused
 * or for an unconfirmed email don't count, so repeating them can't keep an account paused.
 */
export async function passwordSignInPaused(db: Database, logger: Logger, email: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - PASSWORD_FAILURE_WINDOW_MS);
  const failures = single(
    await db
      .select({ n: count() })
      .from(securityEvents)
      .where(and(eq(securityEvents.email, email), eq(securityEvents.event, 'sign_in_password'), eq(securityEvents.succeeded, false), sql`${securityEvents.details}->>'reason' = ${WRONG_PASSWORD}`, gt(securityEvents.createdAt, since))));
  const paused = failures.n >= PASSWORD_FAILURE_LIMIT;
  logger.debug({ recentWrongPasswords: failures.n, paused }, 'Password pause checked');
  return paused;
}
