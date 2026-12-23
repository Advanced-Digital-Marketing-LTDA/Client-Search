import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { queries, searches, searchQueries, workspaces } from '../db/schema.js';
import { providerKeyStatus, type KeySettings } from '../providers/keys.js';
import { keySourceFor, PROVIDERS, type ProviderId } from '../providers/registry.js';
import type { SearchProviderId } from '../search/adapter.js';
import { ADAPTERS, queryFields, unsearchedSites } from '../search/run.js';
import { SITE_IDS, SITES, type SiteId } from '../search/sites.js';
import { holdsWord } from '../sources/text.js';
import { FREE_SOURCES, FREQUENCIES, freeQueryPlan, LIVE_SOURCE, LOOK_BACKS, nextSlot, queryHash, queryPlan, type QueryPlan } from './plan.js';

const providerIds = Object.keys(ADAPTERS) as [SearchProviderId, ...SearchProviderId[]];

const route = z
  .object({ provider: z.enum(providerIds), sites: z.array(z.enum(SITE_IDS as [SiteId, ...SiteId[]])).min(1) })
  .refine(value => new Set(value.sites).size === value.sites.length, { message: 'names a site twice', path: ['sites'] })
  .superRefine((value, context) => {
    const unsearched = unsearchedSites(value.provider, value.sites);
    if (unsearched.length > 0) context.addIssue({ code: 'custom', path: ['sites'], message: `${PROVIDERS[value.provider].name} does not search ${unsearched.map(site => SITES[site].name).join(', ')}` });
  });

/** The longest offer a search may give, in characters. */
export const OFFER_LIMIT = 500;
/** What a search is for, as its user writes it. */
export const offer = z.string().trim().min(1).max(OFFER_LIMIT);
/** The most buyer phrases a search may have. */
export const MOST_PHRASES = 20;
// The free sources match a post by the phrase's words, so a phrase of signs alone would match every post.
export const buyerPhrase = queryFields.text.refine(holdsWord, { message: 'must hold a word' });

/** A search as a workspace saves it: what it is for, at least one buyer phrase, and at least one provider with the sites it searches there. */
export const newSearch = z
  .object({
    name: z.string().trim().min(1).max(100),
    offer,
    phrases: z.array(buyerPhrase).min(1).max(MOST_PHRASES),
    exclusions: queryFields.exclusions,
    routes: z.array(route).min(1).max(10),
    lookBack: z.enum(LOOK_BACKS),
    frequency: z.enum(FREQUENCIES)
  })
  .refine(value => new Set(value.routes.map(each => each.provider)).size === value.routes.length, { message: 'names a provider twice', path: ['routes'] });
export type NewSearch = z.input<typeof newSearch>;

/**
 * Saves a search and links it to a query for each of its buyer phrases on each of its providers and each free source,
 * sharing a query another search on the app's keys, or any search on a free source, already runs. Its links' first
 * runs look back over its look-back; the worker makes them. Bluesky is read live, so its links have no first run. The caller has checked that the user may change this workspace. Throws, after logging, when the search is not
 * valid, or when a provider it uses, or Claude, which scores its finds, has no key this workspace can use.
 */
export async function saveSearch(db: Database, logger: Logger, keys: KeySettings, workspaceId: string, input: NewSearch, now: Date): Promise<string> {
  const parsed = newSearch.safeParse(input);
  if (!parsed.success) {
    const reason = z.prettifyError(parsed.error);
    logger.warn({ workspaceId, reason }, 'Search refused');
    throw new Error(`Search for workspace ${workspaceId} refused: ${reason}`);
  }
  const search = parsed.data;
  return db.transaction(async tx => {
    const [workspace] = await tx.select({ lifetimeAt: workspaces.lifetimeAt }).from(workspaces).where(eq(workspaces.id, workspaceId));
    if (!workspace) {
      logger.warn({ workspaceId }, 'Search refused: no such workspace');
      throw new Error(`Search refused: workspace ${workspaceId} does not exist`);
    }
    const status = await providerKeyStatus(tx, logger, keys, workspaceId);
    const needed: ProviderId[] = [...search.routes.map(each => each.provider), 'anthropic'];
    const keyless = needed.filter(provider => !status.find(key => key.provider === provider)?.on).map(provider => PROVIDERS[provider].name);
    if (keyless.length > 0) {
      logger.warn({ workspaceId, keyless }, 'Search refused: a provider has no key');
      throw new Error(`Search for workspace ${workspaceId} refused: no key is there for ${keyless.join(', ')}`);
    }
    const [saved] = await tx.insert(searches).values({ workspaceId, ...search }).returning({ id: searches.id });
    if (!saved) throw new Error('insert returned no search');
    const hashes = new Set<string>();
    const link = async (plan: QueryPlan, owner: string | null) => {
      const hash = queryHash(plan, owner);
      hashes.add(hash);
      await tx
        .insert(queries)
        .values({ hash, workspaceId: owner, ...plan, coveredUntil: now, nextRunAt: nextSlot(now, plan.frequency) })
        .onConflictDoNothing({ target: queries.hash });
      const [query] = await tx.select({ id: queries.id }).from(queries).where(eq(queries.hash, hash));
      if (!query) throw new Error(`query ${hash} is missing after its insert`);
      const backfilledAt = plan.provider === LIVE_SOURCE ? now : null;
      await tx.insert(searchQueries).values({ searchId: saved.id, queryId: query.id, joinedAt: now, backfilledAt }).onConflictDoNothing();
    };
    for (const phrase of search.phrases) {
      for (const each of search.routes) await link(queryPlan(phrase, search.exclusions, each, search.frequency), keySourceFor(keys.mode, workspace.lifetimeAt !== null, each.provider) === 'app' ? null : workspaceId);
      for (const source of FREE_SOURCES) await link(freeQueryPlan(phrase, search.exclusions, source), null);
    }
    logger.debug({ workspaceId, searchId: saved.id, phrases: search.phrases.length, providers: search.routes.length, queries: hashes.size }, 'Search saved');
    return saved.id;
  });
}
