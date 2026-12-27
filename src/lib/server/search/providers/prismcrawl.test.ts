import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureLogs } from '../../testing/log-capture.js';
import { jobAd, jobsAnswer } from '../../testing/prismcrawl.js';
import { startSearchStandIn, type SearchStandIn } from '../../testing/search-stand-in.js';
import { SEARCH_ENDPOINTS } from '../adapter.js';
import { googlePage, jobsPage, PAGE_SIZE, type JobsPage } from './prismcrawl.js';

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

describe('jobsPage', () => {
  const JOBS = '/v1/google/jobs';
  const jobs = (over: Partial<JobsPage> = {}, { logger } = captureLogs()) => jobsPage({ logger, endpoint: `${standIn.origin}${JOBS}`, apiKey, signal, timeoutMs: 2_000 }, { query: 'freelance web designer jobs', place: 'Austin, TX', country: 'us', token: null, ...over });
  const read = { title: 'Freelance web designer', company: 'Bright Dental', location: 'Austin, TX', details: ['3 days ago', 'Contractor'], description: 'We need a new website.', url: 'https://www.linkedin.com/jobs/view/1', board: 'LinkedIn' };

  it('asks for the first page with the place apart from the query, and for the next with what the last one gave', async () => {
    const first = { query: 'freelance web designer jobs', location: 'Austin, TX', country: 'us', device: 'desktop', zero_trace: true };
    for (const [token, body] of [[null, first], ['next-1', { ...first, next_page_token: 'next-1' }]] as const) {
      standIn.answer(JOBS, jobsAnswer([]));
      await jobs({ token });
      const sent = standIn.received().at(-1)!;
      expect(sent).toMatchObject({ method: 'POST', headers: { 'x-api-key': apiKey } });
      expect(JSON.parse(sent.body)).toEqual(body);
    }
    expect(new URL(SEARCH_ENDPOINTS.openings)).toMatchObject({ origin: 'https://api.prismcrawl.com', pathname: JOBS });
  });

  it('reads each ad and what asks for the next page', async () => {
    standIn.answer(JOBS, jobsAnswer([jobAd({ title: ' Freelance web designer ' }), jobAd({ location: ' ' })], 'next-1'));
    expect(await jobs()).toEqual({ results: [read, { ...read, location: null }], next: 'next-1' });
    standIn.answer(JOBS, jobsAnswer([jobAd()]));
    expect(await jobs()).toEqual({ results: [read], next: null });
    const ended = jobsAnswer([]).body as { data: { content: object } };
    standIn.answer(JOBS, { body: { ...ended, data: { content: { ...ended.data.content, next_page_token: 'left over' } } } });
    expect(await jobs()).toEqual({ results: [], next: null });
  });

  it('links an ad to the first page to apply on that has an address, or else to its own', async () => {
    const own = { source: 'via Bright Dental', url: 'https://bright.example/jobs/1' };
    standIn.answer(JOBS, jobsAnswer([jobAd({ ...own, apply_options: [{ title: 'Broken', url: '/goto' }, { title: '', url: 'https://indeed.example/1' }] }), jobAd({ ...own, apply_options: [] })]));
    const logs = captureLogs();
    expect((await jobs({}, logs)).results.map(({ url, board }) => [url, board])).toEqual([['https://indeed.example/1', null], ['https://bright.example/jobs/1', 'via Bright Dental']]);
    expect(logs.lines().filter(({ level }) => level === 40)).toMatchObject([{ msg: 'Links to apply on left out', brokenLinks: 1, ads: 2 }]);
  });

  it('leaves out ads without a title, an employer or a link, and counts them, but fails when none can be read', async () => {
    const broken = [jobAd({ title: ' ' }), jobAd({ company: '' }), jobAd({ apply_options: [], url: 'javascript:alert(1)' })];
    const logs = captureLogs();
    standIn.answer(JOBS, jobsAnswer([...broken, jobAd()]));
    expect((await jobs({}, logs)).results).toEqual([read]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Google results left out', skipped: 3 });
    standIn.answer(JOBS, jobsAnswer(broken));
    await expect(jobs()).rejects.toThrow(/^None of the 3 results PrismCrawl gave can be read$/);
  });

  it('fails when PrismCrawl refuses, or says there is more without what asks for it', async () => {
    standIn.answer(JOBS, { status: 402, body: {} });
    await expect(jobs()).rejects.toThrow(/^PrismCrawl answered 402$/);
    const more = jobsAnswer([jobAd()]).body as { data: { content: object } };
    standIn.answer(JOBS, { body: { ...more, data: { content: { ...more.data.content, has_next_page: true } } } });
    await expect(jobs()).rejects.toThrow(/^PrismCrawl answered with a body that does not fit/);
  });
});
