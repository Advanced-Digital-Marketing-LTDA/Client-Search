import { createHash } from 'node:crypto';
import type { SearchProviderId } from '../search/adapter.js';
import type { FreeSourceId } from '../sources/source.js';
import { DEFAULT_LANGUAGE, type Language } from '../../search/languages.js';
import { normalPhrase, sortedUnique } from '../../search/phrases.js';
import { callCredits, type EstimatedProvider } from '../../search/estimate.js';
import { siteOf, type SiteFilter, type SiteId } from '../../search/sites.js';
import { DAY_MS, HOUR_MS } from '../search/window.js';

const MINUTE_MS = 60_000;

/** How often a search runs, from every 15 minutes to once a week. */
export const FREQUENCIES = ['15m', '30m', '1h', '3h', '6h', '12h', '1d', '7d'] as const;
export type Frequency = (typeof FREQUENCIES)[number];
export const FREQUENCY_MS: Record<Frequency, number> = { '15m': 15 * MINUTE_MS, '30m': 30 * MINUTE_MS, '1h': HOUR_MS, '3h': 3 * HOUR_MS, '6h': 6 * HOUR_MS, '12h': 12 * HOUR_MS, '1d': DAY_MS, '7d': 7 * DAY_MS };

/** How far back a new search's first run looks. */
export const LOOK_BACKS = ['1h', '6h', '24h', '3d', '7d', '30d'] as const;
export type LookBack = (typeof LOOK_BACKS)[number];
export const LOOK_BACK_MS: Record<LookBack, number> = { '1h': HOUR_MS, '6h': 6 * HOUR_MS, '24h': DAY_MS, '3d': 3 * DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS };

/** The longest span one run covers. A query whose runs failed or were skipped for longer picks up only this far back. */
export const LONGEST_CATCH_UP_MS = LOOK_BACK_MS['30d'];

/** How much further back than where the last one left off each run of a search engine looks, since engines list many posts only hours or days after they are written. */
export const LATE_MS = 2 * DAY_MS;

/** Where a search looks on one paid provider: the sites it limits that provider to. */
export interface SearchRoute {
  provider: SearchProviderId;
  sites: SiteId[];
}

/** The free sources every search reads: they need no key, cost no credits and are shared by every workspace. */
export const FREE_SOURCES = ['hackernews', 'mastodon', 'bluesky'] as const satisfies readonly FreeSourceId[];
/** How often the free sources a query reads in runs are read, whatever the search's own frequency. */
export const FREE_FREQUENCY: Frequency = '15m';
/** Bluesky is read live from its stream, not in runs. */
export const LIVE_SOURCE = 'bluesky' satisfies FreeSourceId;

/** What a query asks: a paid provider or a free source. */
export type QueryProvider = SearchProviderId | FreeSourceId;
export const isFreeSource = (provider: QueryProvider): provider is FreeSourceId => (FREE_SOURCES as readonly string[]).includes(provider);

/** The same on Apify, whose scrapers read the sites' own searches, which list a post minutes after it is written. */
export const SCRAPER_LATE_MS = HOUR_MS;

/** How late a provider may list a post: not at all where it reads posts from their own site as they are written. */
function lateOn(provider: QueryProvider): number {
  if (isFreeSource(provider) || provider === 'xai') return 0;
  return provider === 'apify' ? SCRAPER_LATE_MS : LATE_MS;
}

/** Where a run that goes on from `leftOffAt` starts, so that posts its engine listed late since are found too. */
export const withLate = (provider: QueryProvider, leftOffAt: Date): Date => new Date(leftOffAt.getTime() - lateOn(provider));

type Credits = Pick<EstimatedProvider, 'perCall' | 'perOpenCall' | 'perPost'>;
const eachCall = (credits: number) => ({ perCall: credits, perOpenCall: credits, perPost: 0 }) satisfies Credits;

/** Credits a run takes, per call sent and per X post read. */
export const CREDITS = {
  perplexity: eachCall(1),
  brightdata: eachCall(2),
  brave: eachCall(5),
  youcom: eachCall(5),
  tavily: eachCall(8),
  parallel: eachCall(11),
  dataforseo: { perCall: 12, perOpenCall: 4, perPost: 0 },
  gemini: eachCall(14),
  exa: eachCall(14),
  apify: { perCall: { indeed: 3, reddit: 11, instagram: 16 }, perOpenCall: 0, perPost: 0 },
  xai: { perCall: 0, perOpenCall: 0, perPost: 5 }
} as const satisfies Record<SearchProviderId, Credits>;

/** The site filters of each call of a run. */
type CallGroups = readonly (readonly SiteFilter[])[];

/** The credits a finished run takes. */
export const creditsFor = (provider: SearchProviderId, { groups, postsFetched }: { groups: CallGroups; postsFetched: number }): number => callCredits(CREDITS[provider], groups) + CREDITS[provider].perPost * postsFetched;

/**
 * The fewest credits a run of these calls can take, which a workspace must hold before the run is made for it: every
 * call, and one X post where posts are charged, since how many a call reads is known only once it answers.
 */
export const leastCreditsFor = (provider: SearchProviderId, groups: CallGroups): number => creditsFor(provider, { groups, postsFetched: 1 });

/** The first time after `now` that a query run every `frequency` is due; every query on the same frequency shares these times. */
export function nextSlot(now: Date, frequency: Frequency): Date {
  const every = FREQUENCY_MS[frequency];
  return new Date((Math.floor(now.getTime() / every) + 1) * every);
}

/** The latest time up to `now` that a query run every `frequency` was due. */
const slotOf = (now: Date, frequency: Frequency): Date => new Date(nextSlot(now, frequency).getTime() - FREQUENCY_MS[frequency]);

/** How many phrases can rotate at this frequency, one a run, with each still searched again within the span one run covers, also when its first try fails and the next comes a run later. */
export const mostRotating = (frequency: Frequency): number => Math.floor(LONGEST_CATCH_UP_MS / FREQUENCY_MS[frequency]) - 1;
export const canRotate = (frequency: Frequency, phrases: number): boolean => phrases <= mostRotating(frequency);

/** How many runs of a search it takes for each of its phrases to be searched: one, or as many as it has when they rotate. */
export const runsARound = ({ rotates, phrases }: { rotates: boolean | null; phrases: readonly string[] }): number => (rotates ? phrases.length : 1);

/**
 * The phrase a search whose phrases rotate asks an engine for now, given when each was last searched there: the one
 * searched since the latest time it was due, so there is one each time, or else the one searched longest ago. One never
 * searched comes before those, and the first of the list before the rest.
 */
export function phraseOfTurn(phrases: readonly string[], searchedAt: ReadonlyMap<string, Date>, frequency: Frequency, now: Date): string | undefined {
  const at = (phrase: string) => searchedAt.get(phrase)?.getTime() ?? -Infinity;
  const slot = slotOf(now, frequency).getTime();
  const longestAgo = Math.min(...phrases.map(at));
  return phrases.find(phrase => at(phrase) >= slot) ?? phrases.find(phrase => at(phrase) === longestAgo);
}

/** The most times each frequency's wait can double with one run still able to cover the `round` of runs until its phrase is searched again, also when the first try fails and the next comes a run later. */
const mostDoublings = (every: number, round: number) => Math.floor(Math.log2((LONGEST_CATCH_UP_MS - every) / (every * round)));

/** How long a search waits between runs after this many in a row found nothing: twice as long after each, but never so long that one run cannot cover the time since its phrase was last searched, `round` runs ago. */
export function waitAfterEmpty(frequency: Frequency, emptyRuns: number, round: number): number {
  if (!canRotate(frequency, round)) throw new RangeError(`${round} phrases cannot rotate every ${frequency}: one run could not cover a round of them`);
  return FREQUENCY_MS[frequency] * 2 ** Math.min(emptyRuns, mostDoublings(FREQUENCY_MS[frequency], round));
}

/** When a search runs next after this many runs in a row found nothing, the last of them queued at `startedAt`. */
export const slotAfterEmpty = (startedAt: Date, frequency: Frequency, emptyRuns: number, round: number): Date => new Date(slotOf(startedAt, frequency).getTime() + waitAfterEmpty(frequency, emptyRuns, round));

/** Where a search first looks for a phrase from: its look-back before it joined, or where the query it replaced left off when that is earlier or it resumes that query, at most 30 days before. */
export function firstSince({ joinedAt, lookBack, leftOffAt, resumes }: { joinedAt: Date; lookBack: LookBack; leftOffAt: Date | null; resumes: boolean | null }): Date {
  const start = joinedAt.getTime() - LOOK_BACK_MS[lookBack];
  if (leftOffAt === null) return new Date(start);
  const left = Math.max(leftOffAt.getTime(), joinedAt.getTime() - LONGEST_CATCH_UP_MS);
  return new Date(resumes ? left : Math.min(start, left));
}

/** What a query asks of a provider, in one form whatever order or case its parts came in. */
export interface QueryPlan {
  provider: QueryProvider;
  language: Language;
  text: string;
  exclusions: string[];
  sites: SiteId[];
  /** The subreddits it also looks in on their own. */
  subreddits: string[];
  frequency: Frequency;
}

/** What every query of a search shares: the language of the posts it looks for, the phrases to leave out and the subreddits to look in on their own. */
export interface Wanted {
  language: Language;
  exclusions: readonly string[];
  /** Null for a search saved before searches had them. They count only where Reddit is searched. */
  subreddits?: readonly string[] | null;
}

/** The query one buyer phrase of a search runs on one route, or on a free source, which has no sites to pick. */
export function queryPlan({ language, exclusions, subreddits }: Wanted, phrase: string, route: { provider: QueryProvider; sites: readonly SiteId[] }, frequency: Frequency): QueryPlan {
  return { provider: route.provider, language, text: normalPhrase(phrase), exclusions: sortedUnique(exclusions.map(normalPhrase)), sites: sortedUnique(route.sites), subreddits: route.sites.includes('reddit') ? sortedUnique(subreddits ?? []) : [], frequency };
}

/** The query one buyer phrase of a search runs on a free source, every `FREE_FREQUENCY`. */
export const freeQueryPlan = (wanted: Wanted, phrase: string, source: FreeSourceId): QueryPlan => queryPlan(wanted, phrase, { provider: source, sites: [] }, FREE_FREQUENCY);

/**
 * The key a query is shared by. Searches on the app's keys (`owner` null) share a query when they ask the same thing as
 * often; a workspace on its own keys keeps its own, and so does each search whose phrases rotate (`rotating` its id), since
 * its turns are its own. An English query has the key it had before searches had a language, and one with no subreddits of its own the key from before those.
 */
export function queryHash(plan: QueryPlan, owner: string | null, rotating: string | null = null): string {
  const language = plan.language === DEFAULT_LANGUAGE ? [] : [plan.language];
  const alone = plan.subreddits.length === 0 ? [] : [{ subreddits: plan.subreddits }];
  const turns = rotating === null ? [] : [{ rotating }];
  return createHash('sha256').update(JSON.stringify([owner, plan.provider, plan.text, plan.exclusions, plan.sites, plan.frequency, ...language, ...alone, ...turns])).digest('hex');
}

/** Query parameters that only say where a click came from, dropped so one post is stored once. */
const TRACKING = /^(?:utm_.*|fbclid|gclid|igsh|igshid|mc_cid|mc_eid)$/i;

/** An Instagram post or reel by its code, which its link may give after its user's name and as either kind. */
const INSTAGRAM_POST = /^\/(?:[^/]+\/)?(?:p|reel)\/([^/]+)/;

/**
 * A link as finds keep it: without its fragment or tracking parameters, the rest sorted. Its hash also ignores a
 * leading `www.`, `http` or `https` and a trailing slash, so the same post found through two links is stored once.
 * An Instagram post goes by its code alone, and an Indeed job by its key, whichever country's site it is on.
 */
export function findLink(link: string): { url: string; urlHash: string } {
  const url = new URL(link);
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
  url.searchParams.sort();
  return { url: url.href, urlHash: createHash('sha256').update(linkKey(url)).digest('hex') };
}

function linkKey(url: URL): string {
  const code = siteOf(url, ['instagram']) ? INSTAGRAM_POST.exec(url.pathname)?.[1] : undefined;
  if (code !== undefined) return `instagram.com/p/${code}`;
  const job = siteOf(url, ['indeed']) && url.searchParams.get('jk');
  if (job) return `indeed.com/viewjob?jk=${job}`;
  const host = url.hostname.replace(/^www\./, '');
  const port = url.port ? `:${url.port}` : '';
  const path = url.pathname.replace(/\/+$/, '');
  return `${host}${port}${path}${url.search}`;
}
