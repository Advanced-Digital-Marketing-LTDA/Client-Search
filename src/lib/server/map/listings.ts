import { and, desc, eq, gte, inArray, isNotNull, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { LISTING_DAYS } from '../../map.js';
import type { Queryable } from '../db/client.js';
import { businesses, workspaceBusinesses } from '../db/schema.js';
import { DAY_MS } from '../search/window.js';
import { listed, listFields, mapUrlOf } from './leads.js';
import { isBad } from './website-leads.js';

/** The lowest score of a bad website here, as the list of bad websites has it at first. */
const BAD_SCORE = 50;

/** What the address of the list may ask for: how many days back it goes, or all the way; what the business has on the web; one search; one status; and only businesses with a phone. */
export const listingQuery = z.object({
  days: z.enum(LISTING_DAYS).default('30'),
  website: z.enum(['any', 'without', 'bad']).default('any'),
  ...listFields,
  phone: z.enum(['', '1']).default('')
});
export type ListingQuery = z.infer<typeof listingQuery>;

const HAS: Record<ListingQuery['website'], SQL | undefined> = {
  any: undefined,
  without: inArray(businesses.websiteKind, ['none', 'page']),
  bad: and(eq(businesses.websiteKind, 'own'), isBad(BAD_SCORE))
};

/** A page of the businesses a workspace's watched searches found new on the map, the newest first, and how many there are in all. */
export async function listingsOf(db: Queryable, logger: Logger, { workspaceId, now }: { workspaceId: string; now: Date }, query: ListingQuery) {
  const { days, website: wanted, status, search, phone: withPhone, page } = query;
  const since = days === '' ? isNotNull(workspaceBusinesses.listedAt) : gte(workspaceBusinesses.listedAt, new Date(now.getTime() - Number(days) * DAY_MS));
  const { rows, ...counted } = await listed(db, { workspaceId, source: 'google', status, search }, { where: [since, HAS[wanted], withPhone === '' ? undefined : isNotNull(businesses.phone)], orderBy: [desc(workspaceBusinesses.listedAt)], page });
  logger.debug({ workspaceId, query, shown: rows.length, total: counted.total }, 'New listings listed');
  const leads = rows.map(({ business: { id, name, category, address, phone, website, websiteKind, rating, reviews, opening, sourceId }, ...lead }) => ({ id, name, category, address, phone, website, websiteKind, rating, reviews, opening, ...lead, mapUrl: mapUrlOf(name, sourceId) }));
  return { leads, ...counted };
}
