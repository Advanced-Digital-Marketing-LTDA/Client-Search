import { and, count, eq, gt } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { single } from '../db/rows.js';
import { securityEvents } from '../db/schema.js';

/** Wrong passwords allowed for one email in the window before sign-in by password is paused. */
export const PASSWORD_FAILURE_LIMIT = 10;
export const PASSWORD_FAILURE_WINDOW_MS = 15 * 60 * 1000;

/** Whether an email has had too many wrong passwords recently, counted from the audit log. */
export async function passwordSignInPaused(db: Database, email: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - PASSWORD_FAILURE_WINDOW_MS);
  const failures = single(
    await db
      .select({ n: count() })
      .from(securityEvents)
      .where(and(eq(securityEvents.email, email), eq(securityEvents.event, 'sign_in_password'), eq(securityEvents.succeeded, false), gt(securityEvents.createdAt, since))),
    'Counting password failures'
  );
  return failures.n >= PASSWORD_FAILURE_LIMIT;
}
