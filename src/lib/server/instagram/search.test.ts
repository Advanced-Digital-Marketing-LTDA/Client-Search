import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { findCompanies, MOST_PAGES, MOST_WORDS } from './search.js';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

let paths = 0;
/** A search against a path of its own, with what Google answers to each query and offset. */
async function searched(words: string[], pages: (query: string, start: number) => { handles: string[]; more: boolean } | null, input = {}) {
  const path = `/prismcrawl/${(paths += 1)}`;
  standIn.respond(path, ({ body }) => {
    const { query, start } = JSON.parse(body) as { query: string; start: number };
    const page = pages(query, start);
    if (page === null) return { status: 503, body: { success: false } };
    return { body: { success: true, data: { content: { has_next_page: page.more, results: page.handles.map(handle => ({ url: `https://www.instagram.com/${handle}`, title: handle, snippet: '' })) } } } };
  });
  const logs = captureLogs();
  const asked = () => standIn.received().filter(request => request.path === path).map(({ body }) => JSON.parse(body) as { query: string; start: number; gl: string });
  const outcome = findCompanies({ logger: logs.logger, endpoint: `${standIn.origin}${path}`, apiKey: 'k', signal: new AbortController().signal, timeoutMs: 2_000 }, { words, place: 'Campinas, SP', country: 'BR', ...input });
  return { outcome, asked, logs };
}

describe('findCompanies', () => {
  it('searches Instagram for each word with the place, and gives each company once', async () => {
    const { outcome, asked, logs } = await searched(['estamparia', 'silk'], query => ({ handles: query.includes('silk') ? ['kong', 'p/A1', 'silk.co'] : ['kong', 'dtf_print'], more: false }));
    expect((await outcome).companies.map(({ handle }) => handle)).toEqual(['kong', 'dtf_print', 'silk.co']);
    expect((await outcome).calls).toBe(2);
    expect(asked().map(({ query, start, gl }) => [query, start, gl]).toSorted()).toEqual([['site:instagram.com estamparia Campinas, SP', 0, 'br'], ['site:instagram.com silk Campinas, SP', 0, 'br']]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Instagram companies found', words: 2, calls: 2, results: 5, companies: 3, unnamed: 1 });
  });

  it('reads on while Google has another page, up to the last one it shows', async () => {
    const two = await searched(['estamparia'], (_, start) => ({ handles: [`shop${start}`], more: start === 0 }));
    expect(await two.outcome).toMatchObject({ calls: 2, companies: [{ handle: 'shop0' }, { handle: 'shop10' }] });
    const endless = await searched(['estamparia'], (_, start) => ({ handles: [`shop${start}`], more: true }));
    expect((await endless.outcome).calls).toBe(MOST_PAGES);
    expect(endless.asked().map(({ start }) => start)).toEqual([0, 10, 20]);
    const mixed = await searched(['estamparia', 'silk', 'dtf'], (query, start) => ({ handles: [`shop${start}`], more: !query.includes('silk') }));
    expect((await mixed.outcome).calls).toBe(2 * MOST_PAGES + 1);
    const cut = ({ logs }: typeof endless) => logs.lines().filter(({ msg }) => msg === 'Google has more results for some words than are read');
    expect(cut(two)).toEqual([]);
    expect(cut(endless)).toMatchObject([{ level: 30, words: 1, cut: 1, pages: MOST_PAGES }]);
    expect(cut(mixed)).toMatchObject([{ words: 3, cut: 2 }]);
  });

  it('finds no company, and warns of nothing, when Google has no results', async () => {
    const { outcome, logs } = await searched(['estamparia'], () => ({ handles: [], more: false }));
    expect(await outcome).toEqual({ companies: [], calls: 1 });
    expect(logs.lines().filter(({ level }) => level === 40)).toEqual([]);
  });

  it('fails when no link of a search is on Instagram, since its links are then not the pages’ own', async () => {
    const path = '/prismcrawl/goto';
    standIn.answer(path, { body: { success: true, data: { content: { has_next_page: false, results: [{ url: 'https://google.com/goto?url=CAES', title: 'Kong (@kong)', snippet: '' }] } } } });
    const redirected = captureLogs();
    const search = findCompanies({ logger: redirected.logger, endpoint: `${standIn.origin}${path}`, apiKey: 'k', signal: new AbortController().signal, timeoutMs: 2_000 }, { words: ['silk'], place: 'Austin', country: 'us' });
    await expect(search).rejects.toThrow(/^PrismCrawl gave no link to Instagram among 1 results$/);
    expect(redirected.lines().at(-1)).toMatchObject({ level: 40, msg: 'Instagram search stopped' });
  });

  it('warns of links that are not on Instagram, and takes a page of Instagram’s own help as one with no company', async () => {
    const path = '/prismcrawl/mixed';
    const page = (urls: string[], more: boolean) => standIn.answer(path, { body: { success: true, data: { content: { has_next_page: more, results: urls.map(url => ({ url, title: 'Kong', snippet: '' })) } } } });
    page(['https://www.instagram.com/kong/', 'https://google.com/goto?url=CAES'], true);
    page(['https://help.instagram.com/1'], false);
    const logs = captureLogs();
    expect(await findCompanies({ logger: logs.logger, endpoint: `${standIn.origin}${path}`, apiKey: 'k', signal: new AbortController().signal, timeoutMs: 2_000 }, { words: ['silk'], place: 'Austin', country: 'us' })).toMatchObject({ calls: 2, companies: [{ handle: 'kong' }] });
    expect(logs.lines().filter(({ level }) => level === 40)).toMatchObject([{ msg: 'Instagram search results left out: their links are not on Instagram', offSite: 1, results: 3 }]);
  });

  it('stops, logged, when a call fails, so no part of a search passes for the whole', async () => {
    const { outcome, logs } = await searched(['silk'], (_, start) => (start === 0 ? { handles: ['kong'], more: true } : null));
    await expect(outcome).rejects.toMatchObject({ message: 'PrismCrawl answered 503', provider: 'PrismCrawl', calls: 1 });
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Instagram search stopped', calls: 1, err: { message: 'PrismCrawl answered 503' } });
  });

  it('stops when a page of one word fails, and counts the page read of another but not the one still awaited', async () => {
    const path = '/prismcrawl/apart';
    const [awaited, over] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    standIn.respond(path, ({ body }) => {
      const { query, start } = JSON.parse(body) as { query: string; start: number };
      if (query.includes('silk')) return { status: 503, body: {}, after: awaited.promise };
      if (start > 0) awaited.resolve();
      const page = { body: { success: true, data: { content: { has_next_page: true, results: [{ url: 'https://www.instagram.com/kong', title: 'Kong', snippet: '' }] } } } };
      return start > 0 ? { ...page, after: over.promise } : page;
    });
    const logs = captureLogs();
    const outcome = findCompanies({ logger: logs.logger, endpoint: `${standIn.origin}${path}`, apiKey: 'k', signal: new AbortController().signal, timeoutMs: 2_000 }, { words: ['estamparia', 'silk'], place: 'Campinas, SP', country: 'BR' });
    await expect(outcome).rejects.toMatchObject({ message: 'PrismCrawl answered 503', calls: 1 });
    over.resolve();
    expect(logs.lines().filter(({ msg }) => msg === 'Instagram search stopped')).toMatchObject([{ level: 40, words: 2, calls: 1, err: { message: 'PrismCrawl answered 503' } }]);
  });

  it('refuses, before any call, a search it cannot run', async () => {
    const page = () => ({ handles: [], more: false });
    const refused: [string[], object][] = [[[], {}], [[' '], {}], [Array.from({ length: MOST_WORDS + 1 }, (_, at) => `word ${at}`), {}], [['Silk', 'silk '], {}], [['silk'], { place: ' ' }], [['silk'], { country: 'Brazil' }], [['a'.repeat(81)], {}], [['silk'], { place: 'a'.repeat(121) }]];
    for (const [words, input] of refused) {
      const { outcome, asked, logs } = await searched(words, page, input);
      await expect(outcome).rejects.toThrow(/^Instagram search refused: /);
      expect(asked()).toEqual([]);
      expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Instagram search refused' });
    }
    const most = await searched(Array.from({ length: MOST_WORDS }, (_, at) => `word ${at}`), page);
    expect((await most.outcome).calls).toBe(MOST_WORDS);
  });
});
