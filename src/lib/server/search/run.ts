import type { Logger } from 'pino';
import { z } from 'zod';
import type { Queryable } from '../db/client.js';
import { resolveProviderKey, type KeySettings, type ResolvedKey } from '../providers/keys.js';
import { PROVIDERS, type KeySource } from '../providers/registry.js';
import { type Found, type ProviderCall, type SearchAdapter, type SearchEndpoints, type SearchProviderId } from './adapter.js';
import { callProvider, CallRefused, resolveRedirect, type CallOptions } from './http.js';
import { apify } from './providers/apify.js';
import { brave } from './providers/brave.js';
import { brightdata } from './providers/brightdata.js';
import { dataforseo } from './providers/dataforseo.js';
import { exa } from './providers/exa.js';
import { gemini } from './providers/gemini.js';
import { parallel } from './providers/parallel.js';
import { perplexity } from './providers/perplexity.js';
import { tavily } from './providers/tavily.js';
import { xai } from './providers/xai.js';
import { youcom } from './providers/youcom.js';
import { LANGUAGES } from '../../search/languages.js';
import { isSubreddit, MOST_SUBREDDITS } from '../../search/subreddits.js';
import { inGroups, SITE_IDS, siteGroups, SITES, siteOf, type SiteFilter, type SiteId } from '../../search/sites.js';
import { together } from '../together.js';
import { communityOf, isIn } from '../../search/communities.js';
import { chooseWindow, DAY_MS, inSpan, spanRefusal, type Window } from './window.js';

export const ADAPTERS: Record<SearchProviderId, SearchAdapter> = { perplexity, xai, brightdata, dataforseo, gemini, parallel, youcom, brave, tavily, exa, apify };

/** What every search looks for, whatever runs it: buyer phrases, the language of the posts, phrases to leave out and the span of time. */
export const queryFields = {
  text: z.string().trim().min(1).max(500),
  language: z.enum(LANGUAGES),
  exclusions: z.array(z.string().trim().min(1).max(100)).max(20),
  since: z.date(),
  until: z.date().nullable()
};

/** Adds the rule every span keeps: one with an end ends after it starts. */
export const endingAfterStart = <S extends z.ZodType<{ since: Date; until: Date | null }>>(schema: S) =>
  schema.refine(query => query.until === null || query.since < query.until, { message: 'must end after it starts', path: ['until'] });

/** The subreddits a search looks in on their own, besides all of Reddit. */
export const subredditNames = z.array(z.string().refine(isSubreddit, { message: 'is not a subreddit' })).max(MOST_SUBREDDITS).default([]);

/** What one provider search looks for: the shared fields, the sites to search and the subreddits to look in on their own. */
export const searchQuery = endingAfterStart(
  z.object({ ...queryFields, sites: z.array(z.enum(SITE_IDS as [SiteId, ...SiteId[]])).min(1), subreddits: subredditNames }).refine(query => new Set(query.sites).size === query.sites.length, { message: 'names a site twice', path: ['sites'] })
);
export type SearchQuery = z.input<typeof searchQuery>;

export interface SearchContext {
  db: Queryable;
  logger: Logger;
  keys: KeySettings;
  endpoints: SearchEndpoints;
  signal: AbortSignal;
  /** How long one call to a provider may take. */
  timeoutMs: number;
  now: Date;
  /** Whose key the search must run on; any the plan uses when left out. */
  keySource?: KeySource;
}

/** A result on one of the searched sites, inside the span and free of the left-out phrases. */
export interface Find<Site extends string = SiteId> extends Found {
  site: Site;
}

export interface SearchOutcome<Site extends string = SiteId> {
  finds: Find<Site>[];
  /** Calls sent to the provider, which credits are charged by. */
  calls: number;
  /** X posts xAI read to answer; zero for the other providers. */
  postsFetched: number;
}

/** What providers answer a key or an account they do not take. Some answer 400 to a bad key. */
const KEY_REFUSED = new Set([400, 401, 402, 403]);

/** Whether a provider's answer points to the key or its account, rather than to the provider. */
export const refusesKey = (err: unknown): err is CallRefused => err instanceof CallRefused && KEY_REFUSED.has(err.status);

/** A call of a search failed: its provider refused it, could not be reached or gave an answer that cannot be used. */
export class SearchStopped extends Error {
  /** Whether the provider's answer points to the key or its account, rather than to the provider. */
  readonly keyRefused: boolean;
  constructor(
    /** The provider's name. */
    readonly provider: string,
    cause: unknown,
    keyRefused = refusesKey(cause)
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.keyRefused = keyRefused;
  }
}

/** A call's text as a provider is asked for it: one that takes no paths searches the whole site, so the name of the group to look in goes before the text. */
const textIn = ({ paths }: SearchAdapter, group: string | null, text: string) => (!paths && group !== null ? `${group} ${text}` : text);

/** The subreddit a call's filters limit it to, or null for none. */
const subredditOf = ([filter]: readonly SiteFilter[]) => (filter?.domain === 'reddit.com' && filter.path !== null ? filter.path.split('/')[2]! : null);

/** The calls a search takes on a provider, one for each of its site groups. */
export function planCalls(adapter: SearchAdapter, query: Pick<z.output<typeof searchQuery>, 'text' | 'language' | 'exclusions' | 'sites' | 'subreddits'>, window: Window): ProviderCall[] {
  return siteGroups(adapter, query.sites, query.subreddits).map(group => ({ text: textIn(adapter, subredditOf(group), query.text), language: query.language, exclusions: query.exclusions, filters: group, window }));
}

/** The picked sites a provider does not search; none when it searches all of them. */
export function unsearchedSites(provider: SearchProviderId, sites: readonly SiteId[]): SiteId[] {
  const only = ADAPTERS[provider].sites;
  return only === null ? [] : sites.filter(site => !only.includes(site));
}

/** The words a result is checked by for phrases to leave out: its title, since its text may quote a reply, or its text when it has no title. */
const checkedWords = ({ title, snippet }: Pick<Found, 'title' | 'snippet'>) => (title?.trim() || snippet.trim()).toLowerCase();

/** Whether what a result says of the post itself holds any of the phrases, in any case. */
function postHolds(found: Found, phrases: readonly string[]): boolean {
  const ofPost = checkedWords(found);
  return phrases.some(phrase => ofPost.includes(phrase.toLowerCase()));
}

type ValidQuery = z.output<typeof searchQuery>;

/** Why the provider cannot run this query, or null when it can. */
function refusalOf(provider: SearchProviderId, query: ValidQuery, now: Date): string | null {
  const span = spanRefusal(query, now);
  if (span !== null) return span;
  const unsearched = unsearchedSites(provider, query.sites);
  return unsearched.length > 0 ? `it does not search ${unsearched.map(site => SITES[site].name).join(', ')}` : null;
}

/** What a search asks and keeps: its span and phrases, the calls that cover it, and which of its sites a link is on, or null for none. */
interface Scope<Site extends string> {
  query: Pick<ValidQuery, 'since' | 'until' | 'exclusions'>;
  callsIn: (window: Window) => ProviderCall[];
  siteOf: (url: string) => Site | null;
}

/** The site a result is kept on, or why it is dropped. */
function keptAs<Site extends string>(found: Found, { query, siteOf }: Scope<Site>, now: Date, finds: ReadonlyMap<string, unknown>): { site: Site } | { dropped: 'offSite' | 'outsideSpan' | 'leftOut' | 'repeated' } {
  const site = siteOf(found.url);
  if (site === null) return { dropped: 'offSite' };
  if (!inSpan(found.published, { since: query.since, until: query.until ?? now })) return { dropped: 'outsideSpan' };
  if (postHolds(found, query.exclusions)) return { dropped: 'leftOut' };
  return finds.has(found.url) ? { dropped: 'repeated' } : { site };
}

/** A search that can run: whose it is, on which key, and the time filter that covers its span. */
interface Planned<Site extends string> {
  workspaceId: string;
  provider: SearchProviderId;
  credentials: ResolvedKey['credentials'];
  scope: Scope<Site>;
  window: Window;
}

/** Asks a provider for each call, as many at once as it takes, and gives the answers in the calls' order. Throws a SearchStopped, after logging, when one fails. */
async function answersTo(context: SearchContext, { workspaceId, provider, credentials }: Omit<Planned<string>, 'scope' | 'window'>, calls: readonly ProviderCall[]) {
  const { logger } = context;
  const { name } = PROVIDERS[provider];
  const adapter = ADAPTERS[provider];
  /** Calls begun, each of which may have reached the provider. */
  let callsStarted = 0;
  const ask = async (call: ProviderCall, signal: AbortSignal) => {
    const options: CallOptions = { name, signal, timeoutMs: adapter.timeoutMs ?? context.timeoutMs };
    const tools = { resolveRedirect: (link: string) => resolveRedirect(logger, link, context.endpoints.geminiRedirect, options) };
    const request = adapter.request(call, credentials, context.endpoints);
    callsStarted += 1;
    return { call, answer: await adapter.parse(await callProvider(logger, request, options), tools) };
  };
  const answers = [];
  try {
    for (const group of inGroups(calls, adapter.callsAtOnce ?? 1)) answers.push(...(await together(logger, context.signal, group, ask)));
  } catch (err) {
    logger.warn({ workspaceId, provider, callsStarted, calls: calls.length, err }, 'Search stopped');
    const failedRun = adapter.failsWith400 ? 400 : null;
    throw new SearchStopped(name, err, refusesKey(err) && err.status !== failedRun);
  }
  return answers;
}

/** Makes the calls of a search, keeps each find once and counts why the other results were dropped. */
async function makeCalls<Site extends string>(context: SearchContext, { scope, window, ...asked }: Planned<Site>) {
  const { workspaceId, provider } = asked;
  const calls = scope.callsIn(window);
  const finds = new Map<string, Find<Site>>();
  const dropped = { skipped: 0, offSite: 0, outsideSpan: 0, leftOut: 0, repeated: 0 };
  let postsFetched = 0;
  for (const { call, answer } of await answersTo(context, asked, calls)) {
    // Tells which site or subreddit brings nothing.
    context.logger.debug({ workspaceId, provider, filters: call.filters, results: answer.results.length }, 'Search call read');
    dropped.skipped += answer.skipped;
    postsFetched += answer.postsFetched;
    for (const found of answer.results) {
      const kept = keptAs(found, scope, context.now, finds);
      if ('site' in kept) finds.set(found.url, { ...found, site: kept.site });
      else dropped[kept.dropped] += 1;
    }
  }
  return { calls: calls.length, finds, dropped, postsFetched };
}

/**
 * Runs one search on one provider for a workspace, on the key its plan uses, and returns each find once. Throws, after
 * logging, when the query is invalid, the provider does not search a picked site, no key is there, no time filter
 * covers the span, and a SearchStopped when any call fails.
 */
export async function searchProvider(context: SearchContext, workspaceId: string, provider: SearchProviderId, input: SearchQuery): Promise<SearchOutcome> {
  const fail = failing(context.logger, workspaceId, provider);
  const parsed = searchQuery.safeParse(input);
  if (!parsed.success) return fail(z.prettifyError(parsed.error));
  const query = parsed.data;
  const refused = refusalOf(provider, query, context.now);
  if (refused !== null) fail(refused);
  return runSearch(context, workspaceId, provider, { query, callsIn: window => planCalls(ADAPTERS[provider], query, window), siteOf: url => siteOf(new URL(url), query.sites) });
}

/** How far back a search for ordinary posts looks. */
const ORDINARY_SPAN_MS = 7 * DAY_MS;

/** Whether a provider looks for any posts on any site, rather than only for people who want to buy or hire or tell of a problem, or only on some sites. */
export const looksForAny = (provider: SearchProviderId) => ADAPTERS[provider].sites === null && !ADAPTERS[provider].buyersOnly;

/**
 * Looks for the last week's posts in the community a key names, with one call for each of these texts, on the key the workspace's
 * plan uses. A provider that takes no paths searches the whole site, by the group's name too, and only the group's posts are kept. Throws as `searchProvider` does.
 */
export async function searchCommunity(context: SearchContext, workspaceId: string, provider: SearchProviderId, { key, texts }: { key: string; texts: readonly string[] }): Promise<SearchOutcome<string>> {
  if (!looksForAny(provider)) failing(context.logger, workspaceId, provider)('it does not look for ordinary posts');
  const { filter, group } = communityOf(key);
  const adapter = ADAPTERS[provider];
  const filters = [adapter.paths ? filter : { ...filter, path: null }];
  return runSearch(context, workspaceId, provider, {
    query: { since: new Date(context.now.getTime() - ORDINARY_SPAN_MS), until: null, exclusions: [] },
    callsIn: window => texts.map(text => ({ text: textIn(adapter, group, text), language: null, exclusions: [], filters, window })),
    siteOf: url => (isIn(key, url) ? key : null)
  });
}

/** Refuses a search: logs why and throws. */
const failing =
  (logger: Logger, workspaceId: string, provider: SearchProviderId) =>
  (reason: string, detail: Record<string, unknown> = {}): never => {
    logger.warn({ workspaceId, provider, reason, ...detail }, 'Search refused');
    throw new Error(`${PROVIDERS[provider].name} search for workspace ${workspaceId} refused: ${reason}`);
  };

/** How many finds have no words to check for the phrases to leave out. */
const uncheckedIn = (finds: Iterable<Found>, exclusions: readonly string[]) => (exclusions.length > 0 ? [...finds].filter(find => checkedWords(find) === '').length : 0);

/** Warns of results that could not be read, and of finds that could not be checked for the phrases to leave out. */
function warnOfGaps(logger: Logger, skipped: number, unchecked: number): void {
  if (skipped > 0) logger.warn({ skipped }, 'Search results left out');
  if (unchecked > 0) logger.warn({ unchecked }, 'Search results not checked for phrases to leave out');
}

/** Runs a search that may be asked, on the key the workspace's plan uses, and returns each find once. */
async function runSearch<Site extends string>(context: SearchContext, workspaceId: string, provider: SearchProviderId, scope: Scope<Site>): Promise<SearchOutcome<Site>> {
  const { logger } = context;
  const { query } = scope;
  const fail = failing(logger, workspaceId, provider);
  const key = await resolveProviderKey(context.db, logger, context.keys, workspaceId, provider);
  if (key === null) return fail('no key is there');
  if (context.keySource && key.source !== context.keySource) return fail('its plan now uses another key', { source: key.source });
  const span = { since: query.since, until: query.until };
  let window: Window;
  try {
    window = chooseWindow(PROVIDERS[provider].name, ADAPTERS[provider].window, span, context.now);
  } catch (err) {
    logger.warn({ workspaceId, provider, err }, 'Search refused');
    throw err;
  }
  const { calls, finds, dropped, postsFetched } = await makeCalls(context, { workspaceId, provider, credentials: key.credentials, scope, window });
  warnOfGaps(logger.child({ workspaceId, provider }), dropped.skipped, uncheckedIn(finds.values(), query.exclusions));
  const undated = [...finds.values()].filter(find => find.published === null).length;
  logger.debug({ workspaceId, provider, source: key.source, window, calls, finds: finds.size, undated, postsFetched, ...dropped }, 'Search finished');
  return { finds: [...finds.values()], calls, postsFetched };
}
