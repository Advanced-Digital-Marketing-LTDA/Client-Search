/** A part of the web a search can be limited to: a domain and its subdomains, and optionally only paths under one prefix. */
export interface SiteFilter {
  domain: string;
  path: string | null;
}

export interface Site {
  name: string;
  /** Where the site's posts live. None means the whole web. */
  filters: readonly SiteFilter[];
}

const domain = (name: string): SiteFilter => ({ domain: name, path: null });
const under = (name: string, path: string): SiteFilter => ({ domain: name, path });

/** Each site a search can pick, as the scope's sites table lists them. Bluesky and Hacker News are free sources with their own readers. */
export const SITES = {
  web: { name: 'Open web', filters: [] },
  reddit: { name: 'Reddit', filters: [domain('reddit.com')] },
  x: { name: 'X', filters: [domain('x.com')] },
  upwork: { name: 'Upwork', filters: [domain('upwork.com')] },
  jobBoards: {
    name: 'Job and gig boards',
    filters: [domain('weworkremotely.com'), domain('remoteok.com'), domain('remotive.com'), domain('freelancer.com'), domain('peopleperhour.com')]
  },
  forums: { name: 'Forums and Q&A sites', filters: [domain('quora.com'), domain('indiehackers.com')] },
  facebookGroups: { name: 'Public Facebook groups', filters: [under('facebook.com', '/groups/')] },
  linkedin: { name: 'LinkedIn posts', filters: [under('linkedin.com', '/posts/'), under('linkedin.com', '/feed/update/')] },
  instagram: { name: 'Instagram', filters: [domain('instagram.com')] },
  threads: { name: 'Threads', filters: [domain('threads.com'), domain('threads.net')] }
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

/** How much one call to a provider can be limited to. */
export interface SiteLimits {
  /** How many site filters one call takes; null when one call takes them all. */
  sitesPerCall: number | null;
  /** Whether its site filter takes paths, such as facebook.com/groups/; if not, calls filter by domain and paths are checked on the results. */
  paths: boolean;
}

/**
 * The site filters of each call a search takes on a provider: its sites' filters in groups as large as one call takes,
 * by domain where the provider takes no paths, and one call with no site filter when the open web is picked.
 */
export function siteGroups(adapter: SiteLimits, sites: readonly SiteId[]): SiteFilter[][] {
  const filters: SiteFilter[] = [];
  const seen = new Set<string>();
  for (const filter of sites.flatMap(id => SITES[id].filters)) {
    const kept = adapter.paths ? filter : { domain: filter.domain, path: null };
    const key = JSON.stringify([kept.domain, kept.path]);
    if (seen.has(key)) continue;
    seen.add(key);
    filters.push(kept);
  }
  const size = adapter.sitesPerCall ?? filters.length;
  const groups: SiteFilter[][] = [];
  for (let start = 0; start < filters.length; start += size) groups.push(filters.slice(start, start + size));
  if (sites.includes('web')) groups.push([]);
  return groups;
}
