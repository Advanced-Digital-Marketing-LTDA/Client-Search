import { onFilter, type SiteFilter } from './sites.js';

/** A place people post in and expect others to take part before they sell: a subreddit, a group, or a whole site without either. */
export interface Community {
  name: string;
  url: string;
  /** Its own rules, or those of its site; null for a site whose rules have no public page. */
  rulesUrl: string | null;
  /** How many ordinary interactions go before each sales reply where it counts them, until the user picks another number. */
  ratio: number;
  /** The part of the web its posts are on. */
  filter: SiteFilter;
  /** The group's own name in its address, or null for a whole site. */
  group: string | null;
}

/** Where a community counts what its user does: a subreddit alone, and any other on the whole site or network it is on, with the others there. */
export interface Platform {
  key: string;
  name: string;
}

/** Reddit's own rule of thumb. */
const REDDIT_RATIO = 9;
/** Keeps sales replies at about 17% of what a user writes. */
const OTHER_RATIO = 5;

/** The sites whose posts are in groups with an address of their own, by the start of that address. */
const GROUPED = [
  { domain: 'reddit.com', platform: 'Reddit', start: '/r/', name: (group: string) => `r/${group}`, rules: 'about/rules/', ratio: REDDIT_RATIO },
  { domain: 'facebook.com', platform: 'Facebook', start: '/groups/', name: (group: string) => `Facebook group ${group}`, rules: 'about/', ratio: OTHER_RATIO },
  { domain: 'linkedin.com', platform: 'LinkedIn', start: '/groups/', name: (group: string) => `LinkedIn group ${group}`, rules: '', ratio: OTHER_RATIO }
] as const;

/** The sites that are one community each. A second domain is another name of the first. */
const WHOLE = [
  { domains: ['x.com', 'twitter.com'], name: 'X', rules: 'https://help.x.com/en/rules-and-policies/x-rules' },
  { domains: ['linkedin.com'], name: 'LinkedIn', rules: 'https://www.linkedin.com/legal/professional-community-policies' },
  { domains: ['instagram.com'], name: 'Instagram', rules: 'https://transparency.meta.com/policies/community-standards/' },
  { domains: ['threads.com', 'threads.net'], name: 'Threads', rules: 'https://transparency.meta.com/policies/community-standards/' },
  { domains: ['bsky.app'], name: 'Bluesky', rules: 'https://bsky.social/about/support/community-guidelines' },
  { domains: ['news.ycombinator.com'], name: 'Hacker News', rules: 'https://news.ycombinator.com/newsguidelines.html' },
  { domains: ['quora.com'], name: 'Quora', rules: 'https://help.quora.com/hc/en-us/articles/360000470706-Platform-Policies' },
  { domains: ['indiehackers.com'], name: 'Indie Hackers', rules: null }
] as const;

/** The names of the platforms that are one site, by its domain. */
const SITE_PLATFORMS = new Map<string, string>([...GROUPED.map(({ domain, platform }) => [domain, platform] as const), ...WHOLE.map(({ domains, name }) => [domains[0], name] as const)]);
/** The domains of the platforms that are one site. A community anywhere else is a Mastodon server. */
export const PLATFORM_DOMAINS: readonly string[] = [...SITE_PLATFORMS.keys()];
/** All Mastodon servers are one platform. */
export const MASTODON: Platform = { key: 'mastodon', name: 'Mastodon' };

/** The lowest score of a find that stealth mode locks. A lower one stays open, and a sales reply to it leaves the count as it is. */
export const LOCKED_FROM = 50;

/** The site whose groups each count alone. */
export const COUNTS_ALONE = 'reddit.com';

/** The platform of the community a key names. */
export function platformOf(key: string): Platform {
  if (key.startsWith(`${COUNTS_ALONE}/`)) return { key, name: communityOf(key).name };
  const domain = key.replace(/\/.*/, '');
  const name = SITE_PLATFORMS.get(domain);
  return name === undefined ? MASTODON : { key: domain, name };
}

/** Whether a text is the key of a platform. A subreddit's name is in lower case there. */
export function isPlatform(key: string): boolean {
  if (key === MASTODON.key) return true;
  const start = `${COUNTS_ALONE}/r/`;
  if (!key.startsWith(start)) return key !== COUNTS_ALONE && SITE_PLATFORMS.has(key);
  return key === key.toLowerCase() && GROUP_NAME.test(key.slice(start.length));
}

/** A group's name as the grouped sites write it. A subreddit called u_ and a name is one user's own page. */
const GROUP_NAME = /^(?!u_)[\w.-]{1,100}$/;
/** Where the whole sites keep their job ads, on which a pitch is expected; on X, /jobs/status/ holds the posts of a user called jobs. */
const JOBS = /^\/jobs(?:$|\/(?!status\/))/;

const isOn = (url: URL, domain: string) => onFilter(url, { domain, path: null });

/**
 * The key of the community a post is in, such as reddit.com/r/pools or x.com, or null for one in none: on a job board or
 * marketplace, where a pitch is expected, or on another site. A Mastodon server is a community, whatever its address.
 */
export function communityKey({ url: link, site }: { url: string; site: string }): string | null {
  const url = new URL(link);
  const onGrouped = GROUPED.filter(({ domain }) => isOn(url, domain));
  const place = onGrouped.find(({ start }) => url.pathname.startsWith(start));
  if (place) {
    // The sites take a group's name in any case.
    const name = url.pathname.slice(place.start.length).replace(/\/.*/, '').toLowerCase();
    return GROUP_NAME.test(name) ? `${place.domain}${place.start}${name}` : null;
  }
  const whole = WHOLE.find(({ domains }) => domains.some(domain => isOn(url, domain)));
  if (whole) return JOBS.test(url.pathname) ? null : whole.domains[0];
  // Such as a Reddit user's page a post on Mastodon links to.
  return site === 'mastodon' && onGrouped.length === 0 ? url.hostname : null;
}

/** Whether a link is in the community a key names. A Mastodon server's key is its host, which no other community's is. */
export const isIn = (key: string, url: string): boolean => communityKey({ url, site: 'mastodon' }) === key;

/** The community a key names. */
export function communityOf(key: string): Community {
  const slash = key.indexOf('/');
  const domain = slash < 0 ? key : key.slice(0, slash);
  if (slash >= 0) {
    const grouped = GROUPED.find(each => each.domain === domain && key.startsWith(each.start, slash));
    if (!grouped) throw new Error(`No community has the key ${key}`);
    const path = `${key.slice(slash)}/`;
    const url = new URL(path, `https://www.${domain}`);
    const group = key.slice(slash + grouped.start.length);
    return { name: grouped.name(group), url: url.href, rulesUrl: new URL(grouped.rules, url).href, ratio: grouped.ratio, filter: { domain, path }, group };
  }
  const url = new URL(`https://${domain}`);
  const whole = WHOLE.find(({ domains }) => domains[0] === domain);
  return { name: whole?.name ?? domain, url: url.href, rulesUrl: whole ? whole.rules : new URL('/about', url).href, ratio: OTHER_RATIO, filter: { domain, path: null }, group: null };
}
