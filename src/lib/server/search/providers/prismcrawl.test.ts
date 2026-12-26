import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureLogs } from '../../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../../testing/search-stand-in.js';
import { SEARCH_ENDPOINTS } from '../adapter.js';
import { googlePage, PAGE_SIZE } from './prismcrawl.js';

const PATH = '/v1/google/search';
let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const apiKey = randomUUID();
const signal = new AbortController().signal;
const found = { url: 'https://www.instagram.com/kong/', title: 'Kong (@kong)', snippet: 'We print', rank: 1 };
const answered = (results: unknown, more = false, success = true) => ({ body: { success, request_id: 'r1', data: { format: 'json', content: { results, has_next_page: more } } } });
const asked = (page = 0, { logger } = captureLogs()) => googlePage({ logger, endpoint: `${standIn.origin}${PATH}`, apiKey, signal, timeoutMs: 2_000 }, { query: 'site:instagram.com estamparia Campinas', country: 'br', page });

describe('googlePage', () => {
  it('asks for one page of Google’s results as the country sees them, and has PrismCrawl keep nothing of it', async () => {
    for (const page of [0, 2]) {
      standIn.answer(PATH, answered([]));
      await asked(page);
      const sent = standIn.received().at(-1)!;
      expect(sent).toMatchObject({ method: 'POST', headers: { 'x-api-key': apiKey, 'content-type': 'application/json' } });
      expect(JSON.parse(sent.body)).toEqual({ query: 'site:instagram.com estamparia Campinas', gl: 'br', start: page * PAGE_SIZE, device: 'desktop', nfpr: 1, zero_trace: true });
    }
    expect(new URL(SEARCH_ENDPOINTS.prismcrawl)).toMatchObject({ origin: 'https://api.prismcrawl.com', pathname: PATH });
  });

  it('reads each result and whether Google has another page, counting and logging the results that do not fit', async () => {
    standIn.answer(PATH, answered([found, { ...found, url: 'not a link' }, { ...found, title: null }, { url: found.url, title: 'No text' }], true));
    const logs = captureLogs();
    expect(await asked(0, logs)).toEqual({ results: [{ url: found.url, title: found.title, snippet: found.snippet }], more: true });
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Google results left out', provider: 'PrismCrawl', skipped: 3 });
    standIn.answer(PATH, answered([found]));
    const quiet = captureLogs();
    expect(await asked(0, quiet)).toMatchObject({ more: false });
    expect(quiet.lines().filter(({ level }) => Number(level) >= 40)).toEqual([]);
  });

  it('fails when none of a page’s results can be read, so the page does not pass for an empty one', async () => {
    standIn.answer(PATH, answered([{ ...found, url: '/goto?url=CAES' }, { url: found.url, title: 'No text' }]));
    await expect(asked()).rejects.toThrow(/^None of the 2 results PrismCrawl gave can be read$/);
  });

  it('fails when PrismCrawl refuses or its answer does not fit', async () => {
    standIn.answer(PATH, { status: 402, body: { success: false, error: { code: 'credits_exhausted' } } });
    await expect(asked()).rejects.toThrow(/^PrismCrawl answered 402$/);
    for (const answer of [answered([found], false, false), answered('none'), { body: {} }]) {
      standIn.answer(PATH, answer);
      await expect(asked()).rejects.toThrow(/^PrismCrawl answered with a body that does not fit/);
    }
  });
});
