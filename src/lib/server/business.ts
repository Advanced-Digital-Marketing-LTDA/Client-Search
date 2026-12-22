import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Queryable } from './db/client.js';
import { businessProfiles } from './db/schema.js';

/** The most links to past work a profile holds. */
export const PORTFOLIO_LIMIT = 10;

const required = (message: string, most: number) => z.string().trim().min(1, message).max(most, `Use ${most} characters or fewer.`);
/** A line that may be left out. */
const optional = z
  .string()
  .trim()
  .max(200, 'Use 200 characters or fewer.')
  .transform(text => (text === '' ? null : text));

/** Whether the text is one web address with a host a browser can open. */
function isLink(text: string): boolean {
  // The parser takes a space, so two links on one line would pass as one.
  const url = /\s/.test(text) ? null : URL.parse(text);
  return url !== null && ['http:', 'https:'].includes(url.protocol) && url.username === '' && url.password === '' && url.hostname.includes('.');
}

const portfolio = z
  .string()
  .transform(text => [...new Set(text.split(/\r?\n/).map(line => line.trim()).filter(line => line !== ''))])
  .pipe(z.array(z.string().max(500, 'Use 500 characters or fewer for each link.').refine(isLink, 'Write each link in full on its own line, such as https://example.com/work.')).max(PORTFOLIO_LIMIT, `Add ${PORTFOLIO_LIMIT} links or fewer.`));

/** What a business profile's form must hold. */
export const businessForm = z.object({
  industry: required('Name your industry.', 100),
  services: required('Say what services you offer.', 500),
  rates: optional,
  area: optional,
  portfolio
});
/** What a workspace says of its business, which Claude drafts, scores and replies by. */
export type Business = z.infer<typeof businessForm>;

/** The workspace's business profile, or null before it has one. */
export async function businessOf(db: Queryable, logger: Logger, workspaceId: string): Promise<Business | null> {
  const { industry, services, rates, area, portfolio } = businessProfiles;
  const [row] = await db.select({ industry, services, rates, area, portfolio }).from(businessProfiles).where(eq(businessProfiles.workspaceId, workspaceId));
  logger.debug({ workspaceId, found: row !== undefined }, 'Business profile read');
  return row ?? null;
}

/** Saves the workspace's business profile in place of the one it had. The logs never hold what it says. */
export async function saveBusiness(db: Queryable, logger: Logger, workspaceId: string, business: Business, now: Date): Promise<void> {
  const values = { ...business, updatedAt: now };
  await db.insert(businessProfiles).values({ workspaceId, ...values }).onConflictDoUpdate({ target: businessProfiles.workspaceId, set: values });
  logger.debug({ workspaceId, links: business.portfolio.length }, 'Business profile saved');
}

/** Deletes the workspace's business profile. False when it had none. */
export async function deleteBusiness(db: Queryable, logger: Logger, workspaceId: string): Promise<boolean> {
  const deleted = await db.delete(businessProfiles).where(eq(businessProfiles.workspaceId, workspaceId)).returning({ workspaceId: businessProfiles.workspaceId });
  logger.debug({ workspaceId, deleted: deleted.length }, 'Business profile deleted');
  return deleted.length > 0;
}
