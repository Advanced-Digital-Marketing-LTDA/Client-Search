import type { WebsiteKind } from '../../map.js';

/** The sites where a business has a page rather than a website: social networks, link lists, booking services, directories and marketplaces. */
export const PAGE_HOSTS = [
  'facebook.com', 'fb.com', 'fb.me', 'instagram.com', 'tiktok.com', 'twitter.com', 'x.com', 'linkedin.com', 'youtube.com', 'pinterest.com', 'threads.net', 'threads.com', 'whatsapp.com', 'wa.me', 't.me',
  'linktr.ee', 'beacons.ai', 'bio.link', 'linkin.bio', 'lnk.bio', 'campsite.bio',
  'vagaro.com', 'booksy.com', 'fresha.com', 'styleseat.com', 'schedulicity.com', 'glossgenius.com', 'setmore.com', 'calendly.com', 'opentable.com', 'resy.com',
  'yelp.com', 'yellowpages.com', 'bbb.org', 'angi.com', 'thumbtack.com', 'homeadvisor.com', 'houzz.com', 'nextdoor.com', 'tripadvisor.com', 'mapquest.com',
  'doordash.com', 'ubereats.com', 'grubhub.com', 'ifood.com.br', 'etsy.com', 'google.com', 'goo.gl'
] as const;

/** What a business whose listing links to this address has on the web. */
export function websiteKindOf(website: string | null): WebsiteKind {
  if (website === null) return 'none';
  const { hostname } = new URL(website);
  return PAGE_HOSTS.some(host => hostname === host || hostname.endsWith(`.${host}`)) ? 'page' : 'own';
}
