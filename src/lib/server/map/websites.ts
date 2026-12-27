import type { WebsiteKind } from '../../map.js';
import { SITES, type Site } from '../../search/sites.js';

/** The sites where a business has a page rather than a website: social networks, link lists, booking services, directories and marketplaces. */
export const PAGE_HOSTS = [
  'facebook.com', 'fb.com', 'fb.me', 'instagram.com', 'tiktok.com', 'twitter.com', 'x.com', 'linkedin.com', 'youtube.com', 'pinterest.com', 'threads.net', 'threads.com', 'whatsapp.com', 'wa.me', 't.me',
  'linktr.ee', 'beacons.ai', 'bio.link', 'linkin.bio', 'lnk.bio', 'campsite.bio',
  'vagaro.com', 'booksy.com', 'fresha.com', 'styleseat.com', 'schedulicity.com', 'glossgenius.com', 'setmore.com', 'calendly.com', 'opentable.com', 'resy.com',
  'yelp.com', 'yellowpages.com', 'bbb.org', 'angi.com', 'thumbtack.com', 'homeadvisor.com', 'houzz.com', 'nextdoor.com', 'tripadvisor.com', 'mapquest.com',
  'doordash.com', 'ubereats.com', 'grubhub.com', 'ifood.com.br', 'etsy.com', 'google.com', 'goo.gl'
] as const;

/** Whether a host is one of these or under it. It may end in the dot of a full name, which leads to the same place. */
const isOn = (hostname: string, hosts: readonly string[]) => hosts.some(host => `.${hostname.replace(/\.$/, '')}`.endsWith(`.${host}`));

/** What a business whose listing links to this address has on the web. */
export function websiteKindOf(website: string | null): WebsiteKind {
  if (website === null) return 'none';
  return isOn(new URL(website).hostname, PAGE_HOSTS) ? 'page' : 'own';
}

/** The hosts ClientSearch never opens: the platforms it searches and the sites a business only has a page on. Google's own is left, since websites show its maps. */
const NEVER_OPENED = [...PAGE_HOSTS.filter(host => host !== 'google.com'), ...Object.values<Site>(SITES).flatMap(({ filters }) => filters.map(({ domain }) => domain))];
export const neverOpened = (host: string): boolean => isOn(host, NEVER_OPENED);
