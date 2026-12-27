import type { Logger } from 'pino';
import { z } from 'zod';
import { envelope, parseItems, postJson, webUrl, type Found } from '../adapter.js';
import { PROVIDERS } from '../../providers/registry.js';
import { AnswerUnusable, CallRefused, callProvider, Unsearchable } from '../http.js';

/** The provider's name, as errors and logs give it. */
export const PRISMCRAWL = PROVIDERS.prismcrawl.name;
/** How many results Google's pages are apart. */
export const PAGE_SIZE = 10;

/** What a call needs besides what it asks. */
export interface PrismCrawl {
  logger: Logger;
  endpoint: string;
  apiKey: string;
  signal: AbortSignal;
  timeoutMs: number;
}

/** One page of Google's results: the query, the two-letter code of the country it is searched from, and the page, from 0. */
export interface GooglePage {
  query: string;
  country: string;
  page: number;
}

export type GoogleResult = Pick<Found, 'url' | 'snippet'> & { title: string };

/** The results of an answer that fit, those that do not counted in the log. Throws when none of them does. */
function readable<Item>(logger: Logger, results: readonly unknown[], shape: z.ZodType<Item>): Item[] {
  const { items, skipped } = parseItems(results, shape);
  if (skipped > 0 && items.length === 0) throw new AnswerUnusable(`None of the ${skipped} results ${PRISMCRAWL} gave can be read`);
  if (skipped > 0) logger.warn({ provider: PRISMCRAWL, skipped }, 'Google results left out');
  return items;
}

const answer = z.object({ success: z.literal(true), data: z.object({ content: z.object({ results: z.array(z.unknown()), has_next_page: z.boolean() }) }) });
const item = z.object({ url: webUrl, title: z.string(), snippet: z.string() });

/**
 * One page of Google's results, and whether Google has another. The query is searched as it is written, uncorrected, and
 * PrismCrawl is told to keep neither it nor its results. Throws, after logging, as `callProvider` does and when the answer or every result in it does not fit.
 */
export async function googlePage({ logger, endpoint, apiKey, signal, timeoutMs }: PrismCrawl, { query, country, page }: GooglePage): Promise<{ results: GoogleResult[]; more: boolean }> {
  const request = postJson(endpoint, { 'x-api-key': apiKey }, { query, gl: country, start: page * PAGE_SIZE, device: 'desktop', nfpr: 1, zero_trace: true });
  const { content } = envelope(PRISMCRAWL, await callProvider(logger, request, { name: PRISMCRAWL, signal, timeoutMs }), answer).data;
  return { results: readable(logger, content.results, item), more: content.has_next_page };
}

/** The countries PrismCrawl searches Google Jobs in, by their two-letter codes. */
export const JOB_COUNTRIES: readonly string[] =
  'ae ag ai ao ar at aw bb bd be bf bh bi bj bl bm bo bq br bs bv bw by bz ca cd cf cg ch ci cl cm co cr cu cv cw de dj dk dm do dz ec eg er es et fk fr ga gb gd gf gh gl gm gn gp gq gr gs gt gw gy hk hn ht id in io iq it jm jo jp ke kg km kn kw ky kz lb lc lk lr ls ly ma mf mg ml mq mr ms mu mw mx my mz na ne ng ni nl om pa pe ph pk pm pr ps pt py qa re ru rw sa sc sg sh sl sn so sr ss st sv sx sz tc td tf tg th tn tt tw tz ug us uy uz vc ve vg vi vn yt za zm zw'.split(' ');

/** One page of Google Jobs: the query, the place to search around, the two-letter code of its country, and what the page before gave to go on with, or null for the first. */
export interface JobsPage {
  query: string;
  place: string;
  country: string;
  token: string | null;
}

/** A job ad as Google Jobs shows it. */
export interface JobAd {
  title: string;
  company: string;
  location: string | null;
  /** What Google shows beside it, such as when it was posted, the pay and the kind of employment. */
  details: string[];
  description: string;
  /** Where it is posted, and the name of that site. */
  url: string;
  board: string | null;
}

const said = z.string().trim().transform(text => (text === '' ? null : text));
const link = z.object({ title: said, url: webUrl });
/** An ad names its work and its employer, and links to where it is posted: the first page to apply on, or else the ad's own. */
const jobAd = z
  .object({ title: z.string().trim().min(1), company: z.string().trim().min(1), location: said, details: z.array(z.string()), description: z.string(), apply_options: z.array(z.unknown()), source: z.string(), url: z.string() })
  .transform(({ apply_options, source, url, ...ad }, context): { ad: JobAd; brokenLinks: number } => {
    const applied = parseItems(apply_options, link);
    const [posted] = [...applied.items, ...parseItems([{ title: source, url }], link).items];
    if (posted) return { ad: { ...ad, url: posted.url, board: posted.title }, brokenLinks: applied.skipped };
    context.addIssue({ code: 'custom', message: 'has no link' });
    return z.NEVER;
  });
const jobsAnswer = z.object({ success: z.literal(true), data: z.object({ content: z.object({ results: z.array(z.unknown()), has_next_page: z.boolean(), next_page_token: said }).refine(({ has_next_page, next_page_token }) => !has_next_page || next_page_token !== null, { message: 'has more, but not what asks for it' }) }) });

/** PrismCrawl answers 400 to a search it cannot make, as for a place Google does not know, and 401 or 402 to a key. Other providers answer 400 to a key, so this says which it was. */
function unsearchable(err: unknown): never {
  throw err instanceof CallRefused && err.status === 400 ? new Unsearchable(`${PRISMCRAWL} cannot make this search`, { cause: err }) : err;
}

/** One page of Google Jobs, and what asks for the next, or null when there is none. PrismCrawl is told to keep nothing of it. Throws as `googlePage` does. */
export async function jobsPage({ logger, endpoint, apiKey, signal, timeoutMs }: PrismCrawl, { query, place, country, token }: JobsPage): Promise<{ results: JobAd[]; next: string | null }> {
  const request = postJson(endpoint, { 'x-api-key': apiKey }, { query, location: place, country, device: 'desktop', zero_trace: true, ...(token !== null && { next_page_token: token }) });
  const { content } = envelope(PRISMCRAWL, await callProvider(logger, request, { name: PRISMCRAWL, signal, timeoutMs }).catch(unsearchable), jobsAnswer).data;
  const ads = readable(logger, content.results, jobAd);
  const brokenLinks = ads.reduce((sum, ad) => sum + ad.brokenLinks, 0);
  if (brokenLinks > 0) logger.warn({ provider: PRISMCRAWL, brokenLinks, ads: ads.length }, 'Links to apply on left out');
  return { results: ads.map(({ ad }) => ad), next: content.has_next_page ? content.next_page_token : null };
}
