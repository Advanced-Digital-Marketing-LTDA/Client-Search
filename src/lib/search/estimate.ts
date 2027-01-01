import { normalPhrase, phrasesIn, sortedUnique } from './phrases.js';
import { siteGroups, siteOfFilter, SITES, type SiteFilter, type SiteId, type SiteLimits } from './sites.js';
import { subredditIn } from './subreddits.js';

/** The days a month of an estimate has. */
export const MONTH_DAYS = 30;
const DAY_MS = 86_400_000;
const MONTH_MS = MONTH_DAYS * DAY_MS;

/** The credits of a call to each site, on a provider where they differ. */
export type CreditsBySite = Partial<Record<SiteId, number>>;

/** A paid provider as an estimate counts it: how its calls are limited, the sites it searches, and its credits. */
export interface EstimatedProvider extends SiteLimits {
  id: string;
  /** The only sites it searches, or null for any. */
  sites: readonly SiteId[] | null;
  /** Credits for each call to sites: the same for all, or by the site, for each the provider searches. */
  perCall: number | CreditsBySite;
  /** Credits for each call to the open web. */
  perOpenCall: number;
  /** Credits for each X post it reads. */
  perPost: number;
}

/** The credits of one call with these site filters, which are all of one site where the credits differ by site. */
function creditsOfCall({ perCall, perOpenCall }: Pick<EstimatedProvider, 'perCall' | 'perOpenCall'>, [filter]: readonly SiteFilter[]): number {
  if (filter === undefined) return perOpenCall;
  if (typeof perCall === 'number') return perCall;
  const credits = perCall[siteOfFilter(filter)];
  if (credits === undefined) throw new Error(`No credits are set for a call to ${filter.domain}`);
  return credits;
}

/** What a call takes on each site, by the site's name, on a provider where that differs, or null where it does not. */
export const creditsBySite = (perCall: EstimatedProvider['perCall']): { name: string; credits: number }[] | null => (typeof perCall === 'number' ? null : (Object.entries(perCall) as [SiteId, number][]).map(([id, credits]) => ({ name: SITES[id].name, credits })));

/** The most a call to a site takes on a provider. */
export const mostPerCall = (perCall: EstimatedProvider['perCall']): number => (typeof perCall === 'number' ? perCall : Math.max(...Object.values(perCall)));

/** The credits a provider's calls take, given the site filters of each; one with none searches the open web. */
export const callCredits = (provider: Pick<EstimatedProvider, 'perCall' | 'perOpenCall'>, groups: readonly (readonly SiteFilter[])[]) => groups.reduce((sum, filters) => sum + creditsOfCall(provider, filters), 0);

/**
 * Where a search looks on each picked provider. A provider that searches only some sites, as xAI does X, takes those,
 * and the others leave them to it. A provider that is left with no picked site has none.
 */
export function routesFor<P extends Pick<EstimatedProvider, 'sites'>>(providers: readonly P[], picked: readonly SiteId[]): { provider: P; sites: SiteId[] }[] {
  const special = new Set(providers.flatMap(provider => provider.sites ?? []));
  return providers.map(provider => ({ provider, sites: picked.filter(site => provider.sites?.includes(site) ?? !special.has(site)) }));
}

export interface ProviderEstimate {
  id: string;
  searchesPerRun: number;
  creditsPerRun: number;
  searches: number;
}

export interface Estimate {
  runs: number;
  searches: number;
  /** Without the X posts read, which no one knows before a search runs. */
  credits: number;
  /** Credits each time the search runs, without X posts. */
  creditsPerRun: number;
  /** Credits a day, or a week for a search that runs less often than daily, without X posts. */
  period: { name: 'day' | 'week'; credits: number };
  /** Credits for each X post read; zero when no provider that has a picked site charges for them. */
  perPost: number;
  providers: ProviderEstimate[];
}

/** What a preview found on one platform: how many posts, how many of them it scored, and the scores of those that pay enough. */
export interface GroupFound {
  found: number;
  scored: number;
  scores: readonly number[];
}

/** Whether Claude scored none of the posts of some platform, which leaves nothing to estimate by. */
export const hasUnscored = (groups: readonly GroupFound[]) => groups.some(({ scored }) => scored === 0);

/**
 * About how many finds a month a search brings at a lowest score, from a preview of its look-back. A preview scores
 * about as many posts of each platform however many it found there, so each counts by its own share. Null when it
 * found none, or scored none of a platform's.
 */
export function expectedFinds({ groups, days }: { groups: readonly GroupFound[]; days: number }, minScore: number): number | null {
  if (groups.length === 0 || hasUnscored(groups)) return null;
  const reaching = groups.reduce((sum, { found, scored, scores }) => sum + (found * scores.filter(score => score >= minScore).length) / scored, 0);
  return Math.round((reaching / days) * MONTH_DAYS);
}

/** What a search asks its engines for and what its finds are scored against, as the builder's fields hold it. */
interface Asked {
  language: string;
  sells: string;
  offer: string;
  audience: string;
  painPoints: string;
  charges: string;
  minBudgets: string;
  phrases: string;
  exclusions: string;
  sites: readonly string[];
  subreddits: string;
  providers: readonly string[];
}

/** The subreddits a search looks in on their own, however each is written, and any line that names none as it is. */
const subredditsAsked = ({ sites, subreddits }: Asked) => (sites.includes('reddit') ? phrasesIn(subreddits).map(line => subredditIn(line) ?? normalPhrase(line)) : []);

/** Whether two searches ask their engines for the same posts in the same language and score them against the same offer of the same kind, for the same audience and pain points, charged for alike and with the same smallest budgets, whatever their look-back, schedule and lowest score. A preview tells what to expect only of a search that does. */
export function asksTheSame(one: Asked, other: Asked): boolean {
  const lists = (search: Asked) => [...[search.painPoints, search.minBudgets, search.phrases, search.exclusions].map(text => phrasesIn(text).map(normalPhrase)), subredditsAsked(search), search.sites, search.providers].map(list => new Set(list));
  const others = lists(other);
  const texts = ['language', 'sells', 'offer', 'audience', 'charges'] as const;
  return texts.every(field => one[field].trim() === other[field].trim()) && lists(one).every((list, at) => list.size === others[at]!.size && [...list].every(item => others[at]!.has(item)));
}

/** How many of its phrases a search asks its engines for each time it runs: one while they rotate. */
export const phrasesEachRun = (phrases: number, rotates: boolean) => (rotates ? Math.min(phrases, 1) : phrases);

/** What a search takes in a month of `MONTH_DAYS` days: each run asks each provider for each of its `phrases`, in as many calls as its sites need. */
export function monthlyEstimate(search: { phrases: number; everyMs: number; providers: readonly EstimatedProvider[]; sites: readonly SiteId[]; subreddits?: readonly string[] }): Estimate {
  const runs = MONTH_MS / search.everyMs;
  const routes = routesFor(search.providers, search.sites);
  const providers = routes.map(({ provider, sites }) => {
    const groups = siteGroups(provider, sites, search.subreddits);
    const searchesPerRun = search.phrases * groups.length;
    return { id: provider.id, searchesPerRun, creditsPerRun: search.phrases * callCredits(provider, groups), searches: runs * searchesPerRun };
  });
  const sum = (of: (each: ProviderEstimate) => number) => providers.reduce((total, each) => total + of(each), 0);
  const creditsPerRun = sum(each => each.creditsPerRun);
  const [name, periodMs] = search.everyMs > DAY_MS ? (['week', 7 * DAY_MS] as const) : (['day', DAY_MS] as const);
  return {
    runs,
    searches: sum(each => each.searches),
    credits: runs * creditsPerRun,
    creditsPerRun,
    period: { name, credits: (periodMs / search.everyMs) * creditsPerRun },
    perPost: Math.max(0, ...routes.filter(({ sites }) => sites.length > 0).map(({ provider }) => provider.perPost)),
    providers
  };
}

/** The credits each query of a search takes in a month. */
export type QueryCredits = Record<string, number>;

/**
 * What a search's queries take in a month, each under what it asks. A workspace's searches that ask the same thing of
 * the same provider as often share one query, which takes its credits once. One whose phrases rotate, `rotating` its id,
 * shares none, and each run takes the credits of one phrase on each provider.
 */
export function queryCredits(search: { language: string; phrases: readonly string[]; exclusions: readonly string[]; everyMs: number; providers: readonly EstimatedProvider[]; sites: readonly SiteId[]; subreddits?: readonly string[]; rotating: string | null }): QueryCredits {
  const { language, phrases, everyMs, providers, rotating } = search;
  const exclusions = sortedUnique(search.exclusions.map(normalPhrase));
  return Object.fromEntries(
    routesFor(providers, search.sites).flatMap(({ provider, sites }) => {
      const credits = (MONTH_MS / everyMs) * callCredits(provider, siteGroups(provider, sites, search.subreddits));
      const alone = sites.includes('reddit') ? sortedUnique(search.subreddits ?? []) : [];
      if (rotating !== null) return phrases.slice(0, 1).map(() => [JSON.stringify([provider.id, { rotating }]), credits]);
      return phrases.map(phrase => [JSON.stringify([provider.id, language, normalPhrase(phrase), exclusions, sortedUnique(sites), alone, everyMs]), credits]);
    })
  );
}

/** The credits searches take together, with a query they share counted once. */
export const creditsTogether = (...searches: readonly QueryCredits[]) => Object.values<number>(Object.assign({}, ...searches)).reduce((sum, credits) => sum + credits, 0);
