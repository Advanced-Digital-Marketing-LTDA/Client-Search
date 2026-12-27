import { randomUUID } from 'node:crypto';
import type { Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { businesses, mapSearches, mapWatches, workspaceBusinesses } from '../db/schema.js';

/** A map search of a workspace that is not running. */
export const newMapSearch = async (db: Queryable, workspaceId: string, fields: Partial<typeof mapSearches.$inferInsert> = {}) => single(await db.insert(mapSearches).values({ workspaceId, source: 'google', kind: 'plumbers', place: 'Austin, TX', most: 100, ...fields }).returning());

/** A look that goes on and is never lost, so what other tests dispatch or sweep meanwhile leaves its watch alone. */
export const newLook = () => ({ lookId: randomUUID(), progressedAt: new Date('9999-01-01T00:00:00.000Z') });

/** A watch of a map search that has such a look going on. */
export const newWatch = async (db: Queryable, { id: searchId, workspaceId }: Pick<typeof mapSearches.$inferSelect, 'id' | 'workspaceId'>, fields: Partial<typeof mapWatches.$inferInsert> = {}) =>
  single(await db.insert(mapWatches).values({ searchId, workspaceId, most: 5, ...newLook(), ...fields }).returning());

/** An open business without a website or reviews, on no list. */
export const newBusiness = async (db: Queryable, fields: Partial<typeof businesses.$inferInsert> = {}) =>
  single(await db.insert(businesses).values({ source: 'google', sourceId: randomUUID(), name: 'Joe’s', websiteKind: 'none', reviews: 0, closed: false, fetchedAt: new Date(), ...fields }).returning());

/** Such a business on a workspace's list. */
export async function newLead(db: Queryable, workspaceId: string, fields: Partial<typeof businesses.$inferInsert> = {}, lead: Partial<typeof workspaceBusinesses.$inferInsert> = {}) {
  const business = await newBusiness(db, fields);
  await db.insert(workspaceBusinesses).values({ workspaceId, businessId: business.id, ...lead });
  return business;
}
