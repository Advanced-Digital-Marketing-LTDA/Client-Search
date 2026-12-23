import type { Logger } from 'pino';
import { z } from 'zod';
import type { Queryable } from '../db/client.js';
import { resolveProviderKey, type KeySettings, type ResolvedKey } from '../providers/keys.js';
import { PROVIDERS, type KeySource } from '../providers/registry.js';
import { type Found, type ProviderCall, type SearchAdapter, type SearchEndpoints, type SearchProviderId } from './adapter.js';
import { callProvider, CallRefused, resolveRedirect, type CallOptions } from './http.js';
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
import { SITE_IDS, siteGroups, SITES, siteOf, type SiteId } from '../../search/sites.js';
import { chooseWindow, inSpan, spanRefusal, type Window } from './window.js';

export const ADAPTERS: Record<SearchProviderId, SearchAdapter> = { perplexity, xai, brightdata, dataforseo, gemini, parallel, youcom, brave, tavily, exa };

/** What every search looks for, whatever runs it: buyer phrases, phrases to leave out and the span of time. */
export const queryFields = {
  text: z.string().trim().min(1).max(500),
  exclusions: z.array(z.string().trim().min(1).max(100)).max(20),
  since: z.date(),
  until: z.date().nullable()
};

/** Adds the rule every span keeps: one with an end ends after it starts. */
export const endingAfterStart = <S extends z.ZodType<{ since: Date; until: Date | null }>>(schema: S) =>
  schema.refine(query => query.until === null || query.since < query.until, { message: 'must end after it starts', path: ['until'] });

/** What one provider search looks for: the shared fields and the sites to search. */
export const searchQuery = endingAfterStart(
  z.object({ ...queryFields, sites: z.array(z.enum(SITE_IDS as [SiteId, ...SiteId[]])).min(1) }).refine(query => new Set(query.sites).size === query.sites.length, { message: 'names a site twice', path: ['sites'] })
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
export interface Find extends Found {
  site: SiteId;
}

export interface SearchOutcome {
  finds: Find[];
  /** Calls sent to the provider, which credits are charged by. */
  calls: number;
  /** X posts xAI read to answer; zero for the other providers. */
  postsFetched: number;
}

/** What providers answer a key or an account they do not take. Some answer 400 to a bad key. */
const KEY_REFUSED = new Set([400, 401, 402, 403]);

/** A call of a search failed: its provider refused it, could not be reached or gave an answer that cannot be used. */
export class SearchStopped extends Error {
  /** Whether the provider's answer points to the key or its account, rather than to the provider. */
  readonly keyRefused: boolean;
  constructor(
    /** The provider's name. */
    readonly provider: string,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.keyRefused = cause instanceof CallRefused && KEY_REFUSED.has(cause.status);
  }
}

/** The calls a search takes on a provider, one for each of its site groups. */
export function planCalls(adapter: SearchAdapter, query: Pick<z.output<typeof searchQuery>, 'text' | 'exclusions' | 'sites'>, window: Window): ProviderCall[] {
  return siteGroups(adapter, query.sites).map(group => ({ text: query.text, exclusions: query.exclusions, filters: group, window }));
}

/** The picked sites a provider does not search; none when it searches all of them. */
export function unsearchedSites(provider: SearchProviderId, sites: readonly SiteId[]): SiteId[] {
  const only = ADAPTERS[provider].sites;
  return only === null ? [] : sites.filter(site => !only.includes(site));
}

/** Whether the result's title or snippet holds any of the phrases, in any case. */
export const mentions = (found: Pick<Found, 'title' | 'snippet'>, phrases: readonly string[]) =>
  phrases.some(phrase => [found.title, found.snippet].some(text => text?.toLowerCase().includes(phrase.toLowerCase())));

type ValidQuery = z.output<typeof searchQuery>;

/** Why the provider cannot run this query, or null when it can. */
function refusalOf(provider: SearchProviderId, query: ValidQuery, now: Date): string | null {
  const span = spanRefusal(query, now);
  if (span !== null) return span;
  const unsearched = unsearchedSites(provider, query.sites);
  return unsearched.length > 0 ? `it does not search ${unsearched.map(site => SITES[site].name).join(', ')}` : null;
}

/** The picked site a result is kept on, or why it is dropped. */
function keptAs(found: Found, query: ValidQuery, now: Date, finds: ReadonlyMap<string, Find>): SiteId | { dropped: 'offSite' | 'outsideSpan' | 'leftOut' | 'repeated' } {
  const site = siteOf(new URL(found.url), query.sites);
  if (site === null) return { dropped: 'offSite' };
  if (!inSpan(found.published, { since: query.since, until: query.until ?? now })) return { dropped: 'outsideSpan' };
  if (mentions(found, query.exclusions)) return { dropped: 'leftOut' };
  return finds.has(found.url) ? { dropped: 'repeated' } : site;
}

/** A search that can run: whose it is, on which key, and the time filter that covers its span. */
interface Planned {
  workspaceId: string;
  provider: SearchProviderId;
  credentials: ResolvedKey['credentials'];
  query: ValidQuery;
  window: Window;
}

/** Makes the calls of a search one after another, keeps each find once and counts why the other results were dropped. Throws a SearchStopped, after logging, when a call fails. */
async function makeCalls(context: SearchContext, { workspaceId, provider, credentials, query, window }: Planned) {
  const { logger } = context;
  const { name } = PROVIDERS[provider];
  const adapter = ADAPTERS[provider];
  const options: CallOptions = { name, signal: context.signal, timeoutMs: context.timeoutMs };
  const tools = { resolveRedirect: (link: string) => resolveRedirect(logger, link, context.endpoints.geminiRedirect, options) };
  const calls = planCalls(adapter, query, window);
  const finds = new Map<string, Find>();
  const dropped = { skipped: 0, offSite: 0, outsideSpan: 0, leftOut: 0, repeated: 0 };
  let postsFetched = 0;
  /** Calls begun, each of which may have reached the provider. */
  let callsStarted = 0;
  for (const call of calls) {
    let answer;
    try {
      const request = adapter.request(call, credentials, context.endpoints);
      callsStarted += 1;
      answer = await adapter.parse(await callProvider(logger, request, options), tools);
    } catch (err) {
      logger.warn({ workspaceId, provider, callsStarted, calls: calls.length, err }, 'Search stopped');
      throw new SearchStopped(name, err);
    }
    dropped.skipped += answer.skipped;
    postsFetched += answer.postsFetched;
    for (const found of answer.results) {
      const kept = keptAs(found, query, context.now, finds);
      if (typeof kept === 'string') finds.set(found.url, { ...found, site: kept });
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
  const { logger } = context;
  const name = PROVIDERS[provider].name;
  const fail = (reason: string, detail: Record<string, unknown> = {}): never => {
    logger.warn({ workspaceId, provider, reason, ...detail }, 'Search refused');
    throw new Error(`${name} search for workspace ${workspaceId} refused: ${reason}`);
  };
  const parsed = searchQuery.safeParse(input);
  if (!parsed.success) return fail(z.prettifyError(parsed.error));
  const query = parsed.data;
  const adapter = ADAPTERS[provider];
  const refused = refusalOf(provider, query, context.now);
  if (refused !== null) fail(refused);
  const key = await resolveProviderKey(context.db, logger, context.keys, workspaceId, provider);
  if (key === null) return fail('no key is there');
  if (context.keySource && key.source !== context.keySource) return fail('its plan now uses another key', { source: key.source });
  const span = { since: query.since, until: query.until };
  let window: Window;
  try {
    window = chooseWindow(name, adapter.window, span, context.now);
  } catch (err) {
    logger.warn({ workspaceId, provider, err }, 'Search refused');
    throw err;
  }
  const { calls, finds, dropped, postsFetched } = await makeCalls(context, { workspaceId, provider, credentials: key.credentials, query, window });
  if (dropped.skipped > 0) logger.warn({ workspaceId, provider, skipped: dropped.skipped }, 'Search results left out');
  const undated = [...finds.values()].filter(find => find.published === null).length;
  logger.debug({ workspaceId, provider, source: key.source, window, calls, finds: finds.size, undated, postsFetched, ...dropped }, 'Search finished');
  return { finds: [...finds.values()], calls, postsFetched };
}
