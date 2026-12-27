import { and, asc, eq, isNotNull, notExists, notInArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { EXAMPLES_LIMIT, ratedExample } from '../ai/score.js';
import { emailSchedule } from '../alerts/schedule.js';
import { emailFields } from '../alerts/settings.js';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { clients, DEFAULT_MIN_SCORE, queries, queryRuns, searches, searchQueries, workspaces } from '../db/schema.js';
import { providerKeyStatus, type KeySettings, type ProviderKeyStatus } from '../providers/keys.js';
import { keySourceFor, PROVIDERS, type DeploymentMode, type ProviderId } from '../providers/registry.js';
import type { SearchProviderId } from '../search/adapter.js';
import { ADAPTERS, queryFields, subredditNames, unsearchedSites } from '../search/run.js';
import { CURRENCIES, isUnit, MINIMUM_LIMITS } from '../../search/budgets.js';
import { LANGUAGES } from '../../search/languages.js';
import { CHARGE_KINDS, OFFER_KINDS } from '../../search/offers.js';
import { SITE_IDS, SITES, type SiteId } from '../../search/sites.js';
import { holdsWord } from '../sources/text.js';
import { chosenPace } from './pace.js';
import { canRotate, firstSince, FREE_SOURCES, FREQUENCIES, freeQueryPlan, LIVE_SOURCE, LOOK_BACKS, nextSlot, queryHash, queryPlan, type LookBack, type QueryPlan } from './plan.js';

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
const minimum = z.object({ amount: z.number().positive().max(MINIMUM_LIMITS.amount), currency: z.enum(CURRENCIES), unit: z.string().refine(isUnit, { message: 'is not a unit' }) });
/** The longest audience a search may give, in characters. */
export const AUDIENCE_LIMIT = 300;
/** The most pain points a search may give, and the longest one, in characters. */
export const PAIN_POINT_LIMITS = { points: 10, characters: 200 } as const;
// The builder shows one on each line, so one with a line break would come back as two.
export const painPoint = z.string().trim().min(1).max(PAIN_POINT_LIMITS.characters).refine(text => !/[\r\n]/.test(text), { message: 'holds a line break' });
/** What a search is for, as its user writes it, whether that is a service or a product, and whose posts count. */
export const aimedOffer = z.object({
  sells: z.enum(OFFER_KINDS),
  offer: z.string().trim().min(1).max(OFFER_LIMIT),
  audience: z.string().trim().min(1).max(AUDIENCE_LIMIT)
});
/** An offer with the problems it solves, how its user charges, the smallest budgets they take and the language of the posts to look for. */
export const soldOffer = aimedOffer.extend({
  language: z.enum(LANGUAGES),
  painPoints: z.array(painPoint).min(1).max(PAIN_POINT_LIMITS.points),
  charges: z.enum(CHARGE_KINDS),
  minBudgets: z
    .array(minimum)
    .max(MINIMUM_LIMITS.minimums)
    .refine(list => new Set(list.map(({ unit }) => unit)).size === list.length, { message: 'names a unit twice' })
    .default([])
});
/** The most buyer phrases a search may have. */
export const MOST_PHRASES = 20;
// The free sources match a post by the phrase's words, so a phrase of signs alone would match every post.
export const buyerPhrase = queryFields.text.refine(holdsWord, { message: 'must hold a word' });

/** A search as a workspace saves it: what it is for, at least one buyer phrase, and each provider with the sites it searches there. One with no provider has the free sources alone. */
export const newSearch = z
  .object({
    name: z.string().trim().min(1).max(100),
    ...soldOffer.shape,
    phrases: z.array(buyerPhrase).min(1).max(MOST_PHRASES),
    /** Whether each run asks the paid providers for one phrase, the next of the list, rather than for all of them. */
    rotates: z.boolean().default(false),
    exclusions: queryFields.exclusions,
    routes: z.array(route).max(10),
    subreddits: subredditNames,
    lookBack: z.enum(LOOK_BACKS),
    frequency: z.enum(FREQUENCIES),
    minScore: z.int().min(0).max(100).default(DEFAULT_MIN_SCORE),
    examples: z.array(ratedExample).max(EXAMPLES_LIMIT).default([]),
    /** When it emails its new finds, or null for never. */
    email: emailSchedule.nullable().default(null),
    /** Whether it notifies the owner's devices of its new finds. */
    notify: z.boolean().default(false),
    /** The client its finds are sales tasks for, which tells of them in its place, or null. */
    clientId: z.uuid().nullable().default(null)
  })
  .refine(value => value.clientId === null || (value.email === null && !value.notify), { message: 'tells of its finds although a client does', path: ['clientId'] })
  .refine(value => !value.rotates || value.routes.length === 0 || canRotate(value.frequency, value.phrases.length), { message: 'rotates more phrases than can each be searched within 30 days', path: ['rotates'] })
  .refine(value => new Set(value.subreddits).size === value.subreddits.length, { message: 'names a subreddit twice', path: ['subreddits'] })
  .refine(value => value.subreddits.length === 0 || value.routes.some(({ sites }) => sites.includes('reddit')), { message: 'looks in subreddits but not on Reddit', path: ['subreddits'] })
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

/** The client a search is for is not in its workspace, such as once it is deleted. */
export class NoSuchClient extends Error {
  constructor(workspaceId: string, clientId: string) {
    super(`Search for workspace ${workspaceId} refused: it has no client ${clientId}`);
  }
}

/** Checks that the client a search is for is its workspace's, and keeps it from being deleted until the transaction ends. */
async function checkClient(tx: Queryable, logger: Logger, workspaceId: string, clientId: string | null): Promise<void> {
  if (clientId === null) return;
  const [client] = await tx.select({ id: clients.id }).from(clients).where(and(eq(clients.id, clientId), eq(clients.workspaceId, workspaceId))).for('key share');
  if (client) return;
  logger.warn({ workspaceId, clientId }, 'Search refused: its workspace has no such client');
  throw new NoSuchClient(workspaceId, clientId);
}

export type ValidSearch = z.output<typeof newSearch>;

export function validSearch(logger: Logger, workspaceId: string, input: NewSearch): ValidSearch {
  const parsed = newSearch.safeParse(input);
  if (parsed.success) return parsed.data;
  const reason = z.prettifyError(parsed.error);
  logger.warn({ workspaceId, reason }, 'Search refused');
  throw new Error(`Search for workspace ${workspaceId} refused: ${reason}`);
}

/** The providers of these routes, and Claude, which scores what they find, that have no key the workspace can use, by name. */
export function keylessOf(status: readonly ProviderKeyStatus[], routes: readonly { provider: ProviderId }[]): string[] {
  const needed: ProviderId[] = [...routes.map(each => each.provider), 'anthropic'];
  return needed.filter(provider => !status.find(key => key.provider === provider)?.on).map(provider => PROVIDERS[provider].name);
}

/**
 * Checks that every provider a search uses, and Claude, which scores its finds, has a key its workspace can use. Returns
 * whether the workspace is on the lifetime plan, which stays so until the transaction ends.
 */
export async function checkKeys(tx: Queryable, logger: Logger, keys: KeySettings, workspaceId: string, search: ValidSearch): Promise<boolean> {
  const [workspace] = await tx.select({ lifetimeAt: workspaces.lifetimeAt }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('share');
  if (!workspace) {
    logger.warn({ workspaceId }, 'Search refused: no such workspace');
    throw new Error(`Search refused: workspace ${workspaceId} does not exist`);
  }
  const keyless = keylessOf(await providerKeyStatus(tx, logger, keys, workspaceId), search.routes);
  if (keyless.length > 0) {
    logger.warn({ workspaceId, keyless }, 'Search refused: a provider has no key');
    throw new NoProviderKey(workspaceId, keyless);
  }
  return workspace.lifetimeAt !== null;
}

/** Where the queries a search runs now left off, by what they ask where, and whether they looked back already: one whose first run is not done yet, also when it is queued, is still where the query it replaced left off. */
async function leftOff(tx: Queryable, searchId: string): Promise<(plan: QueryPlan) => { coveredUntil: Date; lookedBack: boolean } | undefined> {
  const onItsWay = and(eq(queryRuns.queryId, searchQueries.queryId), eq(queryRuns.searchId, searchQueries.searchId), eq(queryRuns.status, 'started'));
  const lookedBack = and(isNotNull(searchQueries.backfilledAt), notExists(tx.select().from(queryRuns).where(onItsWay)))!;
  const coveredUntil = sql`case when not (${lookedBack}) then least(${searchQueries.leftOffAt}, ${queries.coveredUntil}) else ${queries.coveredUntil} end`.mapWith(queries.coveredUntil);
  const linked = await tx.select({ provider: queries.provider, text: queries.text, coveredUntil, lookedBack: sql<boolean>`(${lookedBack}) or coalesce(${searchQueries.resumes}, false)` }).from(searchQueries).innerJoin(queries, eq(queries.id, searchQueries.queryId)).where(eq(searchQueries.searchId, searchId));
  return plan => linked.find(query => query.provider === plan.provider && query.text === plan.text);
}

/** What of a search its queries are made from. */
type Asking = Pick<ValidSearch, 'language' | 'phrases' | 'exclusions' | 'routes' | 'lookBack' | 'frequency'> & { id: string; rotates: boolean | null; subreddits: string[] | null };

/** A query that searches ask, whose keys it runs on, or null for the app's, and those searches. */
interface Asked {
  plan: QueryPlan;
  owner: string | null;
  /** Whether it is of a search whose phrases rotate, which shares it with no other. */
  rotating: boolean;
  searchIds: Set<string>;
}

/** The queries these searches of a workspace ask, by their hash: one for each of a search's buyer phrases on each of its providers and each free source. */
function askedBy(mode: DeploymentMode, workspaceId: string, lifetime: boolean, saved: readonly Asking[]): Map<string, Asked> {
  const asked = new Map<string, Asked>();
  const ask = (plan: QueryPlan, owner: string | null, searchId: string, rotating = false) => {
    const hash = queryHash(plan, owner, rotating ? searchId : null);
    const { searchIds } = asked.get(hash) ?? { searchIds: new Set<string>() };
    asked.set(hash, { plan, owner, rotating, searchIds: searchIds.add(searchId) });
  };
  for (const { id, phrases, rotates, routes, frequency, ...wanted } of saved)
    for (const phrase of phrases) {
      for (const each of routes) ask(queryPlan(wanted, phrase, each, frequency), keySourceFor(mode, lifetime, each.provider) === 'app' ? null : workspaceId, id, rotates === true);
      for (const source of FREE_SOURCES) ask(freeQueryPlan(wanted, phrase, source), null, id);
    }
  return asked;
}

/** Stores a query, first run at `nextRunAt` from `coveredUntil` on, or finds the one that asks the same, and returns its id. */
async function queryIdOf(tx: Queryable, hash: string, { plan, owner }: Asked, starts: { coveredUntil: Date; nextRunAt: Date }): Promise<string> {
  // The update changes nothing, but locks a query that is there already, so a dispatch cannot delete it as unused before its link is saved.
  const query = single(
    await tx
      .insert(queries)
      .values({ hash, workspaceId: owner, ...plan, ...starts })
      .onConflictDoUpdate({ target: queries.hash, set: { hash } })
      .returning({ id: queries.id })
  );
  return query.id;
}

/** What a search's links are made from: where its queries left off before and its look-back, and the queries it asks now. */
interface Linked {
  before: Awaited<ReturnType<typeof leftOff>>;
  lookBack: LookBack;
  queryIds: string[];
}

/** Where the query of a search whose phrases rotate starts: where a first run would, due at once. Any other waits for its next time, and its links have first runs. */
const startsAt = ({ plan, rotating }: Asked, joining: Parameters<typeof firstSince>[0], now: Date) =>
  rotating ? { coveredUntil: firstSince(joining), nextRunAt: now } : { coveredUntil: now, nextRunAt: nextSlot(now, plan.frequency) };

/** Stores a query, or finds the one that asks the same, links the searches that ask it, and returns its id. */
async function joinQuery(tx: Queryable, [hash, asked]: readonly [string, Asked], { linked, resume, now }: { linked: ReadonlyMap<string, Linked>; resume: boolean; now: Date }): Promise<string> {
  const joining = [...asked.searchIds].map(searchId => {
    const { before, lookBack } = linked.get(searchId)!;
    const replaced = before(asked.plan);
    return { searchId, lookBack, joinedAt: now, leftOffAt: replaced?.coveredUntil ?? null, resumes: resume && replaced?.lookedBack === true };
  });
  const queryId = await queryIdOf(tx, hash, asked, startsAt(asked, joining[0]!, now));
  const backfilledAt = asked.rotating || asked.plan.provider === LIVE_SOURCE ? now : null;
  for (const { lookBack: _lookBack, ...link } of joining) await tx.insert(searchQueries).values({ ...link, queryId, backfilledAt }).onConflictDoNothing();
  return queryId;
}

/**
 * Links each search to a query for each of its buyer phrases on each of its providers and each free source, sharing a
 * query another search on the app's keys, or any search on a free source, already runs, and unlinks the queries it no
 * longer asks. A new link's first run looks back over the search's look-back, and from where the query it takes the
 * place of left off when that is earlier, or with `resume` from there alone; one it already had goes on as it was. Bluesky is read live, so its links
 * have no first run. Nor have those of a search whose phrases rotate: its queries are its own, so each starts where a first
 * run would and waits for its turn, the first of which comes at once. Returns how many queries they ask.
 */
async function linkQueries(tx: Queryable, mode: DeploymentMode, workspaceId: string, lifetime: boolean, saved: readonly Asking[], now: Date, resume = false): Promise<number> {
  const asked = askedBy(mode, workspaceId, lifetime, saved);
  const linked = new Map<string, Linked>();
  for (const { id, lookBack } of saved) linked.set(id, { before: await leftOff(tx, id), lookBack, queryIds: [] });
  // In one order, so two saves at once wait for each other rather than deadlock.
  for (const [hash, each] of [...asked].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const queryId = await joinQuery(tx, [hash, each], { linked, resume, now });
    for (const searchId of each.searchIds) linked.get(searchId)!.queryIds.push(queryId);
  }
  for (const [searchId, { queryIds }] of linked) await tx.delete(searchQueries).where(and(eq(searchQueries.searchId, searchId), notInArray(searchQueries.queryId, queryIds)));
  return asked.size;
}

/**
 * Moves all of a hosted workspace's searches to its own keys as it gets the lifetime plan, or back to the app's as it
 * loses it, each going on from where it left off. One whose provider has no key waits for it. The caller has locked the workspace.
 */
export async function moveSearches(tx: Queryable, logger: Logger, workspaceId: string, lifetime: boolean, now: Date): Promise<void> {
  const saved = await tx.select().from(searches).where(eq(searches.workspaceId, workspaceId)).orderBy(asc(searches.id)).for('no key update');
  const asked = await linkQueries(tx, 'hosted', workspaceId, lifetime, saved, now, true);
  logger.info({ workspaceId, lifetime, searches: saved.length, queries: asked }, lifetime ? 'Searches moved to the workspace’s own keys' : 'Searches moved to the app’s keys');
}

/**
 * Saves a search and links it to its queries, whose first runs the worker makes. The caller has checked that the user
 * may change this workspace. Throws, after logging, when the search is not valid, a NoProviderKey when a provider
 * it needs has no key, and a NoSuchClient when the client it is for is not the workspace's.
 */
export async function saveSearch(db: Database, logger: Logger, keys: KeySettings, workspaceId: string, input: NewSearch, now: Date): Promise<string> {
  const search = validSearch(logger, workspaceId, input);
  const saved = await db.transaction(async tx => {
    const lifetime = await checkKeys(tx, logger, keys, workspaceId, search);
    await checkClient(tx, logger, workspaceId, search.clientId);
    const { email, notify, ...fields } = search;
    const { id } = single(await tx.insert(searches).values({ workspaceId, ...fields, ...emailFields(email, now), notifySince: notify ? now : null }).returning({ id: searches.id }));
    return { id, queries: await linkQueries(tx, keys.mode, workspaceId, lifetime, [{ id, ...search }], now) };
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

/** Replaces a workspace's search with another, keeping what it found, its queries that stay the same and whether it or its emails are paused. It runs at its chosen frequency again. Returns false when the workspace has no such search. Throws as `saveSearch` does. */
export async function updateSearch(db: Database, logger: Logger, keys: KeySettings, workspaceId: string, searchId: string, input: NewSearch, now: Date): Promise<boolean> {
  const search = validSearch(logger, workspaceId, input);
  const found = await db.transaction(async tx => {
    if ((await tx.$count(searches, searchOf(workspaceId, searchId))) === 0) return false;
    // Before the search is locked, for a change of plan locks the workspace and then its searches.
    const lifetime = await checkKeys(tx, logger, keys, workspaceId, search);
    await checkClient(tx, logger, workspaceId, search.clientId);
    const { email, notify, ...fields } = search;
    // Emails that were on stay on from when they were turned on, and one that is due still comes, so no find that waits for it is late or lost.
    const { emailNextAt, ...emails } = emailFields(email, now);
    if (email !== null) Object.assign(emails, { emailSince: sql`coalesce(${searches.emailSince}, ${now})`, emailNextAt: sql`case when ${searches.emailNextAt} <= ${now} then ${searches.emailNextAt} else ${emailNextAt} end` });
    else Object.assign(emails, { emailNextAt });
    const notifySince = notify ? sql`coalesce(${searches.notifySince}, ${now})` : null;
    const updated = await tx.update(searches).set({ ...fields, ...emails, notifySince, ...chosenPace(now) }).where(searchOf(workspaceId, searchId)).returning({ id: searches.id });
    if (updated.length > 0) await linkQueries(tx, keys.mode, workspaceId, lifetime, [{ id: searchId, ...search }], now);
    return updated.length > 0;
  });
  return changed(logger, workspaceId, searchId, 'replaced', found);
}

/** Pauses a workspace's search, or lets it run again at its chosen frequency. Returns false when the workspace has no such search. */
export async function pauseSearch(db: Queryable, logger: Logger, workspaceId: string, searchId: string, { paused, now }: { paused: boolean; now: Date }): Promise<boolean> {
  const updated = await db.update(searches).set(paused ? { pausedAt: now } : { pausedAt: null, ...chosenPace(now) }).where(searchOf(workspaceId, searchId)).returning({ id: searches.id });
  return changed(logger, workspaceId, searchId, paused ? 'paused' : 'resumed', updated.length > 0);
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
