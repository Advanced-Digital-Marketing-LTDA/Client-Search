import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaces } from '../db/schema.js';
import { saveProviderKey, type KeySettings } from '../providers/keys.js';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import type { SearchAdapter, SearchProviderId } from './adapter.js';
import { ADAPTERS, planCalls, searchCommunity, searchProvider, SearchStopped, type SearchContext, type SearchQuery } from './run.js';
import { SITE_IDS, SITES, type SiteId } from '../../search/sites.js';
import { DAY_MS, HOUR_MS } from './window.js';

const { db, pool } = appConnection();
let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(async () => {
  await standIn.close();
  await pool.end();
});

const sealKey = randomBytes(32);
const now = new Date('2026-12-21T15:00:00.000Z');
const ago = (ms: number) => new Date(now.getTime() - ms);
const newWorkspace = async () => (await db.insert(workspaces).values({ name: 'Search test' }).returning({ id: workspaces.id }))[0]!.id;
const settings = (mode: KeySettings['mode'], appKeys: KeySettings['appKeys'] = {}): KeySettings => ({ mode, appKeys, sealKey });
const contextOf = (logs = captureLogs(), keys = settings('self-hosted')): SearchContext => ({ db, logger: logs.logger, keys, endpoints: standIn.endpoints, signal: new AbortController().signal, timeoutMs: 2_000, now });
const pathOf = (provider: SearchProviderId) => new URL(standIn.endpoints[provider]).pathname;
const requestsTo = (provider: SearchProviderId, after: number) => standIn.received().slice(after).filter(request => request.path === pathOf(provider));
const query = (overrides: Partial<SearchQuery> = {}): SearchQuery => ({ text: 'need a pool builder', language: 'en', exclusions: [], sites: ['reddit'], since: ago(HOUR_MS), until: null, ...overrides });
/** A workspace with its own key for the provider, on a self-hosted server. */
const withKey = async (provider: SearchProviderId, values: Record<string, string>) => {
  const workspaceId = await newWorkspace();
  await saveProviderKey(db, captureLogs().logger, sealKey, workspaceId, provider, values, now);
  return workspaceId;
};
const result = (url: string, extra: object = {}) => ({ title: 'Need a pool builder', url, snippet: 'Who can build one?', date: null, ...extra });

describe('searchCommunity', () => {
  it('looks for a week of posts in one group, by its address where the service takes one', async () => {
    const workspaceId = await withKey('exa', { apiKey: randomUUID() });
    const exa = (url: string, publishedDate: string) => ({ title: 'Green water', url, publishedDate, text: 'Why?', highlights: ['Why?'] });
    standIn.answer(pathOf('exa'), { body: { results: [exa('https://www.reddit.com/r/pools/comments/first/', now.toISOString())] } });
    standIn.answer(pathOf('exa'), { body: { results: [exa('https://www.reddit.com/r/Pools/comments/a/', ago(6 * DAY_MS).toISOString()), exa('https://www.reddit.com/r/pools/comments/old/', ago(8 * DAY_MS).toISOString()), exa('https://www.reddit.com/r/spas/comments/b/', now.toISOString())] } });
    const before = standIn.received().length;
    const outcome = await searchCommunity(contextOf(), workspaceId, 'exa', { key: 'reddit.com/r/pools', texts: ['any tips', 'why does'] });
    expect(outcome).toMatchObject({ finds: [{ url: 'https://www.reddit.com/r/pools/comments/first/' }, { url: 'https://www.reddit.com/r/Pools/comments/a/', site: 'reddit.com/r/pools' }], calls: 2, postsFetched: 0 });
    for (const [at, query] of ['any tips', 'why does'].entries()) expect(JSON.parse(requestsTo('exa', before)[at]!.body)).toMatchObject({ query, includeDomains: ['reddit.com/r/pools'], startPublishedDate: ago(7 * DAY_MS).toISOString() });
  });

  it.each([
    ['reddit.com/r/pools', 'pools ', 'reddit.com', 'https://www.reddit.com/r/pools/comments/a/'],
    ['x.com', '', 'x.com', 'https://x.com/ana/status/1'],
    ['mastodon.example', '', 'mastodon.example', 'https://mastodon.example/@ana/1']
  ])('looks for posts in %s on a service that takes only whole sites, and keeps those in it', async (key, within, domain, url) => {
    const workspaceId = await withKey('perplexity', { apiKey: randomUUID() });
    standIn.answer(pathOf('perplexity'), { body: { results: [] } });
    standIn.answer(pathOf('perplexity'), { body: { results: [result(url), result('https://www.reddit.com/r/spas/comments/a/'), result('https://other.example/@ana/1')] } });
    const before = standIn.received().length;
    const { finds } = await searchCommunity(contextOf(), workspaceId, 'perplexity', { key, texts: ['any tips', 'why does'] });
    expect(finds.map(find => find.url)).toEqual([url]);
    // A community's posts are read in whatever language they are in.
    for (const { body } of requestsTo('perplexity', before)) expect(JSON.parse(body)).not.toHaveProperty('search_language_filter');
    for (const [at, text] of ['any tips', 'why does'].entries()) expect(JSON.parse(requestsTo('perplexity', before)[at]!.body)).toMatchObject({ query: `${within}${text}`, search_domain_filter: [domain], search_recency_filter: 'week' });
  });

  it('refuses the service that only looks for people who want to hire', async () => {
    const workspaceId = await withKey('xai', { apiKey: randomUUID() });
    const before = standIn.received().length;
    await expect(searchCommunity(contextOf(), workspaceId, 'xai', { key: 'x.com', texts: ['any tips', 'why does'] })).rejects.toThrow('it does not look for ordinary posts');
    expect(standIn.received()).toHaveLength(before);
  });
});

/** What the log says of finds that could not be checked for the phrases to leave out. */
const UNCHECKED = 'Search results not checked for phrases to leave out';

describe('searchProvider', () => {
  it('searches on the workspace’s own key and keeps each find once, on a picked site, inside the span and with no left-out phrase in its title', async () => {
    const apiKey = randomUUID();
    const workspaceId = await withKey('perplexity', { apiKey });
    standIn.answer(pathOf('perplexity'), {
      body: {
        id: 'r1',
        results: [
          result('https://www.reddit.com/r/pools/comments/a/', { date: '2026-12-21' }),
          result('https://www.reddit.com/r/pools/comments/a/'),
          result('https://www.facebook.com/groups/1/posts/2/'),
          result('https://www.reddit.com/r/pools/comments/old/', { date: '2026-12-19' }),
          result('https://www.reddit.com/r/forhire/comments/b/', { title: 'Pool builder FOR HIRE' }),
          result('https://www.reddit.com/r/pools/comments/c/', { title: 'My Agency builds pools' }),
          result('https://www.reddit.com/r/pools/comments/replied/', { snippet: 'Who can build one? Reply: my agency is for hire' }),
          result('https://old.reddit.com/r/pools/comments/d/'),
          { title: 'Malformed', url: 'nope', snippet: '', date: null }
        ]
      }
    });
    const before = standIn.received().length;
    const logs = captureLogs();
    const outcome = await searchProvider(contextOf(logs), workspaceId, 'perplexity', query({ exclusions: ['for hire', 'my agency'] }));
    expect(outcome).toEqual({
      finds: [
        { url: 'https://www.reddit.com/r/pools/comments/a/', title: 'Need a pool builder', snippet: 'Who can build one?', published: { at: new Date('2026-12-21T00:00:00Z'), precision: 'day' }, site: 'reddit' },
        { url: 'https://www.reddit.com/r/pools/comments/replied/', title: 'Need a pool builder', snippet: 'Who can build one? Reply: my agency is for hire', published: null, site: 'reddit' },
        { url: 'https://old.reddit.com/r/pools/comments/d/', title: 'Need a pool builder', snippet: 'Who can build one?', published: null, site: 'reddit' }
      ],
      calls: 1,
      postsFetched: 0
    });
    const [sent] = requestsTo('perplexity', before);
    expect(sent?.headers.authorization).toBe(`Bearer ${apiKey}`);
    expect(JSON.parse(sent!.body)).toEqual({ query: 'need a pool builder', max_results: 20, search_type: 'fast', search_language_filter: ['en'], search_domain_filter: ['reddit.com'], search_recency_filter: 'hour' });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Search results left out', workspaceId, provider: 'perplexity', skipped: 1 }));
    expect(logs.lines().at(-1)).toMatchObject({
      level: 20,
      msg: 'Search finished',
      workspaceId,
      provider: 'perplexity',
      source: 'workspace',
      window: { kind: 'recency', value: 'hour' },
      calls: 1,
      finds: 3,
      postsFetched: 0,
      skipped: 1,
      offSite: 1,
      outsideSpan: 1,
      leftOut: 2,
      repeated: 1
    });
    expect(logs.raw()).not.toContain(apiKey);
  });

  it('uses the app’s key on a hosted plan', async () => {
    const workspaceId = await newWorkspace();
    const apiKey = randomUUID();
    standIn.answer(pathOf('tavily'), { body: { results: [] } });
    const before = standIn.received().length;
    const logs = captureLogs();
    expect(await searchProvider(contextOf(logs, settings('hosted', { tavily: { apiKey } })), workspaceId, 'tavily', query())).toEqual({ finds: [], calls: 1, postsFetched: 0 });
    expect(requestsTo('tavily', before)[0]?.headers.authorization).toBe(`Bearer ${apiKey}`);
    expect(logs.lines().at(-1)).toMatchObject({ msg: 'Search finished', source: 'app' });
    expect(logs.lines().some(line => line.msg === 'Search results left out')).toBe(false);
  });

  it('takes one call a site on Brave, plus one for the open web, and counts each', async () => {
    const workspaceId = await withKey('brave', { apiKey: randomUUID() });
    const page = (url: string) => ({ type: 'search', web: { results: [{ title: 't', url, description: 'd' }] } });
    standIn.answer(pathOf('brave'), { body: page('https://www.quora.com/a') });
    standIn.answer(pathOf('brave'), { body: page('https://www.indiehackers.com/b') });
    standIn.answer(pathOf('brave'), { body: page('https://example.com/c') });
    const before = standIn.received().length;
    const outcome = await searchProvider(contextOf(), workspaceId, 'brave', query({ sites: ['forums', 'web'], since: ago(DAY_MS) }));
    expect(outcome.calls).toBe(3);
    expect(outcome.finds.map(find => [find.url, find.site])).toEqual([
      ['https://www.quora.com/a', 'forums'],
      ['https://www.indiehackers.com/b', 'forums'],
      ['https://example.com/c', 'web']
    ]);
    expect(requestsTo('brave', before).map(request => request.query.get('q'))).toEqual(['need a pool builder site:quora.com', 'need a pool builder site:indiehackers.com', 'need a pool builder']);
  });

  it('keeps a find that two calls return once, and drops one dated after the search', async () => {
    const workspaceId = await withKey('brave', { apiKey: randomUUID() });
    const page = (...results: object[]) => ({ type: 'search', web: { results } });
    standIn.answer(pathOf('brave'), { body: page({ title: 't', url: 'https://www.quora.com/a', description: 'd' }, { title: 't', url: 'https://www.quora.com/later', description: 'd', page_age: '2026-12-21T15:00:01' }) });
    standIn.answer(pathOf('brave'), { body: page({ title: 't', url: 'https://www.quora.com/a', description: 'd' }) });
    const logs = captureLogs();
    const outcome = await searchProvider(contextOf(logs), workspaceId, 'brave', query({ sites: ['forums'], since: ago(DAY_MS) }));
    expect(outcome.finds.map(find => find.url)).toEqual(['https://www.quora.com/a']);
    expect(logs.lines().at(-1)).toMatchObject({ msg: 'Search finished', calls: 2, finds: 1, repeated: 1, outsideSpan: 1 });
  });

  it('stops at the first call that fails, logging how many calls it began', async () => {
    const workspaceId = await withKey('brave', { apiKey: randomUUID() });
    standIn.answer(pathOf('brave'), { body: { type: 'search' } });
    standIn.answer(pathOf('brave'), { status: 500, body: 'boom' });
    const before = standIn.received().length;
    const logs = captureLogs();
    await expect(searchProvider(contextOf(logs), workspaceId, 'brave', query({ sites: ['forums', 'web'], since: ago(DAY_MS) }))).rejects.toMatchObject({ constructor: SearchStopped, provider: 'Brave', message: 'Brave answered 500', cause: expect.any(Error) });
    expect(requestsTo('brave', before)).toHaveLength(2);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search stopped', workspaceId, provider: 'brave', callsStarted: 2, calls: 3, err: { message: 'Brave answered 500' } });
  });

  const scraperPath = (actor: string) => `${pathOf('apify')}${actor}/run-sync-get-dataset-items`;
  const redditPost = (id: string, extra: object = {}) => ({ title: 'Need an SEO agency', permalink: `/r/localseo/comments/${id}/need/`, createdAt: '2026-12-21T14:30:00.000000+0000', body: 'Who can take over our SEO?', removedByCategory: null, ...extra });

  it('runs a scraper for each site on Apify at the same time, and keeps what each brings inside the span', async () => {
    const workspaceId = await withKey('apify', { apiKey: randomUUID() });
    // Each answer waits until all four are asked for, which calls made one after another never are.
    const { promise: allAsked, resolve } = Promise.withResolvers<void>();
    let asked = 0;
    const respond = (rows: object[]) => () => {
      asked += 1;
      if (asked === 4) resolve();
      return { status: 201, body: rows, after: allAsked };
    };
    standIn.respond(scraperPath('valig~indeed-jobs-scraper'), respond([{ url: 'https://www.indeed.com/viewjob?jk=1', title: 'Freelance SEO', dateOnIndeed: '2026-12-21T14:40:00.000Z', description: { text: 'A project.' } }]));
    standIn.respond(scraperPath('clearpath~reddit-search-scraper'), respond([redditPost('a'), redditPost('old', { createdAt: '2026-12-21T13:59:00.000000+0000' })]));
    standIn.respond(scraperPath('apidojo~instagram-hashtag-scraper'), respond([{ noResults: true }]));
    const outcome = await searchProvider(contextOf(), workspaceId, 'apify', query({ sites: ['indeed', 'reddit', 'instagram'], subreddits: ['localseo'] }));
    expect(outcome).toMatchObject({ calls: 4, postsFetched: 0 });
    expect(outcome.finds.map(({ url, site }) => [url, site])).toEqual([
      ['https://www.indeed.com/viewjob?jk=1', 'indeed'],
      ['https://www.reddit.com/r/localseo/comments/a/need/', 'reddit']
    ]);
  });

  it('waits for a scraper longer than for an engine', async () => {
    const workspaceId = await withKey('apify', { apiKey: randomUUID() });
    standIn.answer(scraperPath('clearpath~reddit-search-scraper'), { status: 201, body: [redditPost('slow')], delayMs: 300 });
    const { finds } = await searchProvider({ ...contextOf(), timeoutMs: 50 }, workspaceId, 'apify', query());
    expect(finds).toHaveLength(1);
  });

  it('fails the search when a scraper’s run fails, never taking the others’ posts for all there is', async () => {
    const workspaceId = await withKey('apify', { apiKey: randomUUID() });
    standIn.answer(scraperPath('valig~indeed-jobs-scraper'), { status: 400, body: { error: { type: 'run-failed', message: 'Actor run did not succeed' } } });
    standIn.answer(scraperPath('clearpath~reddit-search-scraper'), { status: 201, body: [redditPost('b')] });
    const logs = captureLogs();
    await expect(searchProvider(contextOf(logs), workspaceId, 'apify', query({ sites: ['indeed', 'reddit'] }))).rejects.toMatchObject({ constructor: SearchStopped, provider: 'Apify', message: 'Apify answered 400', keyRefused: false });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Search stopped', provider: 'apify', callsStarted: 2, calls: 2 }));
  });

  it('takes a refused Apify token for the key’s fault', async () => {
    const workspaceId = await withKey('apify', { apiKey: randomUUID() });
    standIn.answer(scraperPath('clearpath~reddit-search-scraper'), { status: 401, body: { error: { type: 'user-or-token-not-found' } } });
    await expect(searchProvider(contextOf(), workspaceId, 'apify', query())).rejects.toMatchObject({ message: 'Apify answered 401', keyRefused: true });
  });

  const subreddits = ['seo', 'localseo', 'webdev', 'design', 'smallbusiness', 'marketing', 'agency'];

  it('runs at most 5 scrapers at once, and keeps the finds of all', async () => {
    const workspaceId = await withKey('apify', { apiKey: randomUUID() });
    const path = scraperPath('clearpath~reddit-search-scraper');
    const { promise: firstFive, resolve } = Promise.withResolvers<void>();
    let asked = 0;
    standIn.respond(path, () => {
      asked += 1;
      return { status: 201, body: [redditPost(`n${asked}`)], after: firstFive };
    });
    const searching = searchProvider(contextOf(), workspaceId, 'apify', query({ subreddits }));
    await expect.poll(() => asked).toBe(5);
    // Long enough for a sixth to arrive, were it sent.
    await new Promise(done => setTimeout(done, 100));
    expect(asked).toBe(5);
    resolve();
    const { finds, calls } = await searching;
    expect([calls, asked, finds.length]).toEqual([8, 8, 8]);
  });

  it('stops waiting for the scrapers under way when one fails, starts no more, and logs what became of each', async () => {
    const workspaceId = await withKey('apify', { apiKey: randomUUID() });
    const path = scraperPath('clearpath~reddit-search-scraper');
    const { promise: never, resolve } = Promise.withResolvers<void>();
    let asked = 0;
    standIn.respond(path, () => {
      asked += 1;
      return asked === 5 ? { status: 400, body: {} } : { status: 201, body: [], after: never };
    });
    const logs = captureLogs();
    await expect(searchProvider(contextOf(logs), workspaceId, 'apify', query({ subreddits }))).rejects.toThrow('Apify answered 400');
    await expect.poll(() => logs.lines().filter(line => line.msg === 'Work done together failed').map(line => line.stopped).toSorted()).toEqual([false, true, true, true, true]);
    expect(asked).toBe(5);
    resolve();
  });

  it('refuses a site Apify has no scraper for', async () => {
    const workspaceId = await withKey('apify', { apiKey: randomUUID() });
    await expect(searchProvider(contextOf(), workspaceId, 'apify', query({ sites: ['reddit', 'upwork'] }))).rejects.toThrow('it does not search Upwork');
    await expect(searchCommunity(contextOf(), workspaceId, 'apify', { key: 'reddit.com/r/pools', texts: ['any tips'] })).rejects.toThrow('it does not look for ordinary posts');
  });

  it('sends nothing once the search is called off', async () => {
    const workspaceId = await withKey('tavily', { apiKey: randomUUID() });
    const caller = new AbortController();
    caller.abort();
    const before = standIn.received().length;
    const logs = captureLogs();
    await expect(searchProvider({ ...contextOf(logs), signal: caller.signal }, workspaceId, 'tavily', query())).rejects.toThrow('Tavily could not be reached');
    expect(standIn.received()).toHaveLength(before);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search stopped', callsStarted: 1 });
  });

  it('refuses, logged and with no call, a span that starts or ends after the search', async () => {
    const workspaceId = await withKey('perplexity', { apiKey: randomUUID() });
    for (const [overrides, reason] of [
      [{ since: new Date(now.getTime() + 1) }, 'it starts after now'],
      [{ since: ago(HOUR_MS), until: new Date(now.getTime() + 1) }, 'it ends after now']
    ] as const) {
      const logs = captureLogs();
      await refusedWith(logs, searchProvider(contextOf(logs), workspaceId, 'perplexity', query(overrides)), `Perplexity search for workspace ${workspaceId} refused: ${reason}`, reason);
    }
    const result = { title: 'Need a pool builder', url: 'https://www.reddit.com/r/pools/comments/n/', snippet: 'Need a pool builder', date: null };
    for (const span of [{ since: ago(HOUR_MS), until: now }, { since: now }]) {
      standIn.answer(pathOf('perplexity'), { body: { results: [result] } });
      const before = standIn.received().length;
      const outcome = await searchProvider(contextOf(), workspaceId, 'perplexity', query(span));
      expect(standIn.received()).toHaveLength(before + 1);
      expect(outcome).toEqual({ calls: 1, postsFetched: 0, finds: [{ url: result.url, title: result.title, snippet: result.snippet, published: null, site: 'reddit' }] });
    }
  });

  it('adds up the X posts xAI read', async () => {
    const workspaceId = await withKey('xai', { apiKey: randomUUID() });
    const text = 'Wants a pool builder [[1]](https://x.com/i/status/2002000000000000000)';
    standIn.answer(pathOf('xai'), {
      body: {
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text, annotations: [{ type: 'url_citation', url: 'https://x.com/i/status/2002000000000000000', start_index: 21, end_index: text.length }] }] }],
        usage: { server_side_tool_usage_details: { x_search_calls: 1, x_posts_fetched: 9 } }
      }
    });
    const logs = captureLogs();
    const outcome = await searchProvider(contextOf(logs), workspaceId, 'xai', query({ sites: ['x'], since: new Date('2025-01-01T00:00:00Z') }));
    expect(outcome).toMatchObject({ calls: 1, postsFetched: 9, finds: [{ url: 'https://x.com/i/status/2002000000000000000', site: 'x', snippet: 'Wants a pool builder' }] });
    expect(logs.lines().at(-1)).toMatchObject({ msg: 'Search finished', undated: 0 });
  });

  it('looks for a left-out phrase in what an engine says of a post it gives no title for', async () => {
    const workspaceId = await withKey('gemini', { apiKey: randomUUID() });
    const says = ['Wants a pool.', 'A pool builder For Hire.'];
    for (const at of says.keys()) standIn.answer(`/grounding-api-redirect/said${at}`, { status: 302, headers: { location: `https://www.reddit.com/r/pools/comments/said${at}/` }, body: '' });
    const groundingChunks = says.map((_, at) => ({ web: { uri: `${standIn.origin}/grounding-api-redirect/said${at}`, title: 'reddit.com' } }));
    const groundingSupports = says.map((text, at) => ({ segment: { text }, groundingChunkIndices: [at] }));
    standIn.answer(pathOf('gemini'), { body: { candidates: [{ finishReason: 'STOP', groundingMetadata: { groundingChunks, groundingSupports } }] } });
    const { finds } = await searchProvider(contextOf(), workspaceId, 'gemini', query({ exclusions: ['for hire'], since: ago(2 * DAY_MS) }));
    expect(finds.map(find => find.url)).toEqual(['https://www.reddit.com/r/pools/comments/said0/']);
  });

  it.each([[null, 'exa'], ['', 'perplexity'], [' ', 'perplexity']] as const)('looks for a left-out phrase in the text of a post whose title is %j, from %s', async (title, provider) => {
    const workspaceId = await withKey(provider, { apiKey: randomUUID() });
    const says = ['Wants a pool.', 'A pool builder For Hire.'];
    const urls = says.map((_, at) => `https://www.reddit.com/r/pools/comments/bare${at}/`);
    standIn.answer(pathOf(provider), { body: { results: says.map((text, at) => ({ title, url: urls[at], snippet: text, date: null, highlights: [text] })) } });
    const logs = captureLogs();
    const { finds } = await searchProvider(contextOf(logs), workspaceId, provider, query({ exclusions: ['for hire'] }));
    expect(finds.map(find => find.url)).toEqual([urls[0]]);
    expect(logs.lines().filter(line => line.msg === UNCHECKED)).toEqual([]);
  });

  it.each([[['for hire'], [1]], [[], []]])('with %j to leave out, warns of the finds that have no words to check: %j', async (exclusions, counts) => {
    const workspaceId = await withKey('perplexity', { apiKey: randomUUID() });
    const results = [['', ' '], ['', 'Wants a pool.'], ['Wants a pool', '']].map(([title, snippet], at) => ({ title, snippet, url: `https://www.reddit.com/r/pools/comments/words${at}/`, date: null }));
    standIn.answer(pathOf('perplexity'), { body: { results } });
    const logs = captureLogs();
    const { finds } = await searchProvider(contextOf(logs), workspaceId, 'perplexity', query({ exclusions }));
    expect(finds).toHaveLength(3);
    const warned = logs.lines().filter(line => line.msg === UNCHECKED);
    expect(warned).toEqual(counts.map(unchecked => expect.objectContaining({ level: 40, workspaceId, provider: 'perplexity', unchecked })));
  });

  it('reads each Gemini link through Google’s redirect', async () => {
    const workspaceId = await withKey('gemini', { apiKey: randomUUID() });
    standIn.answer('/grounding-api-redirect/a', { status: 302, headers: { location: 'https://www.reddit.com/r/pools/comments/z/' }, body: '' });
    standIn.answer(pathOf('gemini'), {
      body: { candidates: [{ finishReason: 'STOP', groundingMetadata: { groundingChunks: [{ web: { uri: `${standIn.origin}/grounding-api-redirect/a`, title: 'reddit.com' } }], groundingSupports: [] } }] }
    });
    const logs = captureLogs();
    const outcome = await searchProvider(contextOf(logs), workspaceId, 'gemini', query({ since: ago(2 * DAY_MS) }));
    expect(outcome.finds).toEqual([{ url: 'https://www.reddit.com/r/pools/comments/z/', title: null, snippet: '', published: null, site: 'reddit' }]);
    expect(logs.lines().at(-1)).toMatchObject({ msg: 'Search finished', finds: 1, undated: 1 });
  });

  it('logs a provider’s own words about a failed answer, and keeps them out of the error', async () => {
    const workspaceId = await withKey('dataforseo', { login: randomUUID(), password: randomUUID() });
    standIn.answer(pathOf('dataforseo'), { body: { status_code: 40100, status_message: 'You are not authorized.', tasks: [] } });
    const logs = captureLogs();
    await expect(searchProvider(contextOf(logs), workspaceId, 'dataforseo', query({ sites: ['reddit'] }))).rejects.toThrow(/^DataForSEO answered 40100$/);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search stopped', err: { message: 'DataForSEO answered 40100', detail: 'You are not authorized.' } });
  });

  const refusedWith = async (logs: ReturnType<typeof captureLogs>, run: Promise<unknown>, message: RegExp | string, reason?: string) => {
    const before = standIn.received().length;
    await expect(run).rejects.toThrow(message);
    expect(standIn.received()).toHaveLength(before);
    if (reason) expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search refused', reason });
  };

  it('refuses, logged and with no call, a provider that does not search a picked site', async () => {
    const workspaceId = await withKey('xai', { apiKey: randomUUID() });
    const logs = captureLogs();
    await refusedWith(logs, searchProvider(contextOf(logs), workspaceId, 'xai', query({ sites: ['x', 'reddit', 'web'] })), `xAI search for workspace ${workspaceId} refused: it does not search Reddit, Open web`, 'it does not search Reddit, Open web');
  });

  it('refuses, logged and with no call, when no key is there', async () => {
    const workspaceId = await newWorkspace();
    const logs = captureLogs();
    await refusedWith(logs, searchProvider(contextOf(logs), workspaceId, 'exa', query()), `Exa search for workspace ${workspaceId} refused: no key is there`, 'no key is there');
  });

  it('refuses, logged and with no call, a search that must run on a key the workspace’s plan does not use', async () => {
    const logs = captureLogs();
    const hosted = { ...contextOf(logs, settings('hosted', { perplexity: { apiKey: 'app' } })) };
    const workspaceId = await withKey('perplexity', { apiKey: randomUUID() });
    const refused = async (keySource: 'app' | 'workspace') =>
      refusedWith(logs, searchProvider({ ...hosted, keySource }, workspaceId, 'perplexity', query()), `Perplexity search for workspace ${workspaceId} refused: its plan now uses another key`, 'its plan now uses another key');
    await refused('workspace');
    await db.update(workspaces).set({ lifetimeAt: now }).where(eq(workspaces.id, workspaceId));
    await refused('app');
    standIn.answer(pathOf('perplexity'), { body: { id: 'r1', results: [] } });
    expect(await searchProvider({ ...hosted, keySource: 'workspace' }, workspaceId, 'perplexity', query())).toMatchObject({ calls: 1 });
  });

  it('refuses, logged and with no call, a query that is not valid', async () => {
    const workspaceId = await withKey('perplexity', { apiKey: randomUUID() });
    const cases: [Partial<SearchQuery>, string][] = [
      [{ text: '  ' }, 'text'],
      [{ text: 'a'.repeat(501) }, 'text'],
      [{ exclusions: [''] }, 'exclusions'],
      [{ exclusions: ['   '] }, 'exclusions'],
      [{ exclusions: ['a'.repeat(101)] }, 'exclusions'],
      [{ exclusions: Array.from({ length: 21 }, (_, n) => `w${n}`) }, 'exclusions'],
      [{ sites: [] }, 'sites'],
      [{ sites: ['reddit', 'reddit'] }, 'names a site twice'],
      [{ sites: ['nextdoor' as SiteId] }, 'sites'],
      [{ since: ago(HOUR_MS), until: ago(HOUR_MS) }, 'must end after it starts'],
      [{ since: ago(HOUR_MS), until: ago(2 * HOUR_MS) }, 'must end after it starts']
    ];
    for (const [overrides, named] of cases) {
      const logs = captureLogs();
      await refusedWith(logs, searchProvider(contextOf(logs), workspaceId, 'perplexity', query(overrides)), new RegExp(`^Perplexity search for workspace ${workspaceId} refused: .*${named}`, 's'));
      expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search refused', workspaceId, provider: 'perplexity' });
    }
  });

  it('keeps a valid query’s phrases trimmed and takes the most it allows', async () => {
    const workspaceId = await withKey('perplexity', { apiKey: randomUUID() });
    standIn.answer(pathOf('perplexity'), { body: { results: [{ title: 'Pool builder FOR HIRE', url: 'https://www.reddit.com/r/pools/comments/h/', snippet: 'Booking spring builds', date: null }] } });
    const before = standIn.received().length;
    const logs = captureLogs();
    const exclusions = [' for hire ', ...Array.from({ length: 19 }, () => 'b'.repeat(100))];
    const outcome = await searchProvider(contextOf(logs), workspaceId, 'perplexity', query({ text: `  ${'a'.repeat(500)} `, exclusions, since: ago(2 * HOUR_MS), until: ago(HOUR_MS) }));
    expect(JSON.parse(requestsTo('perplexity', before)[0]!.body)).toMatchObject({ query: 'a'.repeat(500) });
    expect(outcome.finds).toEqual([]);
    expect(logs.lines().at(-1)).toMatchObject({ msg: 'Search finished', leftOut: 1 });
  });

  it('refuses, logged and with no call, a span no filter of the provider covers', async () => {
    const workspaceId = await withKey('brightdata', { apiKey: randomUUID(), zone: 'serp' });
    const logs = captureLogs();
    await refusedWith(logs, searchProvider(contextOf(logs), workspaceId, 'brightdata', query({ since: ago(3 * DAY_MS), until: ago(DAY_MS) })), /^Bright Data has no time filter that covers/);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search refused', workspaceId, provider: 'brightdata', err: { message: expect.stringMatching(/^Bright Data has no time filter/) } });
  });

  it('fails, logged, when a call fails or its answer cannot be read', async () => {
    const workspaceId = await withKey('youcom', { apiKey: randomUUID() });
    standIn.answer(pathOf('youcom'), { status: 402, body: { detail: 'Payment required' } });
    await expect(searchProvider(contextOf(), workspaceId, 'youcom', query())).rejects.toThrow(/^You.com answered 402$/);
    standIn.answer(pathOf('youcom'), { body: { results: { web: 'none' } } });
    const logs = captureLogs();
    await expect(searchProvider(contextOf(logs), workspaceId, 'youcom', query())).rejects.toThrow(/^You.com answered with a body that does not fit/);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Search stopped', workspaceId, provider: 'youcom', callsStarted: 1, err: { message: expect.stringMatching(/^You.com answered with a body/) } });
  });
});

describe('planCalls', () => {
  const window = { kind: 'recency', value: 'day' } as const;
  const adapter = (sitesPerCall: number | null, paths: boolean): SearchAdapter => ({ ...ADAPTERS.perplexity, sitesPerCall, paths });
  const plan = (sitesPerCall: number | null, paths: boolean, sites: SiteId[], subreddits: string[] = []) => planCalls(adapter(sitesPerCall, paths), { text: 't', language: 'pt', exclusions: ['e'], sites, subreddits }, window).map(call => call.filters);

  it('groups the sites’ filters as the provider takes them, and adds an unfiltered call for the open web', () => {
    const linkedin = SITES.linkedin.filters;
    expect(plan(20, true, ['linkedin', 'reddit'])).toEqual([linkedin, [{ domain: 'reddit.com', path: null }]]);
    expect(plan(20, false, ['linkedin', 'reddit'])).toEqual([[{ domain: 'linkedin.com', path: null }], [{ domain: 'reddit.com', path: null }]]);
    expect(plan(1, true, ['linkedin', 'web'])).toEqual([[linkedin[0]], [linkedin[1]], []]);
    expect(plan(null, true, ['threads', 'x'])).toEqual([[...SITES.threads.filters, ...SITES.x.filters]]);
    // No platform shares a call's results with another, unless one call takes every site.
    const [reddit, upwork, quora, hackers] = ['reddit.com', 'upwork.com', 'quora.com', 'indiehackers.com'].map(domain => ({ domain, path: null }));
    expect(plan(20, true, ['forums', 'upwork', 'web', 'reddit'])).toEqual([[quora, hackers], [upwork], [reddit], []]);
    expect(plan(null, true, ['forums', 'upwork', 'reddit'])).toEqual([[quora, hackers, upwork, reddit]]);
    expect(plan(null, true, ['web'])).toEqual([[]]);
    expect(planCalls(adapter(2, false), { text: 't', language: 'pt', exclusions: ['e'], sites: ['x'], subreddits: [] }, window)).toEqual([{ text: 't', language: 'pt', exclusions: ['e'], filters: [{ domain: 'x.com', path: null }], window }]);
  });

  it('asks for each subreddit in a call of its own besides all of Reddit, by its path or, where the provider takes none, by its name too', () => {
    const calls = (paths: boolean, sites: SiteId[]) => planCalls(adapter(20, paths), { text: 't', language: 'pt', exclusions: ['e'], sites, subreddits: ['localseo', 'seo'] }, window);
    const reddit = { domain: 'reddit.com', path: null };
    const alone = ['/r/localseo/', '/r/seo/'].map(path => [{ domain: 'reddit.com', path }]);
    expect(calls(true, ['reddit', 'web']).map(({ text, filters }) => [text, filters])).toEqual([['t', [reddit]], ['t', alone[0]], ['t', alone[1]], ['t', []]]);
    expect(calls(false, ['facebookGroups', 'reddit']).map(({ text }) => text)).toEqual(['t', 't', 'localseo t', 'seo t']);
    expect(calls(true, ['x', 'web'])).toHaveLength(2);
  });

  it('gives every platform a call of its own, so none takes up another’s results', async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(fc.constantFrom(...SITE_IDS), { minLength: 1 }), fc.boolean(), (sites, paths) => {
        const platforms = plan(20, paths, sites).map(filters => sites.filter(id => SITES[id].filters.some(({ domain }) => filters.some(filter => filter.domain === domain))));
        expect(platforms.filter(on => on.length > 0)).toEqual(sites.filter(id => id !== 'web').map(id => [id]));
      })
    );
  });

  it('asks for every picked filter exactly once, in calls no larger than the provider takes', async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(fc.constantFrom(...SITE_IDS), { minLength: 1 }), fc.option(fc.integer({ min: 1, max: 5 }), { nil: null }), fc.boolean(), (sites, sitesPerCall, paths) => {
        const calls = plan(sitesPerCall, paths, sites);
        const asked = calls.flat().map(filter => `${filter.domain}${filter.path ?? ''}`);
        const wanted = new Set(sites.flatMap(id => SITES[id].filters).map(filter => `${filter.domain}${paths && filter.path ? filter.path : ''}`));
        expect(asked.toSorted()).toEqual([...wanted].toSorted());
        for (const filters of calls) expect(filters.length).toBeLessThanOrEqual(sitesPerCall ?? Infinity);
        expect(calls.filter(filters => filters.length === 0)).toHaveLength(sites.includes('web') ? 1 : 0);
      })
    );
  });
});
