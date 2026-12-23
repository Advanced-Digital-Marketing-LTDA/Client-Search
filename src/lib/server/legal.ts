import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { recordEvent, type RequestContext } from './auth/audit.js';
import type { User } from './auth/users.js';
import type { Database } from './db/client.js';
import type { CompanyDetails } from './company.js';
import { users } from './db/schema.js';

/**
 * The date the current terms and privacy policy took effect. Change it with any material change to either page, in
 * every language: every user then accepts again before going on. A second change on the same day adds a suffix, such
 * as 2026-12-20.2, since only a new value asks users again.
 */
export const LEGAL_VERSION = '2026-12-23.20';

/** One line of plain text, such as the company's name or address. */
const line = z
  .string()
  .trim()
  .regex(/^[^\r\n<>]{1,200}$/u, 'must be one line of plain text, up to 200 characters, without < or >')
  .nullable();
const detailsSchema = z.object({
  name: line,
  id: line,
  address: line,
  privacyEmail: z.email('must be an email address').transform(value => value.toLowerCase()).nullable(),
  dpoName: line,
  hosting: line,
  emailProvider: line
});

/** Who runs this copy of ClientSearch and who processes data for them, as the legal pages name them. */
export interface LegalDetails {
  details: CompanyDetails;
  /** The details still not filled in. */
  missing: (keyof CompanyDetails)[];
}

/** Checks the company details, naming every bad one in one error, and lists those still not filled in. */
export function legalDetailsOf(company: CompanyDetails): LegalDetails {
  const parsed = detailsSchema.safeParse(company);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(issue => String(issue.path[0]) + ': ' + issue.message).join('; ');
    throw new Error(`Invalid company details in src/lib/server/company.ts: ${problems}`);
  }
  const details = parsed.data;
  return { details, missing: (Object.keys(details) as (keyof CompanyDetails)[]).filter(key => details[key] === null) };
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
