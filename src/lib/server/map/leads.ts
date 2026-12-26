import { and, count, desc, eq, gte, inArray, isNotNull, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { LEAD_STATUSES, WEBSITE_KINDS, type LeadStatus } from '../../map.js';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { businesses, mapSearches, workspaceBusinesses } from '../db/schema.js';

/** How many businesses a page of the list shows. */
export const LEADS_SHOWN = 50;

/** What the address of the list may ask for: businesses `without` a website of their own, or one kind alone; one search; one status; the fewest reviews; and only those with a phone. */
export const leadQuery = z.object({
  website: z.enum(['without', ...WEBSITE_KINDS]).default('without'),
  status: z.enum(LEAD_STATUSES).default('new'),
  search: z.union([z.literal(''), z.uuid()]).default(''),
  reviews: z.coerce.number().int().min(0).max(1_000_000).default(0),
  phone: z.enum(['', '1']).default(''),
  page: z.coerce.number().int().min(1).max(10_000).default(1)
});
export type LeadQuery = z.infer<typeof leadQuery>;

/** What the button that marks a business must send. */
export const markForm = z.object({ business: z.uuid('Pick a business from the list.'), status: z.enum(LEAD_STATUSES, 'Pick where you stand with it.') });

/** What a map search is called. */
export const searchName = ({ kind, place }: { kind: string; place: string }): string => `${kind} in ${place}`;

/** Where Google Maps shows a business. */
function mapUrlOf(name: string, placeId: string): string {
  const url = new URL('https://www.google.com/maps/search/?api=1');
  url.searchParams.set('query', name);
  url.searchParams.set('query_place_id', placeId);
  return url.href;
}

const narrowed = (workspaceId: string, { website, status, search, reviews, phone }: LeadQuery): SQL | undefined =>
  and(
    eq(workspaceBusinesses.workspaceId, workspaceId),
    eq(businesses.closed, false),
    eq(workspaceBusinesses.status, status),
    website === 'without' ? inArray(businesses.websiteKind, ['none', 'page']) : eq(businesses.websiteKind, website),
    search === '' ? undefined : eq(workspaceBusinesses.searchId, search),
    phone === '' ? undefined : isNotNull(businesses.phone),
    gte(businesses.reviews, reviews)
  );

/** A page of the open businesses a workspace has, those with the most reviews first, and how many there are in all. */
export async function leadsOf(db: Queryable, logger: Logger, workspaceId: string, query: LeadQuery) {
  const where = narrowed(workspaceId, query);
  const { id, name, category, address, phone, website, websiteKind, rating, reviews, source, sourceId } = businesses;
  const rows = await db
    .select({ id, name, category, address, phone, website, websiteKind, rating, reviews, source, sourceId, status: workspaceBusinesses.status, kind: mapSearches.kind, place: mapSearches.place })
    .from(workspaceBusinesses)
    .innerJoin(businesses, eq(id, workspaceBusinesses.businessId))
    .leftJoin(mapSearches, and(eq(mapSearches.id, workspaceBusinesses.searchId), eq(mapSearches.workspaceId, workspaceBusinesses.workspaceId)))
    .where(where)
    .orderBy(desc(reviews), id)
    .limit(LEADS_SHOWN)
    .offset((query.page - 1) * LEADS_SHOWN);
  const { total } = single(await db.select({ total: count() }).from(workspaceBusinesses).innerJoin(businesses, eq(id, workspaceBusinesses.businessId)).where(where));
  logger.debug({ workspaceId, query, shown: rows.length, total }, 'Businesses listed');
  const leads = rows.map(({ source: from, sourceId: at, kind, place, ...lead }) => ({ ...lead, search: kind !== null && place !== null ? searchName({ kind, place }) : null, mapUrl: from === 'google' ? mapUrlOf(lead.name, at) : null }));
  return { leads, total, more: query.page * LEADS_SHOWN < total };
}

/** Sets where a workspace stands with a business. Returns whether it has it. */
export async function markLead(db: Queryable, logger: Logger, { workspaceId, businessId }: { workspaceId: string; businessId: string }, status: LeadStatus): Promise<boolean> {
  const marked = (await db.update(workspaceBusinesses).set({ status }).where(and(eq(workspaceBusinesses.workspaceId, workspaceId), eq(workspaceBusinesses.businessId, businessId))).returning({ id: workspaceBusinesses.businessId })).length > 0;
  if (marked) logger.debug({ workspaceId, businessId, status }, 'Business marked');
  else logger.warn({ workspaceId, businessId, status }, 'Business not marked: the workspace does not have it');
  return marked;
}
