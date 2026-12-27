import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { answerJobs, jobAd, jobsAnswer, JOBS_PATH, type AskedJobs } from '../testing/prismcrawl.js';
import { startSearchStandIn, type Answer, type SearchStandIn } from '../testing/search-stand-in.js';
import { findAds, keyOf } from './search.js';

let outside: SearchStandIn;
beforeAll(async () => {
  outside = await startSearchStandIn();
});
afterAll(() => outside.close());

const find = (searches: string[], answer: (asked: AskedJobs) => Answer, logs = captureLogs()) => {
  answerJobs(outside, answer);
  return findAds({ logger: logs.logger, endpoint: outside.endpoints.openings, apiKey: 'k', signal: new AbortController().signal, timeoutMs: 2_000, retryWaitMs: 1, readingMs: 10_000 }, { searches, place: 'Austin, TX', country: 'us' });
};

describe('keyOf', () => {
  const ad = { company: 'Bright Dental', title: 'Web designer', location: 'Austin, TX' };

  it('is the same however an ad is spaced and capitalized, and another for another employer, title or place', () => {
    expect(keyOf({ company: ' bright  dental', title: 'WEB designer', location: 'austin, tx ' })).toBe(keyOf(ad));
    const keys = [ad, { ...ad, company: 'Bright' }, { ...ad, title: 'Designer' }, { ...ad, location: null }, { ...ad, company: 'Bright Dental Web', title: 'designer' }].map(keyOf);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('findAds', () => {
  it('goes from page to page with what each one gave, for every search, up to 3 pages', async () => {
    const before = outside.received().length;
    const { ads, ...read } = await find(['freelance designer', 'contract designer'], ({ query, next_page_token: token = '0' }) => jobsAnswer([jobAd({ title: `${query} ${token}` })], query.startsWith('contract') && token === '1' ? '' : String(Number(token) + 1)));
    expect(ads.map(({ title }) => title)).toEqual(['freelance designer 0', 'freelance designer 1', 'freelance designer 2', 'contract designer 0', 'contract designer 1']);
    expect(read).toEqual({ calls: 5, used: 5, unread: 0 });
    const asked = outside.received().slice(before).map(({ body }) => JSON.parse(body) as AskedJobs);
    expect(asked.every(({ location, country }) => location === 'Austin, TX' && country === 'us')).toBe(true);
  });

  it('gives each ad once, as it was first shown, whichever searches and sites show it', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.array(fc.nat(9), { maxLength: 8 }), { minLength: 1, maxLength: 4 }), async shown => {
        const { ads } = await find(shown.map((_, at) => String(at)), ({ query }) => jobsAnswer(shown[Number(query)]!.map((ad, at) => jobAd({ company: `Clinic ${ad}`, apply_options: [{ title: 'Board', url: `https://board.example/${query}/${at}` }] }))));
        const all = shown.flatMap((list, search) => list.map((ad, at) => ({ company: `Clinic ${ad}`, url: `https://board.example/${search}/${at}` })));
        const first = all.filter(({ company }, at) => all.findIndex(other => other.company === company) === at);
        expect(ads.map(({ company, url }) => ({ company, url }))).toEqual(first);
        expect(ads.map(({ key }) => key)).toEqual(ads.map(keyOf));
      }),
      { numRuns: 30 }
    );
  });

  it('keeps the ads of the searches that were read when another fails, and says one was not', async () => {
    const answer = ({ query }: AskedJobs) => (query === 'bad' ? { status: 400, body: {} } : jobsAnswer([jobAd()]));
    expect(await find(['bad', 'good'], answer)).toMatchObject({ ads: [{ company: 'Bright Dental' }], calls: 1, used: 1, unread: 1 });
    const logs = captureLogs();
    await expect(find(['bad'], answer, logs)).rejects.toMatchObject({ message: 'PrismCrawl cannot make this search', keyRefused: false });
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Job search stopped', calls: 0 });
    expect(outside.received().at(-1)!.path).toBe(JOBS_PATH);
  });
});
