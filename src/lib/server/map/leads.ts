import { and, asc, count, desc, eq, gte, inArray, isNotNull, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { LEAD_STATUSES, WEBSITE_KINDS, type SearchSource, type LeadStatus } from '../../map.js';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { businesses, mapSearches, websites, workspaceBusinesses } from '../db/schema.js';

/** How many businesses a page of the list shows. */
export const LEADS_SHOWN = 50;

/** What the address of every list may ask for: one status, one search and a page. */
export const listFields = {
  status: z.enum(LEAD_STATUSES).default('new'),
  search: z.union([z.literal(''), z.uuid()]).default(''),
  page: z.coerce.number().int().min(1).max(10_000).default(1)
};

/** What the address of the list may ask for: businesses `without` a website of their own, or one kind alone; one search; one status; the fewest reviews; and only those with a phone. */
export const leadQuery = z.object({
  website: z.enum(['without', ...WEBSITE_KINDS]).default('without'),
  ...listFields,
  reviews: z.coerce.number().int().min(0).max(1_000_000).default(0),
  phone: z.enum(['', '1']).default('')
});
export type LeadQuery = z.infer<typeof leadQuery>;

/** What the button that marks a business must send. */
export const markForm = z.object({ business: z.uuid('Pick a business from the list.'), status: z.enum(LEAD_STATUSES, 'Pick where you stand with it.') });

/** What a map search is called. */
export const searchName = ({ kind, place }: { kind: string; place: string }): string => `${kind} in ${place}`;

/** Where Google Maps shows a business. */
export function mapUrlOf(name: string, placeId: string): string {
  const url = new URL('https://www.google.com/maps/search/?api=1');
  url.searchParams.set('query', name);
  url.searchParams.set('query_place_id', placeId);
  return url.href;
}

/** A page of a workspace's list: which businesses, in what order, and which page of them. */
interface Page {
  where: (SQL | undefined)[];
  orderBy: SQL[];
  page: number;
}

/** A page of the open businesses a workspace has, from one source when given, with what a check found of the website of each, and how many there are in all. */
export async function listed(db: Queryable, { workspaceId, source, status, search }: { workspaceId: string; source?: SearchSource; status: LeadStatus; search: string }, { where, orderBy, page }: Page) {
  const wanted = and(eq(workspaceBusinesses.workspaceId, workspaceId), source && eq(businesses.source, source), eq(businesses.closed, false), eq(workspaceBusinesses.status, status), search === '' ? undefined : eq(workspaceBusinesses.searchId, search), ...where);
  const { id, state, score, reasons, checkedAt } = websites;
  const rows = await db
    .select({ business: businesses, listedAt: workspaceBusinesses.listedAt, check: { id, state, score, reasons, checkedAt }, kind: mapSearches.kind, place: mapSearches.place })
    .from(workspaceBusinesses)
    .innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId))
    .leftJoin(websites, eq(websites.homepage, businesses.homepage))
    .leftJoin(mapSearches, and(eq(mapSearches.id, workspaceBusinesses.searchId), eq(mapSearches.workspaceId, workspaceBusinesses.workspaceId)))
    .where(wanted)
    .orderBy(...orderBy, asc(businesses.id))
    .limit(LEADS_SHOWN)
    .offset((page - 1) * LEADS_SHOWN);
  const { total } = single(await db.select({ total: count() }).from(workspaceBusinesses).innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId)).leftJoin(websites, eq(websites.homepage, businesses.homepage)).where(wanted));
  return { rows: rows.map(({ business, listedAt, check, kind, place }) => ({ business, listedAt, check, status, search: kind !== null && place !== null ? searchName({ kind, place }) : null })), total, more: page * LEADS_SHOWN < total };
}

/** A page of the open businesses on Google Maps a workspace has, those with the most reviews first, and how many there are in all. */
export async function leadsOf(db: Queryable, logger: Logger, workspaceId: string, query: LeadQuery) {
  const { website: wanted, status, search, reviews: fewest, phone: withPhone, page } = query;
  const where = [wanted === 'without' ? inArray(businesses.websiteKind, ['none', 'page']) : eq(businesses.websiteKind, wanted), withPhone === '' ? undefined : isNotNull(businesses.phone), gte(businesses.reviews, fewest)];
  const { rows, ...counted } = await listed(db, { workspaceId, source: 'google', status, search }, { where, orderBy: [desc(businesses.reviews)], page });
  logger.debug({ workspaceId, query, shown: rows.length, total: counted.total }, 'Businesses listed');
  const leads = rows.map(({ business: { id, name, category, address, phone, website, websiteKind, rating, reviews, sourceId }, listedAt: _, ...lead }) => ({ id, name, category, address, phone, website, websiteKind, rating, reviews, ...lead, mapUrl: mapUrlOf(name, sourceId) }));
  return { leads, ...counted };
}

/** Sets where a workspace stands with a business. Returns whether it has it. */
export async function markLead(db: Queryable, logger: Logger, { workspaceId, businessId }: { workspaceId: string; businessId: string }, status: LeadStatus): Promise<boolean> {
  const marked = (await db.update(workspaceBusinesses).set({ status }).where(and(eq(workspaceBusinesses.workspaceId, workspaceId), eq(workspaceBusinesses.businessId, businessId))).returning({ id: workspaceBusinesses.businessId })).length > 0;
  if (marked) logger.debug({ workspaceId, businessId, status }, 'Business marked');
  else logger.warn({ workspaceId, businessId, status }, 'Business not marked: the workspace does not have it');
  return marked;
}
