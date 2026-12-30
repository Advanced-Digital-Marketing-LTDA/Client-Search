import { and, eq, inArray } from 'drizzle-orm';
import { countryName } from '../../countries.js';
import { checkOpenings, type Opening } from '../ai/openings.js';
import type { Queryable } from '../db/client.js';
import { openings } from '../db/schema.js';
import { checkerOf, counted, keepResults, runPayload, type ResultsContext } from '../map/results.js';
import { inRun, type Run } from '../map/runs.js';
import { DAY_MS } from '../search/window.js';
import { findAds, type FoundAd } from './search.js';

/** Marks the openings a workspace has among these ads as seen now, and returns their keys. */
async function seenAgain(db: Queryable, workspaceId: string, ads: readonly FoundAd[], seenAt: Date): Promise<Set<string>> {
  const keys = ads.map(({ key }) => key);
  const seen = await db.update(openings).set({ seenAt }).where(and(eq(openings.workspaceId, workspaceId), inArray(openings.key, keys))).returning({ key: openings.key });
  return new Set(seen.map(({ key }) => key));
}

/** Puts openings on a workspace's list, and returns how many it did not have. */
async function store(tx: Queryable, { search: { id: searchId, workspaceId } }: Run, found: readonly Opening[], now: Date): Promise<number> {
  if (found.length === 0) return 0;
  const rows = found.map(({ key, title, company, location, url, board, hires, business, pay, summary, daysAgo }) => ({ workspaceId, searchId, key, title, company, location, url, board, hires, business, pay, summary, postedAt: daysAgo === null ? null : new Date(now.getTime() - daysAgo * DAY_MS), createdAt: now, seenAt: now }));
  return (await tx.insert(openings).values(rows).onConflictDoNothing().returning({ id: openings.id })).length;
}

/**
 * Runs a search for job openings: reads the ads Google Jobs shows for its searches, has Claude check those the workspace does
 * not have, and puts the remote openings for freelancers and agencies on its list. The credits are charged with that, so a
 * run that fails takes none, but its pages count as usage. Ads Claude turned down are not kept, so a later run checks them again. Throws, after ending the run, when it fails.
 */
export async function runOpeningsSearch(context: ResultsContext, job: unknown): Promise<void> {
  const { db, logger, clock, signal, endpoint, patience } = context;
  await inRun(context, runPayload.parse(job), async ({ apiKey, ...run }) => {
    const { workspaceId, kind: service, words, country, businessTypes } = run.search;
    const { ads, ...read } = await counted(run, () => findAds({ logger, endpoint, apiKey, signal, ...patience }, { searches: words!, country: country! }));
    const known = await seenAgain(db, workspaceId, ads, clock());
    const claude = await checkerOf(context, workspaceId);
    const found = await checkOpenings(claude, logger, signal, { service, businessTypes: businessTypes!, country: countryName(country!), ads: ads.filter(({ key }) => !known.has(key)) });
    await keepResults(context, run, read, step => store(step, run, found, clock()));
  });
}
