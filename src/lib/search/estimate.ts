import { siteGroups, type SiteId, type SiteLimits } from './sites.js';

/** The days a month of an estimate has. */
export const MONTH_DAYS = 30;
const MONTH_MS = MONTH_DAYS * 86_400_000;

/** A paid provider as an estimate counts it: how its calls are limited, the sites it searches, and its credits. */
export interface EstimatedProvider extends SiteLimits {
  id: string;
  /** The only sites it searches, or null for any. */
  sites: readonly SiteId[] | null;
  perCall: number;
  /** Credits for each X post it reads. */
  perPost: number;
}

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
  /** Credits for each X post read; zero when no provider that has a picked site charges for them. */
  perPost: number;
  providers: ProviderEstimate[];
}

/** What a search takes in a month of `MONTH_DAYS` days: each run asks each provider for each phrase, in as many calls as its sites need. */
export function monthlyEstimate(search: { phrases: number; everyMs: number; providers: readonly EstimatedProvider[]; sites: readonly SiteId[] }): Estimate {
  const runs = MONTH_MS / search.everyMs;
  const routes = routesFor(search.providers, search.sites);
  const providers = routes.map(({ provider, sites }) => {
    const searchesPerRun = search.phrases * siteGroups(provider, sites).length;
    return { id: provider.id, searchesPerRun, creditsPerRun: searchesPerRun * provider.perCall, searches: runs * searchesPerRun };
  });
  const sum = (of: (each: ProviderEstimate) => number) => providers.reduce((total, each) => total + of(each), 0);
  return {
    runs,
    searches: sum(each => each.searches),
    credits: runs * sum(each => each.creditsPerRun),
    perPost: Math.max(0, ...routes.filter(({ sites }) => sites.length > 0).map(({ provider }) => provider.perPost)),
    providers
  };
}
