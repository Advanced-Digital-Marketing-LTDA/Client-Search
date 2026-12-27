import { and, desc, eq, gte, inArray, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { WebsiteState } from '../../map.js';
import type { View } from '../browser/photo.js';
import type { Queryable } from '../db/client.js';
import { businesses, websites, workspaceBusinesses } from '../db/schema.js';
import { listed, listFields, mapUrlOf } from './leads.js';

/** The states of a website that is as good as none, and those that say nothing of it. */
const GONE: WebsiteState[] = ['lost', 'elsewhere', 'down'];
const UNSURE: WebsiteState[] = ['blocked', 'unreached'];

/** What the address of the list may ask for: websites that are `bad`, which are those of at least a score and those that are `gone`; the ones that could not be checked; or `all` that were; one search; one status; and only businesses with a phone. */
export const websiteQuery = z.object({
  found: z.enum(['bad', 'gone', 'unsure', 'all']).default('bad'),
  ...listFields,
  score: z.coerce.number().int().min(0).max(100).default(50),
  phone: z.enum(['', '1']).default('')
});
export type WebsiteQuery = z.infer<typeof websiteQuery>;

/** Which websites are bad, given the lowest score that is. */
export const isBad = (score: number): SQL | undefined => or(gte(websites.score, score), inArray(websites.state, GONE));

const FOUND: Record<WebsiteQuery['found'], (score: number) => SQL | undefined> = {
  bad: isBad,
  gone: () => inArray(websites.state, GONE),
  unsure: () => inArray(websites.state, UNSURE),
  all: () => isNotNull(websites.id)
};

/** A page of the businesses a workspace has whose website was checked, the worst websites first, and how many there are in all. */
export async function websiteLeadsOf(db: Queryable, logger: Logger, workspaceId: string, query: WebsiteQuery) {
  const { found, status, search, score, phone: withPhone, page } = query;
  const where = [FOUND[found](score), withPhone === '' ? undefined : isNotNull(businesses.phone)];
  const { rows, ...counted } = await listed(db, { workspaceId, status, search }, { where, orderBy: [sql`${websites.score} desc nulls first`, desc(businesses.reviews)], page });
  logger.debug({ workspaceId, query, shown: rows.length, total: counted.total }, 'Checked websites listed');
  const leads = rows.map(({ business: { id, source, sourceId, name, category, address, phone, website, rating, reviews }, listedAt: _, ...lead }) => ({ id, name, category, address, phone, website, rating, reviews, ...lead, mapUrl: source === 'google' ? mapUrlOf(name, sourceId) : null }));
  return { leads, ...counted };
}

/** A picture of a checked website, or null when it has none or no business of the workspace's has that website. */
export async function pictureOf(db: Queryable, logger: Logger, { workspaceId, websiteId }: { workspaceId: string; websiteId: string }, view: View): Promise<Buffer | null> {
  const [row] = await db
    .select({ picture: websites[view] })
    .from(websites)
    .innerJoin(businesses, eq(businesses.homepage, websites.homepage))
    .innerJoin(workspaceBusinesses, and(eq(workspaceBusinesses.businessId, businesses.id), eq(workspaceBusinesses.workspaceId, workspaceId)))
    .where(eq(websites.id, websiteId))
    .limit(1);
  const picture = row?.picture ?? null;
  if (picture === null) logger.warn({ workspaceId, websiteId, view }, 'Picture not shown: the workspace has no such website');
  else logger.debug({ workspaceId, websiteId, view }, 'Picture of a website shown');
  return picture;
}
