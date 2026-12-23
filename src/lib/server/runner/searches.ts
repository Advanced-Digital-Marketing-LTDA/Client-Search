import { and, asc, eq, notInArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { EXAMPLES_LIMIT, ratedExample } from '../ai/score.js';
import { emailSchedule } from '../alerts/schedule.js';
import { emailFields } from '../alerts/settings.js';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { DEFAULT_MIN_SCORE, queries, searches, searchQueries, workspaces } from '../db/schema.js';
import { providerKeyStatus, type KeySettings } from '../providers/keys.js';
import { keySourceFor, PROVIDERS, type ProviderId } from '../providers/registry.js';
import type { SearchProviderId } from '../search/adapter.js';
import { ADAPTERS, queryFields, unsearchedSites } from '../search/run.js';
import { SITE_IDS, SITES, type SiteId } from '../../search/sites.js';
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
    frequency: z.enum(FREQUENCIES),
    minScore: z.int().min(0).max(100).default(DEFAULT_MIN_SCORE),
    examples: z.array(ratedExample).max(EXAMPLES_LIMIT).default([]),
    /** When it emails its new finds, or null for never. */
    email: emailSchedule.nullable().default(null),
    /** Whether it notifies the owner's devices of its new finds. */
    notify: z.boolean().default(false)
  })
  .refine(value => new Set(value.routes.map(each => each.provider)).size === value.routes.length, { message: 'names a provider twice', path: ['routes'] });
export type NewSearch = z.input<typeof newSearch>;

/** A provider a search needs has no key the workspace can use. */
export class NoProviderKey extends Error {
  constructor(
    readonly workspaceId: string,
    /** The providers, by name. */
    readonly providers: readonly string[]
  ) {
    super(`Search for workspace ${workspaceId} refused: no key is there for ${providers.join(', ')}`);
  }
}

export type ValidSearch = z.output<typeof newSearch>;

export function validSearch(logger: Logger, workspaceId: string, input: NewSearch): ValidSearch {
  const parsed = newSearch.safeParse(input);
  if (parsed.success) return parsed.data;
  const reason = z.prettifyError(parsed.error);
  logger.warn({ workspaceId, reason }, 'Search refused');
  throw new Error(`Search for workspace ${workspaceId} refused: ${reason}`);
}

/** Checks that every provider a search uses, and Claude, which scores its finds, has a key its workspace can use. Returns whether the workspace is on the lifetime plan. */
export async function checkKeys(tx: Queryable, logger: Logger, keys: KeySettings, workspaceId: string, search: ValidSearch): Promise<boolean> {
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
    throw new NoProviderKey(workspaceId, keyless);
  }
  return workspace.lifetimeAt !== null;
}

/** Where the queries a search runs now left off, by what they ask where: one whose first run was not made yet is still where the query it replaced left off. */
async function leftOff(tx: Queryable, searchId: string): Promise<(plan: QueryPlan) => Date | undefined> {
  const coveredUntil = sql`case when ${searchQueries.backfilledAt} is null then least(${searchQueries.leftOffAt}, ${queries.coveredUntil}) else ${queries.coveredUntil} end`.mapWith(queries.coveredUntil);
  const linked = await tx.select({ provider: queries.provider, text: queries.text, coveredUntil }).from(searchQueries).innerJoin(queries, eq(queries.id, searchQueries.queryId)).where(eq(searchQueries.searchId, searchId));
  return plan => linked.find(query => query.provider === plan.provider && query.text === plan.text)?.coveredUntil;
}

/**
 * Links a search to a query for each of its buyer phrases on each of its providers and each free source, sharing a
 * query another search on the app's keys, or any search on a free source, already runs, and unlinks the queries it no
 * longer asks. A new link's first run looks back over the search's look-back, and from where the query it takes the
 * place of left off when that is earlier; one it already had goes on as it was. Bluesky is read live, so its links
 * have no first run. Returns how many queries it asks.
 */
async function linkQueries(tx: Queryable, keys: KeySettings, workspaceId: string, lifetime: boolean, searchId: string, search: ValidSearch, now: Date): Promise<number> {
  const asked = new Map<string, { plan: QueryPlan; owner: string | null }>();
  const ask = (plan: QueryPlan, owner: string | null) => asked.set(queryHash(plan, owner), { plan, owner });
  for (const phrase of search.phrases) {
    for (const each of search.routes) ask(queryPlan(phrase, search.exclusions, each, search.frequency), keySourceFor(keys.mode, lifetime, each.provider) === 'app' ? null : workspaceId);
    for (const source of FREE_SOURCES) ask(freeQueryPlan(phrase, search.exclusions, source), null);
  }
  const leftOffAt = await leftOff(tx, searchId);
  const queryIds: string[] = [];
  // In one order, so two searches saved at once wait for each other rather than deadlock.
  for (const [hash, { plan, owner }] of [...asked].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // The update changes nothing, but locks a query that is there already, so a dispatch cannot delete it as unused before its link is saved.
    const query = single(
      await tx
        .insert(queries)
        .values({ hash, workspaceId: owner, ...plan, coveredUntil: now, nextRunAt: nextSlot(now, plan.frequency) })
        .onConflictDoUpdate({ target: queries.hash, set: { hash } })
        .returning({ id: queries.id })
    );
    queryIds.push(query.id);
    await tx
      .insert(searchQueries)
      .values({ searchId, queryId: query.id, joinedAt: now, backfilledAt: plan.provider === LIVE_SOURCE ? now : null, leftOffAt: leftOffAt(plan) })
      .onConflictDoNothing();
  }
  await tx.delete(searchQueries).where(and(eq(searchQueries.searchId, searchId), notInArray(searchQueries.queryId, queryIds)));
  return queryIds.length;
}

/**
 * Saves a search and links it to its queries, whose first runs the worker makes. The caller has checked that the user
 * may change this workspace. Throws, after logging, when the search is not valid, and a NoProviderKey when a provider
 * it needs has no key.
 */
export async function saveSearch(db: Database, logger: Logger, keys: KeySettings, workspaceId: string, input: NewSearch, now: Date): Promise<string> {
  const search = validSearch(logger, workspaceId, input);
  const saved = await db.transaction(async tx => {
    const lifetime = await checkKeys(tx, logger, keys, workspaceId, search);
    const { email, notify, ...fields } = search;
    const { id } = single(await tx.insert(searches).values({ workspaceId, ...fields, ...emailFields(email, now), notifySince: notify ? now : null }).returning({ id: searches.id }));
    return { id, queries: await linkQueries(tx, keys, workspaceId, lifetime, id, search, now) };
  });
  logger.debug({ workspaceId, searchId: saved.id, phrases: search.phrases.length, providers: search.routes.length, queries: saved.queries }, 'Search saved');
  return saved.id;
}

const searchOf = (workspaceId: string, searchId: string) => and(eq(searches.id, searchId), eq(searches.workspaceId, workspaceId));

/** Logs whether a change reached the workspace's search, and returns it. */
function changed(logger: Logger, workspaceId: string, searchId: string, change: string, found: boolean): boolean {
  logger.debug({ workspaceId, searchId, change, found }, 'Search changed');
  return found;
}

/** Replaces a workspace's search with another, keeping what it found, its queries that stay the same and whether it or its emails are paused. Returns false when the workspace has no such search. Throws as `saveSearch` does. */
export async function updateSearch(db: Database, logger: Logger, keys: KeySettings, workspaceId: string, searchId: string, input: NewSearch, now: Date): Promise<boolean> {
  const search = validSearch(logger, workspaceId, input);
  const found = await db.transaction(async tx => {
    const { email, notify, ...fields } = search;
    // Emails that were on stay on from when they were turned on, and one that is due still comes, so no find that waits for it is late or lost.
    const { emailNextAt, ...emails } = emailFields(email, now);
    if (email !== null) Object.assign(emails, { emailSince: sql`coalesce(${searches.emailSince}, ${now})`, emailNextAt: sql`case when ${searches.emailNextAt} <= ${now} then ${searches.emailNextAt} else ${emailNextAt} end` });
    else Object.assign(emails, { emailNextAt });
    const notifySince = notify ? sql`coalesce(${searches.notifySince}, ${now})` : null;
    const updated = await tx.update(searches).set({ ...fields, ...emails, notifySince }).where(searchOf(workspaceId, searchId)).returning({ id: searches.id });
    if (updated.length > 0) await linkQueries(tx, keys, workspaceId, await checkKeys(tx, logger, keys, workspaceId, search), searchId, search, now);
    return updated.length > 0;
  });
  return changed(logger, workspaceId, searchId, 'replaced', found);
}

/** Pauses a workspace's search, or lets it run again. Returns false when the workspace has no such search. */
export async function pauseSearch(db: Queryable, logger: Logger, workspaceId: string, searchId: string, pausedAt: Date | null): Promise<boolean> {
  const updated = await db.update(searches).set({ pausedAt }).where(searchOf(workspaceId, searchId)).returning({ id: searches.id });
  return changed(logger, workspaceId, searchId, pausedAt === null ? 'resumed' : 'paused', updated.length > 0);
}

/** Deletes a workspace's search; what it found stays. Returns false when the workspace has no such search. */
export async function deleteSearch(db: Queryable, logger: Logger, workspaceId: string, searchId: string): Promise<boolean> {
  const deleted = await db.delete(searches).where(searchOf(workspaceId, searchId)).returning({ id: searches.id });
  return changed(logger, workspaceId, searchId, 'deleted', deleted.length > 0);
}

export type SavedSearch = Omit<typeof searches.$inferSelect, 'workspaceId'>;

/** A workspace's searches, in the order they were saved. */
export async function searchesOf(db: Queryable, logger: Logger, workspaceId: string): Promise<SavedSearch[]> {
  const rows = await db.select().from(searches).where(eq(searches.workspaceId, workspaceId)).orderBy(asc(searches.createdAt), asc(searches.id));
  logger.debug({ workspaceId, searches: rows.length }, 'Searches read');
  return rows;
}
