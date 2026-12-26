import { desc, isNotNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { addressOf } from '../../address.js';
import type { Queryable } from '../db/client.js';
import { businesses, workspaceBusinesses } from '../db/schema.js';
import { listed, listFields } from '../map/leads.js';

/** What the address of the list may ask for: one status, one search, and only companies with a phone number or an email address. */
export const companyQuery = z.object({ ...listFields, contact: z.enum(['', 'phone', 'email']).default('') });
export type CompanyQuery = z.infer<typeof companyQuery>;

/** An account's page on Instagram. */
const profileOf = (handle: string) => new URL(addressOf([handle, '']), 'https://www.instagram.com').href;

/** A page of the companies on Instagram a workspace has, the newest first, and how many there are in all. */
export async function companiesOf(db: Queryable, logger: Logger, workspaceId: string, query: CompanyQuery) {
  const { status, search, contact, page } = query;
  const where = contact === '' ? [] : [isNotNull(businesses[contact])];
  const { rows, ...counted } = await listed(db, { workspaceId, source: 'instagram', status, search }, { where, orderBy: [desc(workspaceBusinesses.createdAt)], page });
  logger.debug({ workspaceId, query, shown: rows.length, total: counted.total }, 'Instagram companies listed');
  const leads = rows.map(({ business: { id, name, sourceId: handle, city, phone, email }, ...lead }) => ({ id, name, handle, city, phone, email, ...lead, profileUrl: profileOf(handle) }));
  return { leads, ...counted };
}
