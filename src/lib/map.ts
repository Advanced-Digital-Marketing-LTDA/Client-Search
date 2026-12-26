import { addressOf } from './address.js';
import type { LeadQuery } from './server/map/leads.js';

/** Where a business was found: in a search, or typed in by a user as a web address. */
export const BUSINESS_SOURCES = ['google', 'instagram', 'typed'] as const;

/** What a business has on the web: no website, only a page on another site, such as Facebook or a booking service, or a website of its own. */
export const WEBSITE_KINDS = ['none', 'page', 'own'] as const;
export type WebsiteKind = (typeof WEBSITE_KINDS)[number];

/** Where a workspace stands with a business. */
export const LEAD_STATUSES = ['new', 'contacted', 'hidden'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export const LEAD_STATUS_NAMES: Record<LeadStatus, string> = { new: 'New', contacted: 'Contacted', hidden: 'Hidden' };

/** How a run of a map search ended. */
export const MAP_OUTCOMES = ['done', 'crowded', 'more', 'too-large', 'no-place', 'key-refused', 'failed', 'lost'] as const;
export type MapOutcome = (typeof MAP_OUTCOMES)[number];

/** What the user is told of how a run ended. */
export const MAP_OUTCOME_TEXT: Record<MapOutcome, string> = {
  done: 'Went through the whole place.',
  crowded: 'Went through the whole place, but some spots hold more businesses than Google Maps lists. Search for a narrower kind of business to find the rest.',
  more: 'Stopped at the most businesses you set. Get more to go on from there.',
  'too-large': 'This place is too large to go through in one search. Make a search for each city or ZIP code in it.',
  'no-place': 'Google Maps finds no city, ZIP code or neighborhood by this name. Delete the search and make one for another place.',
  'key-refused': 'Google Maps turned down the key, or it cannot be read.',
  failed: 'This search could not be finished. Try again in a few minutes.',
  lost: 'The server stopped during this search. Run it again to go on from there.'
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
  failed: 'This check could not be finished. Check again in a few minutes to go on from there.',
  lost: 'The server stopped during this check. Check again to go on from there.'
};

/** How many websites a check may look at, as its user picks. */
export const MOST_WEBSITES = [25, 50, 100, 200] as const;

/** How many businesses a run may get at most, as its user picks. Each is more than one part of the map holds, so every run gets on. */
export const MOST_BUSINESSES = [100, 200, 500, 1_000] as const;

const FIRST_LIST: LeadQuery = { website: 'without', status: 'new', search: '', reviews: 0, phone: '', page: 1 };

/** The address of a list of businesses, without what the first one leaves out, or of its button that marks one, which comes back to it. */
export function leadsAddress(query: LeadQuery, button?: 'mark'): string {
  const changed = Object.entries(query).filter(([name, value]) => value !== FIRST_LIST[name as keyof LeadQuery]);
  return addressOf(['app', 'map'], { ...(button && { [`/${button}`]: '' }), ...Object.fromEntries(changed.map(([name, value]) => [name, String(value)])) });
}
