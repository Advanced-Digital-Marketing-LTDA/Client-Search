import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureLogs } from '../../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../../testing/search-stand-in.js';
import { resolveRedirect } from '../http.js';
import { ADAPTERS, planCalls } from '../run.js';
import type { Language } from '../../../search/languages.js';
import { SITE_IDS } from '../../../search/sites.js';
import { chooseWindow, DAY_MS, HOUR_MS } from '../window.js';
import { SEARCH_ENDPOINTS, type ParseTools, type ProviderCall, type ProviderRequest, type SearchAdapter } from '../adapter.js';
import type { Window } from '../window.js';
import { brave } from './brave.js';
import { brightdata } from './brightdata.js';
import { dataforseo } from './dataforseo.js';
import { exa } from './exa.js';
import { gemini, promptOf } from './gemini.js';
import { parallel } from './parallel.js';
import { perplexity } from './perplexity.js';
import { tavily } from './tavily.js';
import { postedAt, postIdOf, xai } from './xai.js';
import { youcom } from './youcom.js';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const key = randomUUID();
const since = new Date('2026-12-18T10:00:00.000Z');
const until = new Date('2026-12-21T15:00:00.000Z');
const toNow: Window = { kind: 'range', since, until, toNow: true };
const past: Window = { kind: 'range', since, until, toNow: false };
const recency = (value: string): Window => ({ kind: 'recency', value });
const reddit = { domain: 'reddit.com', path: null };
const groups = { domain: 'facebook.com', path: '/groups/' };
const call = (window: Window, filters: ProviderCall['filters'] = [reddit, groups], exclusions: string[] = [], language: Language | null = null): ProviderCall => ({ text: 'need a pool builder', language, exclusions, filters, window });
const bodyOf = (request: ProviderRequest) => JSON.parse(request.body ?? 'null') as unknown;
const noRedirects: ParseTools = {
  resolveRedirect: () => {
    throw new Error('not used');
  }
};
const day = (text: string) => ({ at: new Date(`${text}T00:00:00Z`), precision: 'day' });
const time = (text: string) => ({ at: new Date(text), precision: 'time' });

describe('Perplexity', () => {
  it('asks Fast search for 20 results on the call’s domains, past the recency or between days a day wider than the span', () => {
    const request = perplexity.request(call(recency('hour')), { apiKey: key }, SEARCH_ENDPOINTS);
    expect(request).toMatchObject({ url: new URL('https://api.perplexity.ai/search'), method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } });
    expect(bodyOf(request)).toEqual({ query: 'need a pool builder', max_results: 20, search_type: 'fast', search_domain_filter: ['reddit.com', 'facebook.com'], search_recency_filter: 'hour' });
    expect(bodyOf(perplexity.request(call(toNow, []), { apiKey: key }, SEARCH_ENDPOINTS))).toEqual({ query: 'need a pool builder', max_results: 20, search_type: 'fast', search_after_date_filter: '12/17/2026' });
    expect(bodyOf(perplexity.request(call(past, []), { apiKey: key }, SEARCH_ENDPOINTS))).toEqual({
      query: 'need a pool builder',
      max_results: 20,
      search_type: 'fast',
      search_after_date_filter: '12/17/2026',
      search_before_date_filter: '12/22/2026'
    });
  });

  it('reads each result and its day, counting the malformed ones', async () => {
    const body = {
      id: 'e38104d5',
      server_time: null,
      results: [
        { title: 'Need a pool builder in Austin', url: 'https://www.reddit.com/r/Austin/comments/a/', snippet: 'Looking for quotes', date: '2026-12-20', last_updated: '2026-12-20' },
        { title: 'No date', url: 'https://www.reddit.com/r/pools/comments/b/', snippet: 'Who builds', date: null, last_updated: null },
        { title: 'Bad link', url: 'not a link', snippet: '', date: null },
        { title: 'Bad date', url: 'https://www.reddit.com/c', snippet: '', date: 'soon' }
      ]
    };
    expect(await perplexity.parse(body, noRedirects)).toEqual({
      results: [
        { url: 'https://www.reddit.com/r/Austin/comments/a/', title: 'Need a pool builder in Austin', snippet: 'Looking for quotes', published: day('2026-12-20') },
        { url: 'https://www.reddit.com/r/pools/comments/b/', title: 'No date', snippet: 'Who builds', published: null }
      ],
      skipped: 2,
      postsFetched: 0
    });
    await expect(perplexity.parse({ detail: [{ msg: 'bad' }] }, noRedirects)).rejects.toThrow(/^Perplexity answered with a body that does not fit/);
  });
});

describe('Brave', () => {
  it('gets 20 results for one site through site:, past the recency or between days', () => {
    const request = brave.request(call(recency('pd'), [groups], ['for hire']), { apiKey: key }, SEARCH_ENDPOINTS);
    expect(request).toEqual({ url: request.url, method: 'GET', headers: { accept: 'application/json', 'x-subscription-token': key }, body: null });
    expect(`${request.url.origin}${request.url.pathname}`).toBe('https://api.search.brave.com/res/v1/web/search');
    expect(Object.fromEntries(request.url.searchParams)).toEqual({ q: 'need a pool builder site:facebook.com', count: '20', freshness: 'pd', text_decorations: 'false' });
    expect(brave.request(call(past, []), { apiKey: key }, SEARCH_ENDPOINTS).url.searchParams.get('freshness')).toBe('2026-12-17to2026-12-22');
  });

  it('reads web results and their age, and no results when the answer has no web section', async () => {
    const body = {
      type: 'search',
      query: { original: 'q', more_results_available: false },
      web: {
        type: 'search',
        results: [
          { title: 'Pool builder wanted', url: 'https://www.facebook.com/groups/1/posts/2/', description: 'Anyone know a <strong>pool</strong> builder?', page_age: '2026-12-21T09:15:00', extra_snippets: [] },
          { title: 'Undated', url: 'https://www.facebook.com/groups/1/posts/3/', description: 'Recommendations?' },
          { title: 'No description', url: 'https://www.facebook.com/groups/1/posts/4/' }
        ]
      }
    };
    expect(await brave.parse(body, noRedirects)).toEqual({
      results: [
        { url: 'https://www.facebook.com/groups/1/posts/2/', title: 'Pool builder wanted', snippet: 'Anyone know a <strong>pool</strong> builder?', published: time('2026-12-21T09:15:00Z') },
        { url: 'https://www.facebook.com/groups/1/posts/3/', title: 'Undated', snippet: 'Recommendations?', published: null }
      ],
      skipped: 1,
      postsFetched: 0
    });
    expect(await brave.parse({ type: 'search', query: { original: 'q' } }, noRedirects)).toEqual({ results: [], skipped: 0, postsFetched: 0 });
    await expect(brave.parse({ type: 'search', web: { results: 'none' } }, noRedirects)).rejects.toThrow(/^Brave answered with a body that does not fit/);
    await expect(brave.parse({}, noRedirects)).rejects.toThrow(/^Brave answered with a body that does not fit/);
    await expect(brave.parse({ type: 'ErrorResponse', error: { code: 'RATE_LIMITED' } }, noRedirects)).rejects.toThrow(/^Brave answered with a body that does not fit/);
  });
});

describe('Tavily', () => {
  it('asks basic search for 20 dated results on the call’s domains, past the time range or between days', () => {
    const request = tavily.request(call(recency('week')), { apiKey: key }, SEARCH_ENDPOINTS);
    expect(request).toMatchObject({ url: new URL('https://api.tavily.com/search'), method: 'POST', headers: { authorization: `Bearer ${key}` } });
    expect(bodyOf(request)).toEqual({ query: 'need a pool builder', search_depth: 'basic', max_results: 20, include_published_date: true, include_domains: ['reddit.com', 'facebook.com'], time_range: 'week' });
    expect(bodyOf(tavily.request(call(past, []), { apiKey: key }, SEARCH_ENDPOINTS))).toEqual({
      query: 'need a pool builder',
      search_depth: 'basic',
      max_results: 20,
      include_published_date: true,
      start_date: '2026-12-17',
      end_date: '2026-12-22'
    });
  });

  it('reads each result and its date', async () => {
    const body = {
      query: 'q',
      response_time: 1.1,
      results: [
        { title: 'Hiring a pool builder', url: 'https://www.quora.com/a', content: 'Who should I hire', score: 0.8, published_date: 'Sun, 20 Dec 2026 14:03:22 GMT' },
        { title: 'Undated', url: 'https://www.quora.com/b', content: 'Who', score: 0.5 },
        { title: 'Missing content', url: 'https://www.quora.com/c', score: 0.1 }
      ]
    };
    expect(await tavily.parse(body, noRedirects)).toEqual({
      results: [
        { url: 'https://www.quora.com/a', title: 'Hiring a pool builder', snippet: 'Who should I hire', published: time('2026-12-20T14:03:22Z') },
        { url: 'https://www.quora.com/b', title: 'Undated', snippet: 'Who', published: null }
      ],
      skipped: 1,
      postsFetched: 0
    });
    await expect(tavily.parse({ detail: { error: 'Invalid API key' } }, noRedirects)).rejects.toThrow(/^Tavily answered with a body that does not fit/);
  });
});

describe('Exa', () => {
  it('asks Lite search for 20 results with highlights on the call’s domains and paths, published inside the span to the second', () => {
    const request = exa.request(call(toNow, [reddit, groups, { domain: 'reddit.com', path: null }]), { apiKey: key }, SEARCH_ENDPOINTS);
    expect(request).toMatchObject({ url: new URL('https://api.exa.ai/search'), method: 'POST', headers: { 'x-api-key': key } });
    expect(bodyOf(request)).toEqual({ query: 'need a pool builder', type: 'lite', numResults: 20, includeDomains: ['reddit.com', 'facebook.com/groups'], startPublishedDate: '2026-12-18T10:00:00.000Z', contents: { highlights: true } });
    expect(bodyOf(exa.request(call(past, []), { apiKey: key }, SEARCH_ENDPOINTS))).toEqual({
      query: 'need a pool builder',
      type: 'lite',
      numResults: 20,
      startPublishedDate: '2026-12-18T10:00:00.000Z',
      endPublishedDate: '2026-12-21T15:00:00.000Z',
      contents: { highlights: true }
    });
    expect(() => exa.request(call(recency('day')), { apiKey: key }, SEARCH_ENDPOINTS)).toThrow('Exa takes only a date range');
  });

  it('reads each result with its highlights joined', async () => {
    const body = {
      requestId: 'b5947044',
      results: [
        { id: 'a', title: 'Pool builder?', url: 'https://www.indiehackers.com/post/a', publishedDate: '2026-12-20T08:00:00.000Z', author: null, highlights: ['Need one', 'in Miami'] },
        { id: 'b', title: null, url: 'https://www.indiehackers.com/post/b', publishedDate: null, highlights: [] },
        { id: 'c', title: 'No highlights', url: 'https://www.indiehackers.com/post/c', publishedDate: null }
      ]
    };
    expect(await exa.parse(body, noRedirects)).toEqual({
      results: [
        { url: 'https://www.indiehackers.com/post/a', title: 'Pool builder?', snippet: 'Need one … in Miami', published: time('2026-12-20T08:00:00.000Z') },
        { url: 'https://www.indiehackers.com/post/b', title: null, snippet: '', published: null }
      ],
      skipped: 1,
      postsFetched: 0
    });
    await expect(exa.parse({ requestId: 'x', error: 'Invalid API key', tag: 'INVALID_API_KEY' }, noRedirects)).rejects.toThrow(/^Exa answered with a body that does not fit/);
  });
});

describe('You.com', () => {
  it('asks for 20 results on the call’s domains, past the freshness or between days', () => {
    const request = youcom.request(call(recency('month')), { apiKey: key }, SEARCH_ENDPOINTS);
    expect(request).toMatchObject({ url: new URL('https://ydc-index.io/v1/search'), method: 'POST', headers: { 'x-api-key': key } });
    expect(bodyOf(request)).toEqual({ query: 'need a pool builder', count: 20, freshness: 'month', include_domains: ['reddit.com', 'facebook.com'] });
    expect(bodyOf(youcom.request(call(past, []), { apiKey: key }, SEARCH_ENDPOINTS))).toEqual({ query: 'need a pool builder', count: 20, freshness: '2026-12-17to2026-12-22' });
  });

  it('reads each web result and its age, with the fields its docs leave optional', async () => {
    const body = {
      results: {
        web: [
          { url: 'https://www.reddit.com/r/a/', title: 'Need a builder', description: 'Quotes?', snippets: ['Quotes?'], page_age: '2026-12-16T21:26:51' },
          { url: 'https://www.reddit.com/r/b/', title: 'Undated', description: 'Who' },
          { url: 'https://www.reddit.com/r/c/', description: 'No title' },
          { url: 'https://www.reddit.com/r/d/', title: 'No description' },
          { title: 'No link', description: 'Nowhere' }
        ]
      },
      metadata: { search_uuid: 'x', query: 'q', latency: 0.3 }
    };
    expect(await youcom.parse(body, noRedirects)).toEqual({
      results: [
        { url: 'https://www.reddit.com/r/a/', title: 'Need a builder', snippet: 'Quotes?', published: time('2026-12-16T21:26:51Z') },
        { url: 'https://www.reddit.com/r/b/', title: 'Undated', snippet: 'Who', published: null },
        { url: 'https://www.reddit.com/r/c/', title: null, snippet: 'No title', published: null },
        { url: 'https://www.reddit.com/r/d/', title: 'No description', snippet: '', published: null }
      ],
      skipped: 1,
      postsFetched: 0
    });
  });

  it('reads an answer with no results or no web section as no finds, and fails on one of the wrong shape', async () => {
    for (const body of [{}, { results: {} }, { results: { news: [] } }]) expect(await youcom.parse(body, noRedirects)).toEqual({ results: [], skipped: 0, postsFetched: 0 });
    for (const body of [{ results: [] }, { results: { web: 'none' } }, null]) await expect(youcom.parse(body, noRedirects)).rejects.toThrow(/^You.com answered with a body that does not fit/);
  });
});

describe('Parallel', () => {
  it('asks Turbo search for 20 results on the call’s domains, after the day before the span starts', () => {
    const request = parallel.request(call(toNow), { apiKey: key }, SEARCH_ENDPOINTS);
    expect(request).toMatchObject({ url: new URL('https://api.parallel.ai/v1/search'), method: 'POST', headers: { 'x-api-key': key } });
    expect(bodyOf(request)).toEqual({
      objective: 'need a pool builder',
      search_queries: ['need a pool builder'],
      mode: 'turbo',
      advanced_settings: { source_policy: { include_domains: ['reddit.com', 'facebook.com'], after_date: '2026-12-17' }, max_results: 20 }
    });
    expect(bodyOf(parallel.request(call(toNow, []), { apiKey: key }, SEARCH_ENDPOINTS))).toMatchObject({ advanced_settings: { source_policy: { after_date: '2026-12-17' } } });
    expect(Object.keys((bodyOf(parallel.request(call(toNow, []), { apiKey: key }, SEARCH_ENDPOINTS)) as { advanced_settings: { source_policy: object } }).advanced_settings.source_policy)).toEqual(['after_date']);
    expect(() => parallel.request(call(recency('day')), { apiKey: key }, SEARCH_ENDPOINTS)).toThrow('Parallel takes only a first day');
  });

  it('reads each result with its excerpts joined', async () => {
    const body = {
      search_id: 'search_1',
      results: [
        { url: 'https://www.quora.com/a', title: 'Hire a pool builder', publish_date: '2026-12-19', excerpts: ['Looking', 'for a builder'] },
        { url: 'https://www.quora.com/b', title: null, publish_date: null, excerpts: [] },
        { url: 'https://www.quora.com/c', title: 'No excerpts' }
      ],
      warnings: null,
      usage: [{ name: 'sku_search', count: 1 }]
    };
    expect(await parallel.parse(body, noRedirects)).toEqual({
      results: [
        { url: 'https://www.quora.com/a', title: 'Hire a pool builder', snippet: 'Looking … for a builder', published: day('2026-12-19') },
        { url: 'https://www.quora.com/b', title: null, snippet: '', published: null }
      ],
      skipped: 1,
      postsFetched: 0
    });
    await expect(parallel.parse({ type: 'error', error: { ref_id: 'r', message: 'bad' } }, noRedirects)).rejects.toThrow(/^Parallel answered with a body that does not fit/);
  });
});

describe('Bright Data', () => {
  it('asks its SERP zone for Google’s JSON results for one site and path, past the recency', () => {
    const request = brightdata.request(call(recency('qdr:h'), [groups], ['for hire']), { apiKey: key, zone: 'serp_zone' }, SEARCH_ENDPOINTS);
    expect(request).toMatchObject({ url: new URL('https://api.brightdata.com/request'), method: 'POST', headers: { authorization: `Bearer ${key}` } });
    const body = bodyOf(request) as { zone: string; url: string; format: string };
    expect({ ...body, url: undefined }).toEqual({ zone: 'serp_zone', format: 'json', url: undefined });
    const google = new URL(body.url);
    expect(`${google.origin}${google.pathname}`).toBe('https://www.google.com/search');
    expect(Object.fromEntries(google.searchParams)).toEqual({ q: 'need a pool builder site:facebook.com/groups/', tbs: 'qdr:h' });
    expect(() => brightdata.request(call(toNow), { apiKey: key, zone: 'z' }, SEARCH_ENDPOINTS)).toThrow('Google SERP calls take only a recency filter');
  });

  it('reads each organic result, with no date', async () => {
    const body = {
      general: { search_engine: 'google', query: 'q' },
      organic: [
        { link: 'https://www.facebook.com/groups/1/posts/2/', title: 'Pool builder?', description: 'Anyone recommend', rank: 1, global_rank: 1 },
        { link: 'https://www.facebook.com/groups/1/posts/3/', title: 'No description', rank: 2 }
      ]
    };
    expect(await brightdata.parse(body, noRedirects)).toEqual({ results: [{ url: 'https://www.facebook.com/groups/1/posts/2/', title: 'Pool builder?', snippet: 'Anyone recommend', published: null }], skipped: 1, postsFetched: 0 });
    await expect(brightdata.parse({ general: {} }, noRedirects)).rejects.toThrow(/^Bright Data answered with a body that does not fit/);
  });
});

describe('DataForSEO', () => {
  it('posts one live task for the first 10 US English results for one site and path, past the recency', () => {
    const request = dataforseo.request(call(recency('qdr:d'), [groups]), { login: 'me@example.com', password: key }, SEARCH_ENDPOINTS);
    expect(request).toMatchObject({
      url: new URL('https://api.dataforseo.com/v3/serp/google/organic/live/advanced'),
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`me@example.com:${key}`).toString('base64')}` }
    });
    expect(bodyOf(request)).toEqual([{ keyword: 'need a pool builder site:facebook.com/groups/', location_code: 2840, language_code: 'en', depth: 10, search_param: '&tbs=qdr:d' }]);
  });

  const answer = (items: unknown[] | null, task = { status_code: 20000, status_message: 'Ok.' }) => ({
    version: '0.1.20261201',
    status_code: 20000,
    status_message: 'Ok.',
    tasks: [{ ...task, result: [{ keyword: 'q', items }] }]
  });

  it('reads organic items and their time, leaving out other kinds and counting the malformed ones', async () => {
    const items = [
      { type: 'organic', url: 'https://www.facebook.com/groups/1/posts/2/', title: 'Pool builder?', description: 'Anyone', timestamp: '2026-12-21 09:15:00 +00:00' },
      { type: 'organic', url: 'https://www.facebook.com/groups/1/posts/3/', title: 'Undated', description: null },
      { type: 'people_also_ask', items: [] },
      { type: 'organic', url: 'bad', title: 'Bad link', description: '' },
      { title: 'No type' }
    ];
    expect(await dataforseo.parse(answer(items), noRedirects)).toEqual({
      results: [
        { url: 'https://www.facebook.com/groups/1/posts/2/', title: 'Pool builder?', snippet: 'Anyone', published: time('2026-12-21T09:15:00Z') },
        { url: 'https://www.facebook.com/groups/1/posts/3/', title: 'Undated', snippet: '', published: null }
      ],
      skipped: 2,
      postsFetched: 0
    });
    expect(await dataforseo.parse(answer(null), noRedirects)).toEqual({ results: [], skipped: 0, postsFetched: 0 });
    await expect(dataforseo.parse({ ...answer(null), tasks: [{ status_code: 20000, status_message: 'Ok.', result: null }] }, noRedirects)).rejects.toThrow(/^DataForSEO answered with a body that does not fit/);
  });

  it('fails on a status other than Ok, for the call or its task, and on an answer with no task', async () => {
    await expect(dataforseo.parse({ ...answer([]), status_code: 40100, status_message: 'You are not authorized.' }, noRedirects)).rejects.toMatchObject({ message: 'DataForSEO answered 40100', detail: 'You are not authorized.' });
    await expect(dataforseo.parse({ status_code: 40200, status_message: 'Payment Required.', tasks: null }, noRedirects)).rejects.toMatchObject({ message: 'DataForSEO answered 40200', detail: 'Payment Required.' });
    await expect(dataforseo.parse({ ...answer([]), tasks: [{ status_code: 40501, status_message: 'Invalid Field.', result: null }] }, noRedirects)).rejects.toMatchObject({ message: 'DataForSEO’s task answered 40501', detail: 'Invalid Field.' });
    expect(await dataforseo.parse({ ...answer([]), tasks: [{ status_code: 40102, status_message: 'No Search Results.', result: null }] }, noRedirects)).toEqual({ results: [], skipped: 0, postsFetched: 0 });
    await expect(dataforseo.parse(answer([], { status_code: 40501, status_message: 'Invalid Field.' }), noRedirects)).rejects.toMatchObject({ message: 'DataForSEO’s task answered 40501', detail: 'Invalid Field.' });
    await expect(dataforseo.parse({ ...answer([]), tasks: [] }, noRedirects)).rejects.toThrow('DataForSEO answered with no task');
    await expect(dataforseo.parse({ status_code: 20000 }, noRedirects)).rejects.toThrow(/^DataForSEO answered with a body that does not fit/);
    await expect(dataforseo.parse({ status_code: 20000, status_message: 'Ok.', tasks: 'none' }, noRedirects)).rejects.toThrow(/^DataForSEO answered with a body that does not fit/);
    await expect(dataforseo.parse({ ...answer([]), tasks: [{ result: [] }] }, noRedirects)).rejects.toThrow(/^DataForSEO answered with a body that does not fit/);
  });
});

describe('xAI', () => {
  it('asks Grok to search X between whole days, from the span’s first day up to the day after its last', () => {
    const request = xai.request(call(past, [{ domain: 'x.com', path: null }], ['for hire', 'my agency']), { apiKey: key }, SEARCH_ENDPOINTS);
    expect(request).toMatchObject({ url: new URL('https://api.grok.com/v1/responses'), method: 'POST', headers: { authorization: `Bearer ${key}` } });
    expect(bodyOf(request)).toEqual({
      model: 'grok-4.7',
      input: [
        {
          role: 'user',
          content: 'Find X posts where someone asks for, wants to buy, wants to hire or complains of: need a pool builder. Leave out posts that say "for hire" or "my agency". For each post, write one line saying what it asks for or complains of, then cite the post.'
        }
      ],
      tools: [{ type: 'x_search', from_date: '2026-12-18', to_date: '2026-12-22' }]
    });
    expect((bodyOf(xai.request(call(toNow, []), { apiKey: key }, SEARCH_ENDPOINTS)) as { input: { content: string }[] }).input[0]!.content).toBe(
      'Find X posts where someone asks for, wants to buy, wants to hire or complains of: need a pool builder. For each post, write one line saying what it asks for or complains of, then cite the post.'
    );
    expect(() => xai.request(call(recency('day')), { apiKey: key }, SEARCH_ENDPOINTS)).toThrow('xAI takes only a date range');
  });

  it('reads post ids and the time they carry', () => {
    expect(postIdOf('https://x.com/someone/status/1870000000000000000')).toBe('1870000000000000000');
    expect(postIdOf('https://twitter.com/i/status/1870000000000000000?s=20')).toBe('1870000000000000000');
    expect(postIdOf('https://www.x.com/a_b/status/123/photo/1')).toBe('123');
    for (const link of ['https://x.com/someone', 'https://x.com/someone/status/', 'https://x.com/someone/status/12a', 'https://evilx.com/a/status/1', 'http://x.com/a/status/1', 'https://x.com.evil/a/status/1', 'xhttps://x.com/a/status/1'])
      expect([link, postIdOf(link)]).toEqual([link, null]);
    expect(postedAt('1870000000000000000')).toEqual(new Date('2024-12-20T06:55:17.576Z'));
    expect(postedAt('4194304')).toEqual(new Date('2010-11-04T01:42:54.658Z'));
  });

  const id = '2002000000000000000';
  const text = 'Here is what I found:\n- A homeowner in Austin wants a pool builder quote [[1]](https://x.com/home/status/2002000000000000000)\n- Someone needs pool plans [[2]](https://x.com/i/status/2002000000000000001)';
  const first = text.indexOf('[[1]]');
  const second = text.indexOf('[[2]]');
  const answer = (annotations: unknown[], extra: object = {}) => ({
    id: 'resp_1',
    status: 'completed',
    output: [
      { type: 'custom_tool_call', name: 'x_keyword_search' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations }, { type: 'refusal' }] }
    ],
    citations: ['https://x.com/home/status/2002000000000000000'],
    usage: { input_tokens: 10, server_side_tool_usage_details: { x_search_calls: 2, x_posts_fetched: 14 } },
    ...extra
  });

  it('turns each X post Grok cites into a find with the line before its citation, once, and counts citations that are not X posts', async () => {
    const annotations = [
      { type: 'url_citation', url: 'https://x.com/home/status/2002000000000000000', start_index: first, end_index: first + 60, title: '1' },
      { type: 'url_citation', url: 'https://x.com/i/status/2002000000000000000', start_index: first, end_index: first + 60, title: '1' },
      { type: 'url_citation', url: 'https://x.com/i/status/2002000000000000001', start_index: second, end_index: second + 50, title: '2' },
      { type: 'url_citation', url: 'https://example.com/blog', start_index: 0, end_index: 5, title: '3' },
      { type: 'url_citation', url: 'https://x.com/a/status/1' }
    ];
    expect(await xai.parse(answer(annotations), noRedirects)).toEqual({
      results: [
        { url: `https://x.com/i/status/${id}`, title: null, snippet: '- A homeowner in Austin wants a pool builder quote', published: { at: postedAt(id), precision: 'time' } },
        { url: 'https://x.com/i/status/2002000000000000001', title: null, snippet: '- Someone needs pool plans', published: { at: postedAt('2002000000000000001'), precision: 'time' } }
      ],
      skipped: 2,
      postsFetched: 14
    });
  });

  it('reads citation positions as code points, as xAI documents them, so text with emoji before a citation is cut in the right place', async () => {
    const said = '😀😀😀 Need a builder agency [[1]](https://x.com/i/status/2002000000000000000)';
    const start = [...said].indexOf('[');
    expect(start).toBeLessThan(said.indexOf('['));
    const content = [{ type: 'output_text', text: said, annotations: [{ type: 'url_citation', url: `https://x.com/i/status/${id}`, start_index: start }] }];
    expect(await xai.parse({ ...answer([]), output: [{ type: 'message', content }] }, noRedirects)).toMatchObject({ results: [{ snippet: '😀😀😀 Need a builder agency' }] });
    const lines = `🏊 First line\n🏊🏊 Wants a pool [[1]](https://x.com/i/status/${id})`;
    const later = [{ type: 'output_text', text: lines, annotations: [{ type: 'url_citation', url: `https://x.com/i/status/${id}`, start_index: [...lines].indexOf('[') }] }];
    expect(await xai.parse({ ...answer([]), output: [{ type: 'message', content: later }] }, noRedirects)).toMatchObject({ results: [{ snippet: '🏊🏊 Wants a pool' }] });
  });

  it('reads an answer with no message or no citations as no finds, and fails on one without its usage', async () => {
    expect(await xai.parse({ ...answer([]), output: [] }, noRedirects)).toEqual({ results: [], skipped: 0, postsFetched: 14 });
    expect(await xai.parse({ ...answer([]), output: [{ type: 'message', content: [{ type: 'output_text', text: 'Nothing found.' }] }] }, noRedirects)).toEqual({ results: [], skipped: 0, postsFetched: 14 });
    const ignored = { type: 'reasoning', text: 'x', annotations: [{ type: 'url_citation', url: `https://x.com/i/status/${id}`, start_index: 0 }] };
    expect(await xai.parse({ ...answer([]), output: [{ type: 'message', content: [ignored] }] }, noRedirects)).toEqual({ results: [], skipped: 0, postsFetched: 14 });
    expect(await xai.parse({ ...answer([]), output: [{ type: 'message', content: [{ type: 'output_text', text: `Wants a builder\n[[1]](https://x.com/i/status/${id})`, annotations: [{ type: 'url_citation', url: `https://x.com/i/status/${id}`, start_index: 16 }] }] }] }, noRedirects)).toMatchObject({
      results: [{ snippet: '' }]
    });
    await expect(xai.parse({ ...answer([]), output: [{ type: 'message', content: [{ type: 'output_text', annotations: [] }] }] }, noRedirects)).rejects.toThrow(/^xAI answered with a body that does not fit/);
    await expect(xai.parse({ output: [] }, noRedirects)).rejects.toThrow(/^xAI answered with a body that does not fit/);
    await expect(xai.parse({ ...answer([]), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }, noRedirects)).rejects.toMatchObject({ message: 'xAI answered with status incomplete', detail: { reason: 'max_output_tokens' } });
    await expect(xai.parse({ ...answer([]), status: 'failed', error: { code: 'server_error', message: 'boom' } }, noRedirects)).rejects.toMatchObject({ message: 'xAI answered with status failed', detail: { code: 'server_error', message: 'boom' } });
    await expect(xai.parse({ ...answer([]), output: [{ type: 'message', content: 'text' }] }, noRedirects)).rejects.toThrow(/^xAI answered with a body that does not fit/);
  });
});

describe('Gemini', () => {
  it('asks Gemini to search Google, naming the sites, the days a day wider than the span and the phrases to leave out', () => {
    const request = gemini.request(call(past, [reddit, groups], ['for hire', 'my agency']), { apiKey: key }, SEARCH_ENDPOINTS);
    expect(request).toMatchObject({ url: new URL('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent'), method: 'POST', headers: { 'x-goog-api-key': key } });
    expect(bodyOf(request)).toEqual({
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: 'Search Google for public posts where someone asks for, wants to buy, wants to hire or complains of: need a pool builder. Only pages on site:reddit.com, site:facebook.com/groups/. Search each of these sites, and favor none of them. Only posts published from 2026-12-17 to 2026-12-22. Leave out pages whose title says "for hire" or "my agency". Name each post you find in one sentence.'
            }
          ]
        }
      ],
      tools: [{ google_search: {} }]
    });
    expect(promptOf(call(toNow, []))).toBe('Search Google for public posts where someone asks for, wants to buy, wants to hire or complains of: need a pool builder. Only posts published from 2026-12-17 to 2026-12-22. Name each post you find in one sentence.');
    expect(() => promptOf(call(recency('day')))).toThrow('Gemini takes only a date range');
  });

  const redirect = (n: number) => `${standIn.origin}/grounding-api-redirect/${n}`;
  const tools = (): ParseTools => ({ resolveRedirect: link => resolveRedirect(captureLogs().logger, link, standIn.origin, { name: 'Gemini', signal: new AbortController().signal, timeoutMs: 2_000 }) });

  it('turns each grounding chunk into a find at the page its redirect points to, with the sentences grounded on it', async () => {
    standIn.answer('/grounding-api-redirect/0', { status: 302, headers: { location: 'https://www.reddit.com/r/a/' }, body: '' });
    standIn.answer('/grounding-api-redirect/1', { status: 200, body: 'not a redirect' });
    standIn.answer('/grounding-api-redirect/2', { status: 302, headers: { location: 'https://www.quora.com/b' }, body: '' });
    const body = {
      candidates: [
        {
          content: { parts: [{ text: 'A homeowner wants a pool builder. Someone asks on Quora.' }], role: 'model' },
          finishReason: 'STOP',
          groundingMetadata: {
            webSearchQueries: ['pool builder'],
            groundingChunks: [
              { web: { uri: redirect(0), title: 'reddit.com' } },
              { web: { uri: redirect(1), title: 'gone.example' } },
              { web: { title: 'no uri' } },
              { web: { uri: redirect(2), title: 'quora.com' } },
              { web: { uri: 'https://example.com/direct', title: 'example.com' } }
            ],
            groundingSupports: [
              { segment: { startIndex: 0, endIndex: 33, text: 'A homeowner wants a pool builder.' }, groundingChunkIndices: [0] },
              { segment: { startIndex: 34, endIndex: 56, text: 'Someone asks on Quora.' }, groundingChunkIndices: [0, 3] },
              { segment: { startIndex: 0 }, groundingChunkIndices: [0] }
            ]
          }
        }
      ]
    };
    expect(await gemini.parse(body, tools())).toEqual({
      results: [
        { url: 'https://www.reddit.com/r/a/', title: null, snippet: 'A homeowner wants a pool builder. Someone asks on Quora.', published: null },
        { url: 'https://www.quora.com/b', title: null, snippet: 'Someone asks on Quora.', published: null }
      ],
      skipped: 4,
      postsFetched: 0
    });
  });

  it('reads a finished answer given without searching as no finds, and fails on one that stopped early or has no candidate', async () => {
    expect(await gemini.parse({ candidates: [{ content: { parts: [{ text: 'Hi' }] }, finishReason: 'STOP' }] }, tools())).toEqual({ results: [], skipped: 0, postsFetched: 0 });
    expect(await gemini.parse({ candidates: [{ finishReason: 'STOP', groundingMetadata: {} }] }, tools())).toEqual({ results: [], skipped: 0, postsFetched: 0 });
    await expect(gemini.parse({ candidates: [{ finishReason: 'SAFETY', groundingMetadata: { groundingChunks: [] } }] }, tools())).rejects.toThrow('Gemini stopped its answer early: SAFETY');
    await expect(gemini.parse({ candidates: [{ finishReason: 'MAX_TOKENS' }] }, tools())).rejects.toThrow('Gemini stopped its answer early: MAX_TOKENS');
    await expect(gemini.parse({ candidates: [{ groundingMetadata: {} }] }, tools())).rejects.toThrow(/^Gemini answered with a body that does not fit/);
    await expect(gemini.parse({ candidates: [], promptFeedback: { blockReason: 'SAFETY' } }, tools())).rejects.toThrow(/^Gemini answered with a body that does not fit/);
  });
});

describe('every provider', () => {
  const now = new Date('2026-12-21T15:00:00.000Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const LOOK_BACKS = { '1h': HOUR_MS, '6h': 6 * HOUR_MS, '24h': DAY_MS, '3d': 3 * DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS } as const;
  /** The filter each provider sends for each look-back the builder offers, and for 10 to 5 days ago: a recency value, a range, or refused. */
  const EXPECTED = {
    perplexity: ['hour', 'day', 'day', 'range', 'week', 'range', 'range'],
    brave: ['pd', 'pd', 'pd', 'range', 'pw', 'pm', 'range'],
    tavily: ['day', 'day', 'day', 'range', 'week', 'range', 'range'],
    youcom: ['day', 'day', 'day', 'range', 'week', 'range', 'range'],
    exa: ['range', 'range', 'range', 'range', 'range', 'range', 'range'],
    parallel: ['range', 'range', 'range', 'range', 'range', 'range', 'refused'],
    brightdata: ['qdr:h', 'qdr:d', 'qdr:d', 'qdr:w', 'qdr:w', 'qdr:y', 'refused'],
    dataforseo: ['qdr:h', 'qdr:d', 'qdr:d', 'qdr:w', 'qdr:w', 'qdr:y', 'refused'],
    xai: ['range', 'range', 'range', 'range', 'range', 'range', 'range'],
    gemini: ['range', 'range', 'range', 'range', 'range', 'range', 'range'],
    apify: ['range', 'range', 'range', 'range', 'range', 'range', 'range']
  } as const;
  const spans = [...Object.values(LOOK_BACKS).map(back => ({ since: ago(back), until: null })), { since: ago(10 * DAY_MS), until: ago(5 * DAY_MS) }];

  it('maps each look-back to the filter its docs offer, and builds a request with it', () => {
    for (const [provider, expected] of Object.entries(EXPECTED) as [keyof typeof EXPECTED, readonly string[]][]) {
      const adapter = ADAPTERS[provider];
      const got = spans.map(span => {
        let window;
        try {
          window = chooseWindow(provider, adapter.window, span, now);
        } catch {
          return 'refused';
        }
        adapter.request({ text: 'q', language: null, exclusions: [], filters: provider === 'apify' ? [reddit] : [], window }, { apiKey: key, zone: 'z', login: 'l', password: key }, SEARCH_ENDPOINTS);
        return window.kind === 'range' ? 'range' : window.value;
      });
      expect([provider, got]).toEqual([provider, expected]);
    }
  });

  it('takes as many calls as its site filter needs for every site but the open web', () => {
    const sites = SITE_IDS.filter(id => id !== 'web' && id !== 'x');
    const window = { kind: 'recency', value: 'day' } as const;
    const calls = Object.fromEntries(Object.values(ADAPTERS).filter(adapter => adapter.sites === null).map(adapter => [adapter.provider, planCalls(adapter, { text: 'q', language: 'en', exclusions: [], sites, subreddits: [] }, window).length]));
    expect(calls).toEqual({ perplexity: 9, brightdata: 16, dataforseo: 16, gemini: 1, parallel: 9, youcom: 9, brave: 15, tavily: 9, exa: 9 });
    expect(ADAPTERS.xai.sites).toEqual(['x']);
  });
});

describe('a search on Indeed', () => {
  it('asks the providers that take paths for job ads alone, not for Indeed’s lists of jobs', () => {
    const asked = [brightdata, dataforseo, exa].map(adapter => {
      const [only, ...more] = planCalls(adapter, { text: 'pool', language: 'en', exclusions: [], sites: ['indeed'], subreddits: [] }, adapter === exa ? toNow : recency('qdr:d'));
      expect(more).toEqual([]);
      return bodyOf(adapter.request(only!, { apiKey: key, zone: 'serp', login: 'l', password: 'p' }, SEARCH_ENDPOINTS));
    }) as [{ url: string }, [{ keyword: string }], { includeDomains: string[] }];
    expect([new URL(asked[0].url).searchParams.get('q'), asked[1][0].keyword, asked[2].includeDomains]).toEqual(['pool site:indeed.com/viewjob', 'pool site:indeed.com/viewjob', ['indeed.com/viewjob']]);
  });
});

describe('the language of a call', () => {
  const askedIn = (adapter: SearchAdapter, window: Window, language: Language | null) => adapter.request(call(window, [reddit], [], language), { apiKey: key, zone: 'serp', login: 'l', password: 'p' }, SEARCH_ENDPOINTS);
  const added = (adapter: SearchAdapter, window: Window, language: Language) => {
    const [without, asked] = [null, language].map(each => bodyOf(askedIn(adapter, window, each)) as Record<string, unknown>);
    return Object.fromEntries(Object.entries(asked!).filter(([name, value]) => JSON.stringify(value) !== JSON.stringify(without![name])));
  };

  it.each(['en', 'es', 'pt'] as const)('is one Perplexity and Tavily leave out all but, in %s', language => {
    expect(added(perplexity, recency('hour'), language)).toEqual({ search_language_filter: [language] });
    expect(added(tavily, recency('week'), language)).toEqual({ language, filter_by_language: true });
  });

  it.each([['en', 'en', 'EN'], ['es', 'es', 'ES'], ['pt', 'pt-br', 'PT-BR']] as const)('goes to Brave and You.com by their own codes, in %s', (language, braveCode, youcomCode) => {
    expect(askedIn(brave, recency('pd'), language).url.searchParams.get('search_lang')).toBe(braveCode);
    expect(added(youcom, recency('month'), language)).toEqual({ language: youcomCode });
  });

  it.each([['en', 'lang_en', 'en', 2840], ['es', 'lang_es', 'es', 2724], ['pt', 'lang_pt', 'pt-BR', 2076]] as const)('goes to Google with its country where that is asked for, in %s', (language, lr, code, location) => {
    const google = new URL((bodyOf(askedIn(brightdata, recency('qdr:h'), language)) as { url: string }).url);
    expect(Object.fromEntries(google.searchParams)).toEqual({ q: 'need a pool builder site:reddit.com', tbs: 'qdr:h', lr, hl: code });
    expect(bodyOf(askedIn(dataforseo, recency('qdr:d'), language))).toMatchObject([{ language_code: code, location_code: location }]);
  });

  it.each([['en', 'English'], ['es', 'Spanish'], ['pt', 'Portuguese']] as const)('is asked for in words where there is no setting for it, in %s', (language, name) => {
    expect(added(parallel, toNow, language)).toEqual({ objective: `need a pool builder. Only posts written in ${name}.` });
    expect(askedIn(xai, toNow, language).body).toContain(`Find X posts written in ${name} where someone`);
    expect(askedIn(xai, toNow, language).body).toContain(`write one line in ${name} saying`);
    expect(promptOf(call(toNow, [reddit], [], language))).toMatch(new RegExp(`public posts written in ${name} where someone .* in one sentence in ${name}\\.$`));
  });

  it('is what Exa reads from the words themselves', () => {
    expect(added(exa, toNow, 'pt')).toEqual({});
  });
});
