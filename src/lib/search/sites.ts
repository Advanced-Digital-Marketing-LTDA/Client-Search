import type { FreeSourceId } from '../server/sources/source.js';
import { subredditPath } from './subreddits.js';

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
  indeed: { name: 'Indeed', group: 'jobs', filters: [under('indeed.com', '/viewjob')] },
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

/** Each platform a find can be on: the sites a search can pick and the free sources. */
export type PlatformId = SiteId | FreeSourceId;
const FREE_NAMES: Record<FreeSourceId, string> = { bluesky: 'Bluesky', hackernews: 'Hacker News', mastodon: 'Mastodon' };
/** What each platform is called, in alphabetical order. */
export const PLATFORMS = ([...SITE_IDS.map(id => ({ id, name: SITES[id].name })), ...Object.entries(FREE_NAMES).map(([id, name]) => ({ id, name }))] as { id: PlatformId; name: string }[]).sort((one, other) => one.name.localeCompare(other.name, 'en'));
export const PLATFORM_IDS = PLATFORMS.map(({ id }) => id);

/** What the platform a find is kept under is called. */
export function platformName(site: string): string {
  const platform = PLATFORMS.find(({ id }) => id === site);
  if (!platform) throw new Error(`Unknown platform: ${site}`);
  return platform.name;
}

/** Whether a path is another one or goes on below it, so /viewjobs is not under /viewjob. */
const isUnder = (pathname: string, path: string) => pathname === path || pathname.startsWith(path.endsWith('/') ? path : `${path}/`);

/** Whether a link is on the filter's domain or one of its subdomains, under its path when it has one. */
export function onFilter(url: URL, filter: SiteFilter): boolean {
  const host = url.hostname;
  const onDomain = host === filter.domain || host.endsWith(`.${filter.domain}`);
  return onDomain && (filter.path === null || isUnder(url.pathname, filter.path));
}

/** The site a link is on when that is picked, or, when the open web is, whichever site it is on, with any other link as the open web. Null when it is on none. */
export function siteOf(url: URL, picked: readonly SiteId[]): SiteId | null {
  const open = picked.includes('web');
  const site = (open ? SITE_IDS : picked).find(id => SITES[id].filters.some(filter => onFilter(url, filter)));
  return site ?? (open ? 'web' : null);
}

/** The site a call's filter is of. */
export const siteOfFilter = ({ domain, path }: SiteFilter): SiteId => siteOf(new URL(`https://${domain}${path ?? '/'}`), SITE_IDS)!;

/** The sites that are in a group. */
export const sitesIn = (group: SiteGroup) => SITE_IDS.filter(id => SITES[id].group === group);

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

/** The items in groups of at most `size`, in their order. */
export function inGroups<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, at) => items.slice(at * size, (at + 1) * size));
}

/** What each call a provider is asked for covers: one domain or path, one platform, or all of them. The open web is always a call of its own. */
export function callFor({ sitesPerCall }: SiteLimits): 'site' | 'platform' | 'all' {
  if (sitesPerCall === null) return 'all';
  return sitesPerCall === 1 ? 'site' : 'platform';
}

/**
 * The site filters of each call a search takes on a provider: each site's filters in groups as large as one call takes,
 * by domain where the provider takes no paths, and one call with no site filter when the open web is picked. A call
 * returns only so many results, so no site shares one with another, whose posts could take them all up, unless the
 * provider takes every site but the open web in one. Where Reddit is picked, each of the subreddits gets a call of its
 * own besides, with its path also for a provider that takes none.
 */
export function siteGroups(adapter: SiteLimits, sites: readonly SiteId[], subreddits: readonly string[] = []): SiteFilter[][] {
  const { sitesPerCall } = adapter;
  const all = filtersOf(adapter, sites);
  const limited = sitesPerCall === null ? inGroups(all, Math.max(1, all.length)) : sites.flatMap(site => inGroups(filtersOf(adapter, [site]), sitesPerCall));
  const alone = sites.includes('reddit') ? subreddits.map(name => [under('reddit.com', subredditPath(name))]) : [];
  return [...limited, ...alone, ...(sites.includes('web') ? [[]] : [])];
}
