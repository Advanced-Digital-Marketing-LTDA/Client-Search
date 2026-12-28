import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SITES, type SiteFilter } from '../../../search/sites.js';
import { SEARCH_ENDPOINTS, type ParseTools, type ProviderCall } from '../adapter.js';
import { DAY_MS, HOUR_MS } from '../window.js';
import { apify } from './apify.js';

const until = new Date('2026-12-21T15:00:00.000Z');
const [indeed, reddit, instagram] = [SITES.indeed.filters[0], SITES.reddit.filters[0], SITES.instagram.filters[0]];
const noRedirects: ParseTools = {
  resolveRedirect: () => {
    throw new Error('not used');
  }
};
const asked = (filter: SiteFilter, { back = HOUR_MS, toNow = true, ...call }: Partial<ProviderCall> & { back?: number; toNow?: boolean } = {}) => {
  const window = { kind: 'range', since: new Date(until.getTime() - back), until, toNow } as const;
  const { url, method, headers, body } = apify.request({ text: 'need seo help', language: 'en', exclusions: [], filters: [filter], window, ...call }, { apiKey: 'apify-key' }, SEARCH_ENDPOINTS);
  return { method, headers, address: `${url.origin}${url.pathname}`, query: Object.fromEntries(url.searchParams), input: JSON.parse(body!) as Record<string, unknown> };
};
const read = (...rows: unknown[]) => apify.parse(rows, noRedirects);
const time = (text: string) => ({ at: new Date(text), precision: 'time' });

describe('Indeed on Apify', () => {
  const ad = {
    url: 'https://www.indeed.com/viewjob?jk=5e5dafc2a80c214d',
    title: 'Paid Social Manager',
    dateOnIndeed: '2026-12-20T02:53:46.418Z',
    expired: false,
    jobTypes: { CF3CP: 'Full-time' },
    attributes: { CF3CP: 'Full-time', DSQF7: 'Remote' },
    location: { city: 'Fort Lauderdale', admin1Code: 'FL', countryName: 'United States' },
    baseSalary: { min: 80_000, max: 100_000, unitOfWork: 'YEAR', currencyCode: 'USD' },
    description: { text: 'Own paid social strategy.' }
  };

  it('asks for ads by the phrase in the language’s country, and stops the run before its answer is given up on', () => {
    expect(asked(indeed)).toEqual({
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer apify-key' },
      address: 'https://api.apify.com/v2/actors/valig~indeed-jobs-scraper/run-sync-get-dataset-items',
      query: { timeout: '55', fields: 'url,title,dateOnIndeed,expired,jobTypes,attributes,location,baseSalary,description' },
      input: { title: 'need seo help', country: 'us', limit: 20, datePosted: '1' }
    });
    expect(Number(asked(indeed).query.timeout) * 1_000).toBeLessThan(apify.timeoutMs!);
    expect((['es', 'pt'] as const).map(language => asked(indeed, { language }).input.country)).toEqual(['es', 'br']);
  });

  it('asks for the shortest age that covers the span, or for any when none does', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 * 24 }), hours => {
        const age = asked(indeed, { back: hours * HOUR_MS }).input.datePosted as string;
        const covering = [1, 3, 7, 14].filter(days => days * 24 >= hours);
        expect(age).toBe(covering.length > 0 ? String(Math.min(...covering)) : '');
      })
    );
    expect(asked(indeed, { back: 14 * DAY_MS }).input.datePosted).toBe('14');
    expect(asked(indeed, { toNow: false }).input.datePosted).toBe('');
  });

  it('gives the whole ad, with what Indeed says of the job type, place and pay before its text', async () => {
    expect(await read(ad)).toEqual({
      results: [{
        url: ad.url,
        title: ad.title,
        snippet: 'Job type: Full-time\nPlace: Fort Lauderdale, FL, United States\nPay: 80000 to 100000 USD per year\nIndeed’s labels: Full-time, Remote\nOwn paid social strategy.',
        published: time(ad.dateOnIndeed)
      }],
      skipped: 0,
      postsFetched: 0
    });
  });

  it('leaves out what an ad does not give, and says one amount once', async () => {
    const snippetOf = async (extra: object) => (await read({ url: ad.url, title: ad.title, dateOnIndeed: null, description: ad.description, ...extra })).results[0]!.snippet;
    expect(await snippetOf({})).toBe(ad.description.text);
    expect(await snippetOf({ jobTypes: {}, location: { city: null, countryName: 'Brazil' }, baseSalary: { min: 40, max: 40, currencyCode: 'USD', unitOfWork: 'HOUR' } })).toBe('Place: Brazil\nPay: 40 USD per hour\nOwn paid social strategy.');
    expect(await snippetOf({ baseSalary: { min: null, max: null, currencyCode: 'USD', unitOfWork: 'HOUR' } })).toBe(ad.description.text);
  });

  it('leaves out an ad that expired without counting it as unread, and counts one it cannot read', async () => {
    expect(await read({ ...ad, expired: true }, { ...ad, url: 'nope' }, { ...ad, description: null })).toEqual({ results: [], skipped: 2, postsFetched: 0 });
  });

  it('cuts a very long text, never what comes before it', async () => {
    const { results } = await read({ ...ad, description: { text: 'a'.repeat(9_000) } });
    expect(results[0]!.snippet).toHaveLength(4_000);
    expect(results[0]!.snippet).toMatch(/^Job type: Full-time\n/);
  });
});

describe('Reddit on Apify', () => {
  const post = { title: 'Need SEO help', permalink: '/r/localseo/comments/1a2b3c/need_seo_help/', createdAt: '2026-12-21T14:14:07.000000+0000', body: 'Budget $300 a month.', removedByCategory: null };

  it('asks for the newest posts alone that hold the phrase, since the span began', () => {
    const { address, query, input } = asked(reddit);
    expect(address).toBe('https://api.apify.com/v2/actors/clearpath~reddit-search-scraper/run-sync-get-dataset-items');
    // No authors.
    expect(query.fields).toBe('title,permalink,createdAt,body,removedByCategory');
    expect(input).toEqual({ query: 'need seo help', contentType: 'posts', sort: 'new', maxResults: 10, requireQueryTerms: true, autoDiscoverSubreddits: false, postedAfter: '2026-12-21T14:00:00.000Z' });
  });

  it('asks up to the end of a span that ended, and in one subreddit when the call is for it', () => {
    expect(asked(reddit, { toNow: false }).input.postedBefore).toBe('2026-12-21T15:00:00.000Z');
    expect(asked({ domain: 'reddit.com', path: '/r/localseo/' }).input).toMatchObject({ subreddits: ['localseo'], autoDiscoverSubreddits: false });
  });

  it('gives each post with its whole text at its own page, and none that was removed', async () => {
    expect(await read(post, { ...post, body: null }, { ...post, removedByCategory: 'moderator' }, { ...post, createdAt: 'yesterday' }, { ...post, permalink: '//other.example/r/seo/' })).toEqual({
      results: [post.body, ''].map(snippet => ({ url: 'https://www.reddit.com/r/localseo/comments/1a2b3c/need_seo_help/', title: post.title, snippet, published: time('2026-12-21T14:14:07Z') })),
      skipped: 2,
      postsFetched: 0
    });
  });
});

describe('Reddit and Instagram on Apify', () => {
  it('cut a very long text', async () => {
    const long = 'a'.repeat(9_000);
    const { results } = await read(
      { title: 'Need SEO help', permalink: '/r/seo/comments/1/need/', createdAt: '2026-12-21T14:14:07.000000+0000', body: long },
      { url: 'https://www.instagram.com/p/C0JD3tntcmy/', createdAt: '2026-12-21T07:48:34.000Z', caption: long }
    );
    expect(results.map(({ snippet }) => snippet.length)).toEqual([4_000, 4_000]);
  });
});

describe('Instagram on Apify', () => {
  const post = { url: 'https://www.instagram.com/p/C0JD3tntcmy/', createdAt: '2026-12-21T07:48:34.000Z', caption: 'Looking for a web designer' };

  it('searches the phrase as words from the first day of the span, without fetching who wrote the posts', () => {
    const { address, query, input } = asked(instagram, { back: 2 * DAY_MS });
    expect(address).toBe('https://api.apify.com/v2/actors/apidojo~instagram-hashtag-scraper/run-sync-get-dataset-items');
    expect(query.fields).toBe('url,createdAt,caption,noResults');
    expect(input).toEqual({ hashtags: ['need seo help'], keywordSearch: true, maxItems: 20, until: '2026-12-19' });
  });

  it('gives each post by its caption, and nothing for a search without results', async () => {
    expect(await read({ noResults: true })).toEqual({ results: [], skipped: 0, postsFetched: 0 });
    expect(await read(post, { ...post, caption: null }, { ...post, createdAt: null })).toEqual({
      results: [post.caption, ''].map(snippet => ({ url: post.url, title: null, snippet, published: time(post.createdAt) })),
      skipped: 1,
      postsFetched: 0
    });
  });
});

describe('Apify', () => {
  it('fails when it can read none of the rows, rather than taking the search for one that found nothing', async () => {
    await expect(read({}, { error: 'blocked' })).rejects.toThrow('Apify gave 2 rows, none of which can be read');
    expect(await read()).toEqual({ results: [], skipped: 0, postsFetched: 0 });
  });

  it('refuses a body that is no list of rows', async () => {
    await expect(apify.parse({ error: { type: 'run-failed' } }, noRedirects)).rejects.toThrow(/^Apify answered with a body that does not fit/);
  });

  it('refuses a filter that is no date range, Indeed in any language, a site it has no scraper for and the open web', () => {
    expect(() => asked(reddit, { window: { kind: 'recency', value: 'day' } })).toThrow('Apify takes only a date range');
    expect(() => asked({ domain: 'upwork.com', path: null })).toThrow('Apify has no scraper for upwork.com');
    expect(() => asked(indeed, { language: null })).toThrow('Apify searches Indeed in one language only');
    expect(() => asked(reddit, { filters: [] })).toThrow('Apify has no scraper for the open web');
  });
});
