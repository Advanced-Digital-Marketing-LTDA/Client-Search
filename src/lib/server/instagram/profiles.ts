import { onFilter, SITES } from '../../search/sites.js';
import type { GoogleResult } from '../search/providers/prismcrawl.js';
import { emailIn, phoneIn } from './contacts.js';

/** A company's Instagram account, as search results show it. */
export interface InstagramCompany {
  /** Its username, in lower case. */
  handle: string;
  /** Whether its profile was found, rather than only its posts. */
  isProfile: boolean;
  /** The name its profile shows, or null when it shows none or only its posts were found. */
  name: string | null;
  /** The title and text of the result it was read from. */
  title: string;
  text: string;
  phone: string | null;
  email: string | null;
}

/** Where accounts are. */
const HOSTS = new Set(['instagram.com', 'www.instagram.com']);
/** Instagram's own pages, which stand where a username would. */
const OWN_PAGES = new Set(['about', 'accounts', 'api', 'developer', 'direct', 'directory', 'explore', 'legal', 'locations', 'p', 'popular', 'privacy', 'reel', 'reels', 'stories', 'tv', 'web']);
const POSTS = new Set(['p', 'reel', 'tv']);
const USERNAME = /^[\w.]{1,30}$/;

/** Whether a link is on Instagram or one of its own sites, such as its help pages. */
export const onInstagram = (url: string) => SITES.instagram.filters.some(filter => onFilter(new URL(url), filter));

/** The account a link names, by its profile or by one of its posts, or null when it names none. */
function accountOf(url: string): { handle: string; isProfile: boolean } | null {
  const { hostname, pathname } = new URL(url);
  if (!HOSTS.has(hostname)) return null;
  const [handle = '', kind, post] = pathname.split('/').filter(part => part !== '');
  if (!USERNAME.test(handle) || OWN_PAGES.has(handle.toLowerCase())) return null;
  const isProfile = kind === undefined;
  const isPost = post !== undefined && POSTS.has(String(kind));
  return isProfile || isPost ? { handle: handle.toLowerCase(), isProfile } : null;
}

/** The name in a profile's title, which reads "Name (@username) • Instagram photos and videos" or the start of it. */
const nameIn = (title: string) => title.replace(/\(@.*$/, '').replace(/•[^•]*Instagram.*$/, '').trim() || null;

/** The company a search result shows, or null when its link names no account. */
export function companyIn({ url, title, snippet }: GoogleResult): InstagramCompany | null {
  const account = accountOf(url);
  if (account === null) return null;
  return { ...account, name: account.isProfile ? nameIn(title) : null, title, text: snippet, phone: phoneIn(snippet) ?? phoneIn(title), email: emailIn(snippet) ?? emailIn(title) };
}

/** One account's two results as one company: told by its profile, with the name and contacts either shows. */
function merged(known: InstagramCompany, next: InstagramCompany): InstagramCompany {
  const told = !known.isProfile && next.isProfile ? next : known;
  return { ...told, name: told.name ?? next.name, phone: known.phone ?? next.phone, email: known.email ?? next.email };
}

/** The companies search results show, each account once, in the order they were first found. */
export function companiesIn(results: readonly GoogleResult[]): InstagramCompany[] {
  const companies = new Map<string, InstagramCompany>();
  for (const result of results) {
    const company = companyIn(result);
    if (company === null) continue;
    const known = companies.get(company.handle);
    companies.set(company.handle, known === undefined ? company : merged(known, company));
  }
  return [...companies.values()];
}
