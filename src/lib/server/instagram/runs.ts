import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { checkCompanies, type CheckedCompany } from '../ai/companies.js';
import { claudeOf } from '../assistant.js';
import { lockCredits } from '../billing/credits.js';
import type { Queryable } from '../db/client.js';
import { businesses, workspaceBusinesses } from '../db/schema.js';
import { give, inRun, newest, record, storeBusinesses, type Run } from '../map/runs.js';
import { endRun, RESULTS_CREDITS, type MapContext, type RunId } from '../map/searches.js';
import { UnreadableKey } from '../providers/keys.js';
import type { InstagramCompany } from './profiles.js';
import { findCompanies, InstagramStopped, PAGE_TIMEOUT_MS, type CompaniesFound } from './search.js';

export interface InstagramContext extends MapContext {
  /** Where PrismCrawl and Claude are called. */
  endpoint: string;
  claude: string;
  signal: AbortSignal;
  /** How long a page that failed is left before it is asked for again. */
  retryWaitMs: number;
}

const runPayload: z.ZodType<RunId> = z.object({ searchId: z.uuid(), runId: z.uuid() });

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

/** Finds the companies a run looks for, and counts the pages read as its usage, also when the search stops before its end. */
async function findCounted({ endpoint, signal, retryWaitMs, ...context }: InstagramContext, { apiKey, ...run }: Run & { apiKey: string }): Promise<CompaniesFound> {
  const { kind, place, words, country } = run.search;
  const count = (calls: number) => record(run, { paid: calls, pages: calls, credits: 0 }, async () => ({}));
  try {
    const found = await findCompanies({ logger: context.logger, endpoint, apiKey, signal, timeoutMs: PAGE_TIMEOUT_MS, retryWaitMs }, { words: [kind, ...words!], place, country: country! });
    await count(found.calls);
    return found;
  } catch (err) {
    if (err instanceof InstagramStopped) await count(err.calls);
    throw err;
  }
}

/**
 * Runs a search of Instagram: finds the accounts Google shows for its words, has Claude check those the workspace does not
 * have, and puts the companies on its list. The credits are charged with that, so a run that fails takes none, and a page whose results cannot be used is never charged, but both count as usage. Throws, after ending the run, when it fails.
 */
export async function runInstagramSearch(context: InstagramContext, job: unknown): Promise<void> {
  const { db, logger, clock, signal } = context;
  await inRun(context, runPayload.parse(job), async run => {
    const { workspaceId, kind, place } = run.search;
    const { companies, used, unread } = await findCounted(context, run);
    const claude = await claudeOf(context, workspaceId);
    if (claude === null) throw new UnreadableKey(`The Claude key of workspace ${workspaceId} was deleted while its search ran`);
    const checked = await checkCompanies(claude.reading, logger, signal, { kind, place, companies: await notYetOf(run, companies) });
    // In one go, so a run that fails has kept and taken nothing.
    await db.transaction(async tx => {
      await lockCredits(tx, workspaceId);
      await record({ ...run, context: { ...context, db: tx } }, { paid: 0, pages: 0, credits: used * RESULTS_CREDITS }, async step => ({ added: await give(step, run, await store(step, checked, clock())) }));
      await endRun({ db: tx, logger, now: clock() }, run.payload, unread === 0 ? 'done' : 'partial');
    });
  });
}
