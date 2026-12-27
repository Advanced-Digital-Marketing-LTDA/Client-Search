import { addressOf } from './address.js';
import { count } from './text.js';
import type { CompanyQuery } from './server/instagram/leads.js';
import type { LeadQuery } from './server/map/leads.js';
import type { WebsiteQuery } from './server/map/website-leads.js';

/** Where a business was found: by a search of a source, or typed in by a user as a web address. */
export const BUSINESS_SOURCES = ['google', 'instagram', 'typed'] as const;
export type BusinessSource = (typeof BUSINESS_SOURCES)[number];
/** The sources that searches go through. */
export type SearchSource = Exclude<BusinessSource, 'typed'>;

/** What a business has on the web: no website, only a page on another site, such as Facebook or a booking service, or a website of its own. */
export const WEBSITE_KINDS = ['none', 'page', 'own'] as const;
export type WebsiteKind = (typeof WEBSITE_KINDS)[number];

/** Where a workspace stands with a business. */
export const LEAD_STATUSES = ['new', 'contacted', 'hidden'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export const LEAD_STATUS_NAMES: Record<LeadStatus, string> = { new: 'New', contacted: 'Contacted', hidden: 'Hidden' };

/** How a run of a map search ended. */
export const MAP_OUTCOMES = ['done', 'crowded', 'more', 'too-large', 'no-place', 'key-refused', 'failed', 'lost', 'partial'] as const;
export type MapOutcome = (typeof MAP_OUTCOMES)[number];

/** What the user is told of how a run on the map ended, which is never `partial`. */
export const MAP_OUTCOME_TEXT: Record<Exclude<MapOutcome, 'partial'>, string> = {
  done: 'Went through the whole place.',
  crowded: 'Went through the whole place, but some spots hold more businesses than Google Maps lists. Search for a narrower kind of business to find the rest.',
  more: 'Stopped at the most businesses you set. Get more to go on from there.',
  'too-large': 'This place is too large to go through in one search. Make a search for each city or ZIP code in it.',
  'no-place': 'Google Maps finds no city, ZIP code or neighborhood by this name. Delete the search and make one for another place.',
  'key-refused': 'Google Maps turned down the key, or it cannot be read.',
  failed: 'This search could not be finished. Try again in a few minutes.',
  lost: 'The server stopped during this search. Run it again to go on from there.'
};

/** What the user is told of how a search of Instagram ended, which goes no other way. */
export const INSTAGRAM_OUTCOME_TEXT: Partial<Record<MapOutcome, string>> = {
  done: 'Went through every result Google shows for these words.',
  partial: 'Some of Google’s results could not be read. Any companies found in the rest are on your list. Search again in a few minutes to look for the others, which reads every word again.',
  'key-refused': 'PrismCrawl or Claude turned down the key or the model it was asked with, or the key cannot be read.',
  failed: 'This search could not be finished. Try again in a few minutes.',
  lost: 'The server stopped during this search. Run it again.'
};

/** What a check found of a website: a design to score; a page that took the website's place; one that keeps visitors like ClientSearch out; one that only leads to a page on another site; or none that opens, at first, and again a day later. */
export const WEBSITE_STATES = ['scored', 'lost', 'blocked', 'elsewhere', 'unreached', 'down'] as const;
export type WebsiteState = (typeof WEBSITE_STATES)[number];

/** How a check of websites ended. */
export const CHECK_OUTCOMES = ['done', 'key-refused', 'failed', 'lost'] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

/** What the user is told of how a check of websites ended. */
export const CHECK_OUTCOME_TEXT: Record<CheckOutcome, string> = {
  done: 'Checked every website.',
  'key-refused': 'Claude turned down the key, or it cannot be read.',
  failed: 'Not every website could be checked. Check again in a few minutes to go on from there.',
  lost: 'The server stopped during this check. Check again to go on from there.'
};

/** How many websites a check may look at, as its user picks. */
export const MOST_WEBSITES = [25, 50, 100, 200] as const;

/** How many businesses a run may get at most, as its user picks. Each is more than one part of the map holds, so every run gets on. */
export const MOST_BUSINESSES = [100, 200, 500, 1_000] as const;

const FIRST_LIST: LeadQuery = { website: 'without', status: 'new', search: '', reviews: 0, phone: '', page: 1 };

const FIRST_COMPANIES: CompanyQuery = { status: 'new', search: '', contact: '', page: 1 };

const FIRST_WEBSITES: WebsiteQuery = { found: 'bad', status: 'new', search: '', score: 50, phone: '', page: 1 };

/** The addresses of a list, each without what the first one leaves out, and of its button that marks a business, which comes back to it. */
const addressesOf = <Query extends object>(page: readonly string[], first: Query) => (query: Query, button?: 'mark'): string => {
  const changed = Object.entries(query).filter(([name, value]) => value !== first[name as keyof Query]);
  return addressOf(['app', ...page], { ...(button && { [`/${button}`]: '' }), ...Object.fromEntries(changed.map(([name, value]) => [name, String(value)])) });
};
/** The address of a list of businesses on Google Maps. */
export const leadsAddress = addressesOf(['map'], FIRST_LIST);
/** The address of a list of companies on Instagram. */
export const companiesAddress = addressesOf(['instagram'], FIRST_COMPANIES);
/** The address of a list of businesses by what a check found of their websites. */
export const websitesAddress = addressesOf(['map', 'websites'], FIRST_WEBSITES);

/** Where a picture of a checked website is: as a computer or as a phone shows it. */
export const pictureAddress = (website: string, view: 'desktop' | 'phone'): string => addressOf(['app', 'map', 'websites', website, view]);

const stars = (rating: number) => rating.toLocaleString('en', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
/** How a business is rated on Google Maps. */
export function reviewsOf({ rating, reviews }: { rating: number | null; reviews: number }): string {
  if (reviews === 0) return 'No reviews';
  const given = `${count(reviews)} ${reviews === 1 ? 'review' : 'reviews'}`;
  return rating === null ? given : `${stars(rating)} stars from ${given}`;
}
