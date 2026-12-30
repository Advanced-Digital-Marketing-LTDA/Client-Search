import { and, asc, arrayContains, count, desc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { countryName } from '../../countries.js';
import { HIRES, type LeadStatus } from '../../map.js';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { mapSearches, openings } from '../db/schema.js';
import { LEADS_SHOWN, listFields, searchName } from '../map/leads.js';

/** What the address of the list may ask for: one status, one search, and only openings for freelancers, contractors or agencies. */
export const openingQuery = z.object({ ...listFields, hires: z.enum(['', ...HIRES]).default('') });
export type OpeningQuery = z.infer<typeof openingQuery>;

/** A page of the job openings a workspace has, the last found first, and how many there are in all. */
export async function openingsOf(db: Queryable, logger: Logger, workspaceId: string, query: OpeningQuery) {
  const { status, search, hires: wanted, page } = query;
  const where = and(eq(openings.workspaceId, workspaceId), eq(openings.status, status), search === '' ? undefined : eq(openings.searchId, search), wanted === '' ? undefined : arrayContains(openings.hires, [wanted]));
  const { id, title, company, location, url, board, hires, business, pay, summary, postedAt } = openings;
  const rows = await db
    .select({ id, title, company, location, url, board, hires, business, pay, summary, postedAt, status: openings.status, kind: mapSearches.kind, country: mapSearches.country })
    .from(openings)
    .leftJoin(mapSearches, eq(mapSearches.id, openings.searchId))
    .where(where)
    .orderBy(desc(openings.createdAt), asc(id))
    .limit(LEADS_SHOWN)
    .offset((page - 1) * LEADS_SHOWN);
  const { total } = single(await db.select({ total: count() }).from(openings).where(where));
  logger.debug({ workspaceId, query, shown: rows.length, total }, 'Job openings listed');
  const leads = rows.map(({ kind, country, ...opening }) => ({ ...opening, name: `${opening.title}, ${opening.company}`, search: kind !== null && country !== null ? searchName({ kind, place: countryName(country) }) : null }));
  return { leads, total, more: page * LEADS_SHOWN < total };
}

/** Sets where a workspace stands with a job opening. Returns whether it has it. */
export async function markOpening(db: Queryable, logger: Logger, { workspaceId, businessId: openingId }: { workspaceId: string; businessId: string }, status: LeadStatus): Promise<boolean> {
  const marked = (await db.update(openings).set({ status }).where(and(eq(openings.workspaceId, workspaceId), eq(openings.id, openingId))).returning({ id: openings.id })).length > 0;
  if (marked) logger.debug({ workspaceId, openingId, status }, 'Job opening marked');
  else logger.warn({ workspaceId, openingId, status }, 'Job opening not marked: the workspace does not have it');
  return marked;
}
