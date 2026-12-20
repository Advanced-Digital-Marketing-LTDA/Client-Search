import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { recordEvent, type RequestContext } from './auth/audit.js';
import type { User } from './auth/users.js';
import type { Database } from './db/client.js';
import { users } from './db/schema.js';
import type { WebEnv } from './env.js';

/**
 * The date the current terms and privacy policy took effect. Change it with any material change to either page, in
 * every language: every user then accepts again before going on.
 */
export const LEGAL_VERSION = '2026-12-20';

/** Who runs this copy of ClientSearch and who processes data for them, as the legal pages name them. */
export interface LegalDetails {
  name: string;
  id: string;
  address: string;
  privacyEmail: string;
  dpoName: string;
  hosting: string;
  emailProvider: string;
}

export function legalDetailsOf(env: WebEnv): LegalDetails {
  return {
    name: env.LEGAL_NAME,
    id: env.LEGAL_ID,
    address: env.LEGAL_ADDRESS,
    privacyEmail: env.LEGAL_PRIVACY_EMAIL,
    dpoName: env.LEGAL_DPO_NAME,
    hosting: env.LEGAL_HOSTING,
    emailProvider: env.LEGAL_EMAIL_PROVIDER
  };
}

export function hasAcceptedCurrentTerms(user: Pick<User, 'legalVersion'>): boolean {
  return user.legalVersion === LEGAL_VERSION;
}

/** Records that the user accepted the current terms and read the privacy policy, on the user and in the audit log. */
export async function acceptTerms(db: Database, logger: Logger, context: RequestContext, userId: string, now: Date): Promise<void> {
  await db.transaction(async tx => {
    const updated = await tx.update(users).set({ legalVersion: LEGAL_VERSION, legalAcceptedAt: now, updatedAt: now }).where(eq(users.id, userId)).returning({ id: users.id });
    if (updated.length === 0) throw new Error(`Terms accepted for a user that does not exist: ${userId}`);
    await recordEvent(tx, logger, context, { event: 'terms_accepted', succeeded: true, userId, details: { version: LEGAL_VERSION }, at: now });
  });
  logger.debug({ userId, version: LEGAL_VERSION }, 'Terms accepted');
}
