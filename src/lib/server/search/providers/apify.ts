import { z } from 'zod';
import { siteOfFilter, type SiteId } from '../../../search/sites.js';
import type { Language } from '../../../search/languages.js';
import { credential, envelope, parseItems, postJson, publishedField, webUrl, type Found, type ProviderCall, type SearchAdapter } from '../adapter.js';
import { AnswerUnusable } from '../http.js';
import { DAY_MS, isoDay, type Window } from '../window.js';

/** How long one scraper may run, in seconds. Apify stops it then, so one whose answer is no longer waited for does not go on. */
const RUN_SECONDS = 55;
/** The longest text of a post that is read, in characters. */
const TEXT_LIMIT = 4_000;

type Range = Extract<Window, { kind: 'range' }>;

/** One of Apify's scrapers: what it is asked, which fields of its rows are fetched, and how a row is read. */
interface Scraper {
  actor: string;
  input: (call: ProviderCall, window: Range) => Record<string, unknown>;
  /** Only these leave Apify, so the authors and comments that come with some posts never reach ClientSearch. */
  fields: readonly string[];
  /** A row as a result, or null for one that is no live post. */
  row: z.ZodType<Found | null>;
}

/** The country whose Indeed is searched for each language. */
const INDEED_COUNTRY: Record<Language, string> = { en: 'us', es: 'es', pt: 'br' };
/** The ages of an ad Indeed can be asked for, in days. */
const INDEED_DAYS = [1, 3, 7, 14];

/** The shortest age Indeed can be asked for that covers a span up to now, or any age. The ads from outside the span are dropped by date. */
function indeedAge({ since, until, toNow }: Range): string {
  const days = toNow ? INDEED_DAYS.find(each => each * DAY_MS >= until.getTime() - since.getTime()) : undefined;
  return days === undefined ? '' : String(days);
}

/** Labels Indeed gives an ad, such as "Full-time" or "Remote", by their codes. */
const labels = z.record(z.string(), z.string()).nullish().transform(given => Object.values(given ?? {}));
const text = z.string().nullish();

const pay = z
  .object({ min: z.number().nullish(), max: z.number().nullish(), unitOfWork: text, currencyCode: text })
  .nullish()
  .transform(given => {
    const amounts = [...new Set([given?.min, given?.max])].filter(amount => typeof amount === 'number');
    return amounts.length === 0 ? '' : [amounts.join(' to '), given?.currencyCode, given?.unitOfWork && `per ${given.unitOfWork.toLowerCase()}`].filter(Boolean).join(' ');
  });

const place = z
  .object({ city: text, admin1Code: text, countryName: text })
  .nullish()
  .transform(given => [given?.city, given?.admin1Code, given?.countryName].filter(Boolean).join(', '));

/** What Indeed says of an ad beside its text, each on a line of its own, without those it does not give. */
const facts = (given: Record<string, string>) => Object.entries(given).filter(([, value]) => value !== '').map(([name, value]) => `${name}: ${value}`);

const indeed: Scraper = {
  actor: 'valig~indeed-jobs-scraper',
  input: ({ text: title, language }, window) => {
    if (language === null) throw new Error('Apify searches Indeed in one language only');
    return { title, country: INDEED_COUNTRY[language], limit: 20, datePosted: indeedAge(window) };
  },
  fields: ['url', 'title', 'dateOnIndeed', 'expired', 'jobTypes', 'attributes', 'location', 'baseSalary', 'description'],
  row: z
    .object({ url: webUrl, title: z.string(), dateOnIndeed: publishedField, expired: z.boolean().nullish(), jobTypes: labels, attributes: labels, location: place, baseSalary: pay, description: z.object({ text: z.string() }) })
    .transform(ad => {
      if (ad.expired) return null;
      const known = facts({ 'Job type': ad.jobTypes.join(', '), Place: ad.location, Pay: ad.baseSalary, 'Indeed’s labels': ad.attributes.join(', ') });
      return { url: ad.url, title: ad.title, snippet: [...known, ad.description.text].join('\n').slice(0, TEXT_LIMIT), published: ad.dateOnIndeed };
    })
};

/** When a post was written, which every post has. Reddit's scraper writes the zone without its colon: 2026-05-12T06:14:07.000000+0000. */
const writtenAt = z.string().transform((written): string | null | undefined => written.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')).pipe(publishedField);

/** The subreddit a call is limited to, as the only one to search, or none. */
const subredditsOf = ([filter]: ProviderCall['filters']) => (filter?.path ? { subreddits: [filter.path.split('/')[2]] } : {});

const reddit: Scraper = {
  actor: 'clearpath~reddit-search-scraper',
  input: ({ text: query, filters }, { since, until, toNow }) => ({
    query,
    contentType: 'posts',
    sort: 'new',
    maxResults: 10,
    // Otherwise a post that shares a single word with the phrase counts as a result.
    requireQueryTerms: true,
    autoDiscoverSubreddits: false,
    ...subredditsOf(filters),
    postedAfter: since.toISOString(),
    ...(!toNow && { postedBefore: until.toISOString() })
  }),
  fields: ['title', 'permalink', 'createdAt', 'body', 'removedByCategory'],
  row: z
    .object({ title: z.string(), permalink: z.string().startsWith('/r/'), createdAt: writtenAt, body: text, removedByCategory: text })
    .transform(post => (post.removedByCategory ? null : { url: new URL(post.permalink, 'https://www.reddit.com').href, title: post.title, snippet: (post.body ?? '').slice(0, TEXT_LIMIT), published: post.createdAt }))
};

const instagram: Scraper = {
  actor: 'apidojo~instagram-hashtag-scraper',
  // This scraper's `until` is the first day of the posts it gives, not the last: its schema calls it "Posts newer than".
  input: ({ text: words }, { since }) => ({ hashtags: [words], keywordSearch: true, maxItems: 20, until: isoDay(since) }),
  fields: ['url', 'createdAt', 'caption', 'noResults'],
  row: z.union([
    z.object({ noResults: z.literal(true) }).transform(() => null),
    z.object({ url: webUrl, createdAt: writtenAt, caption: text }).transform(post => ({ url: post.url, title: null, snippet: (post.caption ?? '').slice(0, TEXT_LIMIT), published: post.createdAt }))
  ])
};

const SCRAPERS = { indeed, reddit, instagram } as const satisfies Partial<Record<SiteId, Scraper>>;
const SCRAPED = Object.keys(SCRAPERS) as (keyof typeof SCRAPERS)[];

/** A row of any of them: no two scrapers' rows have the same fields. */
const anyRow = z.union([indeed.row, reddit.row, instagram.row]);

/** The scraper of the one site a call is for. */
function scraperOf({ filters: [filter] }: ProviderCall): Scraper {
  const site = filter && SCRAPED.find(id => id === siteOfFilter(filter));
  if (!site) throw new Error(`Apify has no scraper for ${filter?.domain ?? 'the open web'}`);
  return SCRAPERS[site];
}

/** Apify: runs a scraper of one site a call and reads its rows, each a whole post or job ad rather than an engine's extract of it. */
export const apify: SearchAdapter = {
  provider: 'apify',
  sitesPerCall: 1,
  paths: true,
  sites: SCRAPED,
  callsAtOnce: 5,
  failsWith400: true,
  timeoutMs: 60_000,
  window: { recency: [], range: 'exact' },
  request(call, credentials, endpoints) {
    if (call.window.kind !== 'range') throw new Error('Apify takes only a date range');
    const { actor, input, fields } = scraperOf(call);
    const request = postJson(new URL(`${actor}/run-sync-get-dataset-items`, endpoints.apify).href, { authorization: `Bearer ${credential(credentials, 'apiKey')}` }, input(call, call.window));
    request.url.search = new URLSearchParams({ timeout: String(RUN_SECONDS), fields: fields.join(',') }).toString();
    return request;
  },
  async parse(body) {
    const { items, skipped } = parseItems(envelope('Apify', body, z.array(z.unknown())), anyRow);
    if (items.length === 0 && skipped > 0) throw new AnswerUnusable(`Apify gave ${skipped} rows, none of which can be read`);
    return { results: items.filter(found => found !== null), skipped, postsFetched: 0 };
  }
};
