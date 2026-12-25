/** A part of the web a search can be limited to: a domain and its subdomains, and optionally only paths under one prefix. */
export interface SiteFilter {
  domain: string;
  path: string | null;
}

/** The kinds of site a search can pick, in the order the builder shows them. */
export const SITE_GROUPS = { social: 'Social', jobs: 'Jobs and gigs', forums: 'Forums and Q&A', web: 'Open web' } as const;
export type SiteGroup = keyof typeof SITE_GROUPS;
export const SITE_GROUP_IDS = Object.keys(SITE_GROUPS) as SiteGroup[];

export interface Site {
  name: string;
  group: SiteGroup;
  /** Where the site's posts live. None means the whole web. */
  filters: readonly SiteFilter[];
}

const domain = (name: string): SiteFilter => ({ domain: name, path: null });
const under = (name: string, path: string): SiteFilter => ({ domain: name, path });

/** Each site a search can pick, as the scope's sites table lists them. Bluesky and Hacker News are free sources with their own readers. */
export const SITES = {
  web: { name: 'Open web', group: 'web', filters: [] },
  reddit: { name: 'Reddit', group: 'social', filters: [domain('reddit.com')] },
  x: { name: 'X', group: 'social', filters: [domain('x.com')] },
  upwork: { name: 'Upwork', group: 'jobs', filters: [domain('upwork.com')] },
  jobBoards: {
    name: 'Job and gig boards',
    group: 'jobs',
    filters: [domain('weworkremotely.com'), domain('remoteok.com'), domain('remotive.com'), domain('freelancer.com'), domain('peopleperhour.com')]
  },
  forums: { name: 'Forums and Q&A sites', group: 'forums', filters: [domain('quora.com'), domain('indiehackers.com')] },
  facebookGroups: { name: 'Public Facebook groups', group: 'social', filters: [under('facebook.com', '/groups/')] },
  linkedin: { name: 'LinkedIn posts', group: 'social', filters: [under('linkedin.com', '/posts/'), under('linkedin.com', '/feed/update/')] },
  instagram: { name: 'Instagram', group: 'social', filters: [domain('instagram.com')] },
  threads: { name: 'Threads', group: 'social', filters: [domain('threads.com'), domain('threads.net')] }
} as const satisfies Record<string, Site>;

export type SiteId = keyof typeof SITES;
export const SITE_IDS = Object.keys(SITES) as SiteId[];

/** Whether a link is on the filter's domain or one of its subdomains, under its path when it has one. */
export function onFilter(url: URL, filter: SiteFilter): boolean {
  const host = url.hostname;
  const onDomain = host === filter.domain || host.endsWith(`.${filter.domain}`);
  return onDomain && (filter.path === null || url.pathname.startsWith(filter.path));
}

/** The first of the picked sites a link belongs to; any link counts as the open web when that is picked. Null when it is on none. */
export function siteOf(url: URL, picked: readonly SiteId[]): SiteId | null {
  const site = picked.find(id => SITES[id].filters.some(filter => onFilter(url, filter)));
  if (site) return site;
  return picked.includes('web') ? 'web' : null;
}

/** The sites that are in a group. */
export const sitesIn = (group: SiteGroup, sites: readonly SiteId[] = SITE_IDS) => sites.filter(id => SITES[id].group === group);

/** How much one call to a provider can be limited to. */
export interface SiteLimits {
  /** How many site filters one call takes; null when one call takes them all. */
  sitesPerCall: number | null;
  /** Whether its site filter takes paths, such as facebook.com/groups/; if not, calls filter by domain and paths are checked on the results. */
  paths: boolean;
}

/** The sites' filters once each, by domain where the provider takes no paths. */
function filtersOf({ paths }: SiteLimits, sites: readonly SiteId[]): SiteFilter[] {
  const filters = new Map<string, SiteFilter>();
  for (const filter of sites.flatMap(id => SITES[id].filters)) {
    const kept = paths ? filter : { domain: filter.domain, path: null };
    const key = JSON.stringify([kept.domain, kept.path]);
    if (!filters.has(key)) filters.set(key, kept);
  }
  return [...filters.values()];
}

/** The filters in groups of at most `size`. */
function inGroups(filters: readonly SiteFilter[], size: number): SiteFilter[][] {
  return Array.from({ length: Math.ceil(filters.length / size) }, (_, at) => filters.slice(at * size, (at + 1) * size));
}

/** What each call a provider is asked for covers: one site, one group of sites, or all of them. The open web is always a call of its own. */
export function callFor({ sitesPerCall }: SiteLimits): 'site' | 'group' | 'all' {
  if (sitesPerCall === null) return 'all';
  return sitesPerCall === 1 ? 'site' : 'group';
}

/**
 * The site filters of each call a search takes on a provider: its sites' filters in groups as large as one call takes,
 * by domain where the provider takes no paths, and one call with no site filter when the open web is picked. A call
 * returns only so many results, so social, job and forum sites each get calls of their own, unless the provider takes
 * every site but the open web in one.
 */
export function siteGroups(adapter: SiteLimits, sites: readonly SiteId[]): SiteFilter[][] {
  const { sitesPerCall } = adapter;
  const all = filtersOf(adapter, sites);
  const limited = sitesPerCall === null ? inGroups(all, Math.max(1, all.length)) : SITE_GROUP_IDS.flatMap(group => inGroups(filtersOf(adapter, sitesIn(group, sites)), sitesPerCall));
  return sites.includes('web') ? [...limited, []] : limited;
}
