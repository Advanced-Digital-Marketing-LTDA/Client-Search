import { setTimeout } from 'node:timers/promises';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { resultsAnswer, type AskedResults } from '../testing/prismcrawl.js';
import { startSearchStandIn, type Answer, type SearchStandIn } from '../testing/search-stand-in.js';
import { MOST_PAGES, MOST_RETRIES, MOST_WORDS } from '../search/words.js';
import { findCompanies } from './search.js';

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
  const outcome = findCompanies({ logger: logs.logger, endpoint: `${standIn.origin}${path}`, apiKey: 'k', signal: new AbortController().signal, timeoutMs: 2_000, retryWaitMs: 1, readingMs: 10_000 }, { words, place: 'Campinas, SP', country: 'BR', ...input });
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
    expect(await outcome).toEqual({ companies: [], calls: 1, used: 1, unread: 0 });
    expect(logs.lines().filter(({ level }) => level === 40)).toEqual([]);
  });

  it('fails when no link of a search is on Instagram, since its links are then not the pages’ own', async () => {
    const path = '/prismcrawl/goto';
    standIn.answer(path, { body: { success: true, data: { content: { has_next_page: false, results: [{ url: 'https://google.com/goto?url=CAES', title: 'Kong (@kong)', snippet: '' }] } } } });
    const redirected = captureLogs();
    const search = findCompanies({ logger: redirected.logger, endpoint: `${standIn.origin}${path}`, apiKey: 'k', signal: new AbortController().signal, timeoutMs: 2_000, retryWaitMs: 1, readingMs: 10_000 }, { words: ['silk'], place: 'Austin', country: 'us' });
    await expect(search).rejects.toThrow(/^PrismCrawl gave no link to Instagram among 1 results$/);
    expect(redirected.lines().at(-1)).toMatchObject({ level: 40, msg: 'Instagram search stopped' });
  });

  it('warns of links that are not on Instagram, and takes a page of Instagram’s own help as one with no company', async () => {
    const path = '/prismcrawl/mixed';
    const page = (urls: string[], more: boolean) => standIn.answer(path, { body: { success: true, data: { content: { has_next_page: more, results: urls.map(url => ({ url, title: 'Kong', snippet: '' })) } } } });
    page(['https://www.instagram.com/kong/', 'https://google.com/goto?url=CAES'], true);
    page(['https://help.instagram.com/1'], false);
    const logs = captureLogs();
    expect(await findCompanies({ logger: logs.logger, endpoint: `${standIn.origin}${path}`, apiKey: 'k', signal: new AbortController().signal, timeoutMs: 2_000, retryWaitMs: 1, readingMs: 10_000 }, { words: ['silk'], place: 'Austin', country: 'us' })).toMatchObject({ calls: 2, companies: [{ handle: 'kong' }] });
    expect(logs.lines().filter(({ level }) => level === 40)).toMatchObject([{ msg: 'Instagram search results left out: their links are not on Instagram', offSite: 1, results: 3 }]);
  });

  /** A search of `words` at a path of its own, whose calls `answer` answers. */
  const askedOf = (words: string[], answer: (asked: { word: string; start: number }) => Answer, { timeoutMs = 2_000, retryWaitMs = 1, readingMs = 10_000, signal = new AbortController().signal } = {}) => {
    const path = `/prismcrawl/${(paths += 1)}`;
    const calls: string[] = [];
    standIn.respond(path, ({ body }) => {
      const { query, start } = JSON.parse(body) as AskedResults;
      const word = words.find(each => query.includes(` ${each} `))!;
      calls.push(`${word} ${start}`);
      return answer({ word, start });
    });
    const logs = captureLogs();
    return { outcome: findCompanies({ logger: logs.logger, endpoint: `${standIn.origin}${path}`, apiKey: 'k', signal, timeoutMs, retryWaitMs, readingMs }, { words, place: 'Campinas, SP', country: 'BR' }), calls, logs };
  };
  const shop = (handle: string) => ({ url: `https://www.instagram.com/${handle}`, title: handle, snippet: '' });

  it('asks again for a page that takes too long, and goes on from there', async () => {
    let slow = true;
    const never = Promise.withResolvers<void>();
    const { outcome, calls, logs } = askedOf(['silk'], ({ start }) => {
      const page = resultsAnswer([shop(`shop${start}`)], start === 0);
      if (start === 0 || !slow) return page;
      slow = false;
      return { ...page, after: never.promise };
    }, { timeoutMs: 1_000 });
    expect(await outcome).toMatchObject({ calls: 2, unread: 0, companies: [{ handle: 'shop0' }, { handle: 'shop10' }] });
    never.resolve();
    expect(calls).toEqual(['silk 0', 'silk 10', 'silk 10']);
    expect(logs.lines().filter(({ msg }) => msg === 'Page of Google’s results asked for again')).toMatchObject([{ level: 30, word: 0, page: 1, retries: 1, err: { message: 'PrismCrawl could not be reached' } }]);
  });

  it('keeps every page that was read, tries a word once more at most, and tells which words were not all read', async () => {
    const failures = fc.array(fc.nat(3), { minLength: MOST_PAGES, maxLength: MOST_PAGES });
    await fc.assert(
      fc.asyncProperty(fc.array(failures, { minLength: 1, maxLength: 4 }), async byWord => {
        const words = byWord.map((_, at) => `word${at}`);
        const left = new Map<string, number>(byWord.flatMap((pages, at) => pages.map((times, page) => [`word${at} ${page * 10}`, times] as const)));
        // The pages of a word that come before it has failed too often.
        const readOf = byWord.map(pages => pages.filter((_, page) => pages.slice(0, page + 1).reduce((sum, times) => sum + times, 0) <= MOST_RETRIES).length);
        const { outcome, calls } = askedOf(words, ({ word, start }) => {
          const key = `${word} ${start}`;
          const times = left.get(key)!;
          left.set(key, times - 1);
          return times > 0 ? { status: 500, body: {} } : resultsAnswer([shop(`${word}.${start}`)], true);
        });
        const read = readOf.reduce((sum, pages) => sum + pages, 0);
        if (read === 0) await expect(outcome).rejects.toMatchObject({ message: 'PrismCrawl answered 500', calls: 0 });
        else {
          const found = await outcome;
          expect(found).toMatchObject({ calls: read, used: read, unread: readOf.filter(pages => pages < MOST_PAGES).length });
          expect(found.companies.map(({ handle }) => handle)).toEqual(readOf.flatMap((pages, at) => Array.from({ length: pages }, (_, page) => `word${at}.${page * 10}`)));
        }
        for (const word of words) expect(calls.filter(call => call.startsWith(word)).length).toBeLessThanOrEqual(MOST_PAGES + MOST_RETRIES);
      }),
      { numRuns: 30 }
    );
  });

  it('asks only once for a page whose failure would come again, and goes on with the other words', async () => {
    for (const [answer, read, message] of [[{ status: 429, body: {} }, 1, 'PrismCrawl answered 429'], [resultsAnswer([{ url: 'https://google.com/goto?url=CAES', title: 'Kong', snippet: '' }]), 2, 'PrismCrawl gave no link to Instagram among 1 results']] as const) {
      const { outcome, calls, logs } = askedOf(['silk', 'dtf'], ({ word }) => (word === 'silk' ? answer : resultsAnswer([shop('kong')])));
      expect(await outcome).toMatchObject({ calls: read, used: 1, unread: 1, companies: [{ handle: 'kong' }] });
      expect(calls.toSorted()).toEqual(['dtf 0', 'silk 0']);
      expect(logs.lines().filter(({ level }) => level === 40).at(-1)).toMatchObject({ msg: 'Google’s results for a word not all read', word: 0, page: 0, results: 0, err: { message } });
    }
  });

  it('asks again, a little later, for a page that breaks off', async () => {
    const at: number[] = [];
    const { outcome } = askedOf(['silk'], () => (at.push(performance.now()) <= MOST_RETRIES ? { ...resultsAnswer([shop('kong')]), cutBody: true } : resultsAnswer([shop('kong')])), { retryWaitMs: 60 });
    expect(await outcome).toMatchObject({ calls: 1, unread: 0, companies: [{ handle: 'kong' }] });
    expect(at).toHaveLength(MOST_RETRIES + 1);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(55);
  });

  it('fails when a word cannot be read and Google has nothing for the others', async () => {
    const { outcome, calls } = askedOf(['silk', 'dtf'], ({ word }) => (word === 'silk' ? resultsAnswer([]) : { status: 503, body: {} }));
    await expect(outcome).rejects.toMatchObject({ message: 'PrismCrawl answered 503', keyRefused: false, calls: 1 });
    expect(calls.toSorted()).toEqual(['dtf 0', 'dtf 0', 'silk 0']);
  });

  it('ends the reading in time, with what was read by then', async () => {
    const never = new Promise<void>(() => {});
    const { outcome, calls } = askedOf(['silk', 'dtf', 'print'], ({ word, start }) => {
      if (word === 'print') return { status: 503, body: {} };
      return { ...resultsAnswer([shop(`${word}${start}`)], word === 'silk'), ...(start === 10 && { after: never }) };
    }, { timeoutMs: 60_000, retryWaitMs: 60_000, readingMs: 500 });
    expect(await outcome).toMatchObject({ calls: 2, used: 2, unread: 2, companies: [{ handle: 'silk0' }, { handle: 'dtf0' }] });
    expect(calls.toSorted()).toEqual(['dtf 0', 'print 0', 'silk 0', 'silk 10']);
  });

  it.each([
    ['a page is awaited', { body: {}, after: new Promise<void>(() => {}) }],
    ['it waits to ask again', { status: 503, body: {} }]
  ])('stops, rather than give a part of the search, when it is told to while %s', async (_, unread) => {
    const [stop, asked] = [new AbortController(), Promise.withResolvers<void>()];
    const { outcome, calls, logs } = askedOf(['silk', 'dtf'], ({ word }) => {
      if (word === 'silk') return resultsAnswer([shop('kong')]);
      asked.resolve();
      return unread;
    }, { timeoutMs: 60_000, retryWaitMs: 60_000, readingMs: 60_000, signal: stop.signal });
    const stopped = expect(outcome).rejects.toMatchObject({ provider: 'PrismCrawl', message: 'The job is over', calls: 1 });
    await asked.promise;
    // The other word's page is read, and the page that failed has been seen to.
    await setTimeout(100);
    stop.abort(new Error('The job is over'));
    await stopped;
    expect(calls).toHaveLength(2);
    expect(logs.lines().filter(({ msg }) => msg === 'Google’s results for a word not all read')).toEqual([]);
  });

  it('stops every word when the key is refused, and counts the page read of another but not the one still awaited', async () => {
    const [awaited, over] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const { outcome, calls, logs } = askedOf(['estamparia', 'silk'], ({ word, start }) => {
      if (word === 'silk') return { status: 402, body: {}, after: awaited.promise };
      if (start === 0) return resultsAnswer([shop('kong')], true);
      awaited.resolve();
      return { ...resultsAnswer([shop('kong')], true), after: over.promise };
    });
    await expect(outcome).rejects.toMatchObject({ message: 'PrismCrawl answered 402', keyRefused: true, calls: 1 });
    over.resolve();
    expect(calls).toHaveLength(3);
    expect(logs.lines().filter(({ msg }) => msg === 'Instagram search stopped')).toMatchObject([{ level: 40, words: 2, calls: 1, err: { message: 'PrismCrawl answered 402' } }]);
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
