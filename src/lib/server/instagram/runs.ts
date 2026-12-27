import { and, eq, inArray, sql } from 'drizzle-orm';
import { checkCompanies, type CheckedCompany } from '../ai/companies.js';
import type { Queryable } from '../db/client.js';
import { businesses, workspaceBusinesses } from '../db/schema.js';
import { checkerOf, counted, keepResults, runPayload, type ResultsContext } from '../map/results.js';
import { give, inRun, newest, storeBusinesses, type Run } from '../map/runs.js';
import type { InstagramCompany } from './profiles.js';
import { findCompanies } from './search.js';

/** The companies a workspace does not have yet, so none on its list is checked again. Those Claude turned down are not kept, so a later run checks them again. */
async function notYetOf({ context: { db }, search: { workspaceId } }: Run, companies: readonly InstagramCompany[]): Promise<InstagramCompany[]> {
  const handles = companies.map(({ handle }) => handle);
  const has = await db
    .select({ handle: businesses.sourceId })
    .from(workspaceBusinesses)
    .innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId))
    .where(and(eq(workspaceBusinesses.workspaceId, workspaceId), eq(businesses.source, 'instagram'), inArray(businesses.sourceId, handles)));
  const known = new Set(has.map(({ handle }) => handle));
  return companies.filter(({ handle }) => !known.has(handle));
}

/** What a search found of an account replaces what was known, except where it shows less: no name, contact or town. */
const FULLER = {
  ...newest(['fetchedAt']),
  name: sql`case when excluded.name = excluded.source_id then ${businesses.name} else excluded.name end`,
  phone: sql`coalesce(excluded.phone, ${businesses.phone})`,
  email: sql`coalesce(excluded.email, ${businesses.email})`,
  city: sql`coalesce(excluded.city, ${businesses.city})`
};

/** Stores companies, those without a name by their username, and returns their ids. */
const store = (tx: Queryable, found: readonly CheckedCompany<InstagramCompany>[], fetchedAt: Date) =>
  storeBusinesses(tx, found.map(({ company: { handle, name, phone, email }, city }) => ({ source: 'instagram', sourceId: handle, name: name ?? handle, phone, email, city, websiteKind: 'none', reviews: 0, closed: false, fetchedAt })), FULLER);

/**
 * Runs a search of Instagram: finds the accounts Google shows for its words, has Claude check those the workspace does not
 * have, and puts the companies on its list. The credits are charged with that, so a run that fails takes none, and a page whose results cannot be used is never charged, but both count as usage. Throws, after ending the run, when it fails.
 */
export async function runInstagramSearch(context: ResultsContext, job: unknown): Promise<void> {
  const { logger, clock, signal, endpoint, patience } = context;
  await inRun(context, runPayload.parse(job), async ({ apiKey, ...run }) => {
    const { workspaceId, kind, place, words, country } = run.search;
    const { companies, ...read } = await counted(run, () => findCompanies({ logger, endpoint, apiKey, signal, ...patience }, { words: [kind, ...words!], place, country: country! }));
    const claude = await checkerOf(context, workspaceId);
    const checked = await checkCompanies(claude, logger, signal, { kind, place, companies: await notYetOf(run, companies) });
    await keepResults(context, run, read, async step => give(step, run, await store(step, checked, clock())));
  });
}
