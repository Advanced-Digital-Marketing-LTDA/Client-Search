import { z } from 'zod';
import { AnswerUnusable } from './http.js';
import type { Credentials } from '../providers/registry.js';
import { LANGUAGE_NAMES, type Language } from '../../search/languages.js';
import type { SiteFilter, SiteId, SiteLimits } from '../../search/sites.js';
import type { Published, Window, WindowSupport } from './window.js';

/** The providers that run searches; the others are for scoring and alerts. */
export type SearchProviderId = 'perplexity' | 'xai' | 'brightdata' | 'dataforseo' | 'gemini' | 'parallel' | 'youcom' | 'brave' | 'tavily' | 'exa' | 'apify';

/** The providers whose use is counted by the day: those that run searches, and Google Maps and PrismCrawl, which find businesses. Job searches on PrismCrawl are counted as `openings`. */
export type UsedProvider = SearchProviderId | 'googlemaps' | 'prismcrawl' | 'openings' | 'websites';

/** Where each provider is called. Production uses SEARCH_ENDPOINTS; tests point these at local stand-ins. */
export interface SearchEndpoints {
  perplexity: string;
  xai: string;
  brightdata: string;
  dataforseo: string;
  gemini: string;
  /** The origin of the links Gemini's results go through before reaching the page; only Google's redirect is read. */
  geminiRedirect: string;
  parallel: string;
  youcom: string;
  brave: string;
  tavily: string;
  exa: string;
  /** Where Apify runs scrapers; each one's name comes after it. */
  apify: string;
  /** The origin of Google's Places API. */
  googlemaps: string;
  prismcrawl: string;
  /** Google Jobs on PrismCrawl. */
  openings: string;
}

export const SEARCH_ENDPOINTS: SearchEndpoints = {
  perplexity: 'https://api.perplexity.ai/search',
  xai: 'https://api.grok.com/v1/responses',
  brightdata: 'https://api.brightdata.com/request',
  dataforseo: 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
  geminiRedirect: 'https://vertexaisearch.cloud.google.com',
  parallel: 'https://api.parallel.ai/v1/search',
  youcom: 'https://ydc-index.io/v1/search',
  brave: 'https://api.search.brave.com/res/v1/web/search',
  tavily: 'https://api.tavily.com/search',
  exa: 'https://api.exa.ai/search',
  apify: 'https://api.apify.com/v2/actors/',
  googlemaps: 'https://places.googleapis.com',
  prismcrawl: 'https://api.prismcrawl.com/v1/google/search',
  openings: 'https://api.prismcrawl.com/v1/google/jobs'
};

/** One call's share of a search: the buyer phrases, the language of the posts it looks for (null for any), words to leave out, the sites it is limited to (none for the whole web) and its time filter. */
export interface ProviderCall {
  text: string;
  language: Language | null;
  exclusions: readonly string[];
  filters: readonly SiteFilter[];
  window: Window;
}

export interface ProviderRequest {
  url: URL;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body: string | null;
}

/** A result as the provider gave it, before it is matched to a site and checked against the span. */
export interface Found {
  url: string;
  title: string | null;
  snippet: string;
  published: Published | null;
}

export interface Parsed {
  results: Found[];
  /** Items that did not fit the documented shape and were left out. */
  skipped: number;
  /** X posts the provider read to answer; zero elsewhere. */
  postsFetched: number;
}

/** What parsing may need beyond the body: Gemini reads Google's redirect for each of its links. */
export interface ParseTools {
  /** Where a redirect link points, or null, logged, when it does not point anywhere readable. */
  resolveRedirect: (url: string) => Promise<string | null>;
}

export interface SearchAdapter extends SiteLimits {
  provider: SearchProviderId;
  /** The only sites it searches, or null for any. */
  sites: readonly SiteId[] | null;
  /** How many of a search's calls it takes at the same time; one after another when left out. */
  callsAtOnce?: number;
  /** Whether it answers 400 when the search itself failed, and never to a bad key. */
  failsWith400?: boolean;
  /** How long one call may take, for a provider that takes longer than the search allows others. */
  timeoutMs?: number;
  /** Whether it is asked, in words, for people who want to buy or hire or tell of a problem, so it finds no other posts. */
  buyersOnly?: true;
  window: WindowSupport;
  request: (call: ProviderCall, credentials: Credentials, endpoints: SearchEndpoints) => ProviderRequest;
  /** Reads a response body, throwing when its envelope does not fit the documented shape. */
  parse: (body: unknown, tools: ParseTools) => Promise<Parsed>;
}

const jsonHeaders = (auth: Record<string, string>) => ({ 'content-type': 'application/json', ...auth });

/** A JSON POST to the provider's endpoint. */
export function postJson(endpoint: string, auth: Record<string, string>, body: unknown): ProviderRequest {
  return { url: new URL(endpoint), method: 'POST', headers: jsonHeaders(auth), body: JSON.stringify(body) };
}

/** A credential field the registry guarantees for the provider. */
export function credential(credentials: Credentials, field: string): string {
  const value = credentials[field];
  if (value === undefined) throw new Error(`The key has no ${field}`);
  return value;
}

/**
 * A search-engine query with site: operators, for the providers that read Google-style syntax. The phrases to leave out
 * stay out of it: a minus phrase drops a page for any words on it, such as a seller's reply to a buyer's post.
 */
export function operatorQuery(call: ProviderCall, withPaths: boolean): string {
  const sites = call.filters.map(filter => siteOperator(filter, withPaths));
  const scope = sites.length > 1 ? [`(${sites.join(' OR ')})`] : sites;
  return [call.text, ...scope].join(' ');
}

/** A site: operator for a filter, with its path when the provider reads paths. */
export function siteOperator(filter: SiteFilter, withPaths: boolean): string {
  const path = withPaths && filter.path ? filter.path : '';
  return `site:${filter.domain}${path}`;
}

/** Phrases in quotes, joined with "or", for a request written in words. */
export function quotedList(phrases: readonly string[]): string {
  return phrases.map(phrase => `"${phrase}"`).join(' or ');
}

/** " written in Spanish" and " in Spanish" for a request written in words, both empty for posts in any language. */
export function inLanguage({ language }: ProviderCall): { written: string; told: string } {
  if (language === null) return { written: '', told: '' };
  const told = ` in ${LANGUAGE_NAMES[language]}`;
  return { written: ` written${told}`, told };
}

/** The distinct domains of a call's filters, for providers whose filter takes domains only. */
export const domainsOf = (call: ProviderCall) => [...new Set(call.filters.map(filter => filter.domain))];

/** Each item that fits the schema, and how many did not. */
export function parseItems<T>(items: readonly unknown[], schema: z.ZodType<T>): { items: T[]; skipped: number } {
  const fit: T[] = [];
  for (const item of items) {
    const parsed = schema.safeParse(item);
    if (parsed.success) fit.push(parsed.data);
  }
  return { items: fit, skipped: items.length - fit.length };
}

/** An answer in which the provider says it failed: the message names only the status, and the provider's own words stay in `detail`, which only the logs carry. */
export class ProviderRefusal extends Error {
  constructor(
    message: string,
    readonly detail: unknown
  ) {
    super(message);
  }
}

/** A body's envelope, or an error naming what does not fit. */
export function envelope<T>(name: string, body: unknown, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AnswerUnusable(`${name} answered with a body that does not fit its documented shape: ${z.prettifyError(parsed.error)}`, { cause: parsed.error });
  return parsed.data;
}

const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)( ?[Z+-].*)?$/;
const ZONE = /^(?:Z|([+-])(\d{2}):(\d{2}))?$/;
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const MINUTE_MS = 60_000;

/**
 * A publication date as providers write it: a day (2026-12-20), a date and time with or without a zone (taken as
 * UTC), or an HTTP date. Anything else is not a date.
 */
export function publishedOf(text: string): Published | null {
  if (DAY_ONLY.test(text)) return onCalendar(Date.parse(`${text}T00:00:00Z`), text) ? { at: new Date(`${text}T00:00:00Z`), precision: 'day' } : null;
  const parts = DATE_TIME.exec(text);
  if (parts) {
    const [, , clock, zone = ''] = parts;
    const day = text.slice(0, 10);
    // Date.parse reads 24:00 as the next day's midnight, which then fails the calendar check.
    const utc = Date.parse(`${day}T${clock}Z`);
    const offset = offsetOf(zone.trimStart());
    return offset !== null && onCalendar(utc, day) ? { at: new Date(utc - offset), precision: 'time' } : null;
  }
  if (HTTP_DATE.test(text)) {
    const at = Date.parse(text);
    // An HTTP date names the day as "20 Dec 2026", in the same place toUTCString() writes it.
    return !Number.isNaN(at) && new Date(at).toUTCString().slice(5, 16) === text.slice(5, 16) ? { at: new Date(at), precision: 'time' } : null;
  }
  return null;
}

/** A zone's offset from UTC in milliseconds: none and Z are UTC; ±HH:MM may reach 14 hours. Null when it is not a zone. */
function offsetOf(zone: string): number | null {
  const parts = ZONE.exec(zone);
  if (!parts) return null;
  const [, sign, hours, minutes] = parts;
  if (sign === undefined) return 0;
  const total = Number(hours) * 60 + Number(minutes);
  if (Number(minutes) > 59 || total > 14 * 60) return null;
  return (sign === '-' ? -total : total) * MINUTE_MS;
}

/** Whether a UTC time falls on the YYYY-MM-DD day it was read from, which Date.parse does not check: it reads 30 February as 2 March. */
function onCalendar(utc: number, day: string): boolean {
  return !Number.isNaN(utc) && new Date(utc).toISOString().slice(0, 10) === day;
}

/** A provider's date field: null or missing stays null; a value that is not a date makes the item malformed. */
export const publishedField = z
  .string()
  .nullish()
  .transform((text, context) => {
    if (text === null || text === undefined) return null;
    const published = publishedOf(text);
    if (published === null) context.addIssue({ code: 'custom', message: `not a date: ${text}` });
    return published;
  });

/** A link a provider returned, which must be a web address. */
export const webUrl = z.url({ protocol: /^https?$/ });
