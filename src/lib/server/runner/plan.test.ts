import { createHash } from 'node:crypto';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { SearchProviderId } from '../search/adapter.js';
import { SITE_IDS, siteGroups } from '../../search/sites.js';
import { LANGUAGES } from '../../search/languages.js';
import { creditsFor, findLink, FREQUENCIES, FREQUENCY_MS, leastCreditsFor, LONGEST_CATCH_UP_MS, nextSlot, queryHash, queryPlan, slotAfterEmpty, waitAfterEmpty } from './plan.js';

const providers = ['perplexity', 'xai', 'brightdata', 'dataforseo', 'gemini', 'parallel', 'youcom', 'brave', 'tavily', 'exa'] as const satisfies readonly SearchProviderId[];
const time = fc.date({ min: new Date('2000-01-01T00:00:00Z'), max: new Date('2100-01-01T00:00:00Z'), noInvalidDate: true });
const word = fc.stringMatching(/^[a-z]{1,8}$/);

describe('creditsFor', () => {
  // What each engine takes for a call to sites, for a call to the open web, and for an X post read.
  const TAKES: Record<SearchProviderId, [site: number, open: number, post: number]> = {
    perplexity: [1, 1, 0],
    brightdata: [2, 2, 0],
    brave: [5, 5, 0],
    youcom: [5, 5, 0],
    tavily: [8, 8, 0],
    parallel: [11, 11, 0],
    dataforseo: [12, 4, 0],
    gemini: [14, 14, 0],
    exa: [14, 14, 0],
    xai: [0, 0, 5]
  };
  const reddit = [{ domain: 'reddit.com', path: null }];

  it('takes each engine’s credits for every call, fewer for the open web on DataForSEO, and for every X post read', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...providers), fc.nat(20), fc.nat(5), fc.nat(500), (provider, sites, open, postsFetched) => {
        const [perSite, perOpen, perPost] = TAKES[provider];
        const groups = [...Array.from({ length: sites }, () => reddit), ...Array.from({ length: open }, () => [])];
        expect(creditsFor(provider, { groups, postsFetched })).toBe(perSite * sites + perOpen * open + perPost * postsFetched);
      })
    );
  });

  it('asks a workspace to hold every call’s credits, and one X post more on xAI, before a run is made for it', () => {
    const callsOf = (sitesPerCall: number | null) => siteGroups({ sitesPerCall, paths: true }, ['reddit', 'upwork', 'web']);
    expect(leastCreditsFor('dataforseo', callsOf(1))).toBe(28);
    expect(leastCreditsFor('gemini', callsOf(null))).toBe(28);
    expect(leastCreditsFor('perplexity', callsOf(20))).toBe(3);
    expect(leastCreditsFor('xai', [reddit])).toBe(5);
    expect(leastCreditsFor('xai', [reddit, reddit, reddit])).toBe(5);
  });
});

describe('waitAfterEmpty', () => {
  it('doubles with every run in a row that found nothing, as long as one run can still cover the wait and a failed try after it', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...FREQUENCIES), fc.nat(40), (frequency, empty) => {
        const [wait, next] = [waitAfterEmpty(frequency, empty), waitAfterEmpty(frequency, empty + 1)];
        const longest = LONGEST_CATCH_UP_MS - FREQUENCY_MS[frequency];
        expect(wait).toBeLessThanOrEqual(longest);
        expect(next).toBe(wait * 2 <= longest ? wait * 2 : wait);
      })
    );
    for (const frequency of FREQUENCIES) expect(waitAfterEmpty(frequency, 0)).toBe(FREQUENCY_MS[frequency]);
    expect([1, 2, 3].map(empty => waitAfterEmpty('7d', empty) / FREQUENCY_MS['1d'])).toEqual([14, 14, 14]);
  });

  it('counts the wait from the slot the run was due at, not from when it was made', async () => {
    await fc.assert(
      fc.property(time, fc.constantFrom(...FREQUENCIES), fc.nat(12), (now, frequency, empty) => {
        const slot = Math.floor(now.getTime() / FREQUENCY_MS[frequency]) * FREQUENCY_MS[frequency];
        expect(slotAfterEmpty(now, frequency, empty).getTime()).toBe(slot + waitAfterEmpty(frequency, empty));
      })
    );
  });
});

describe('nextSlot', () => {
  it('is the first time after now on the frequency’s grid, so every query on one frequency runs together', async () => {
    await fc.assert(
      fc.property(time, fc.constantFrom(...FREQUENCIES), (now, frequency) => {
        const slot = nextSlot(now, frequency).getTime();
        const every = FREQUENCY_MS[frequency];
        expect(slot % every).toBe(0);
        expect(slot).toBeGreaterThan(now.getTime());
        expect(slot - now.getTime()).toBeLessThanOrEqual(every);
      })
    );
    expect(nextSlot(new Date('2026-12-21T15:00:00Z'), '15m')).toEqual(new Date('2026-12-21T15:15:00Z'));
    expect(nextSlot(new Date('2026-12-21T15:14:59.999Z'), '15m')).toEqual(new Date('2026-12-21T15:15:00Z'));
    expect(nextSlot(new Date('2026-12-21T15:00:00Z'), '1d')).toEqual(new Date('2026-12-22T00:00:00Z'));
  });
});

describe('queryPlan and queryHash', () => {
  const route = fc.record({ provider: fc.constantFrom(...providers), sites: fc.uniqueArray(fc.constantFrom(...SITE_IDS), { minLength: 1 }) });
  const exclusions = fc.array(word, { maxLength: 4 });

  it('shares a query whatever the case, spacing and order of what it asks', async () => {
    await fc.assert(
      fc.property(fc.array(word, { minLength: 1, maxLength: 4 }), exclusions, route, fc.constantFrom(...FREQUENCIES), fc.constantFrom(...LANGUAGES), (words, left, each, frequency, language) => {
        const plain = queryPlan({ language, exclusions: left }, words.join(' '), each, frequency);
        const messy = queryPlan({ language, exclusions: [...left].reverse().map(phrase => ` ${phrase.toUpperCase()}`).concat(left) }, `  ${words.join('   ').toUpperCase()} `, { ...each, sites: [...each.sites].reverse() }, frequency);
        expect(messy).toEqual(plain);
        expect(queryHash(messy, null)).toBe(queryHash(plain, null));
        expect(queryHash(plain, null)).toMatch(/^[0-9a-f]{64}$/);
      })
    );
  });

  it('sorts the phrases to leave out and the sites by code unit', () => {
    expect(queryPlan({ language: 'en', exclusions: ['zebra', 'Apple', 'mango'] }, 'x', { provider: 'perplexity', sites: ['web', 'reddit', 'jobBoards'] }, '1h')).toMatchObject({ exclusions: ['apple', 'mango', 'zebra'], sites: ['jobBoards', 'reddit', 'web'] });
  });

  it('keeps apart queries that ask another thing, in another language, on another provider, as often, or for a workspace on its own keys', () => {
    const plan = queryPlan({ language: 'en', exclusions: ['for hire'] }, 'need a pool builder', { provider: 'perplexity', sites: ['reddit'] }, '1h');
    const hashes = [
      queryHash(plan, null),
      queryHash({ ...plan, text: 'need a pool cleaner' }, null),
      queryHash({ ...plan, exclusions: [] }, null),
      queryHash({ ...plan, sites: ['reddit', 'web'] }, null),
      queryHash({ ...plan, language: 'es' }, null),
      queryHash({ ...plan, language: 'pt' }, null),
      queryHash({ ...plan, provider: 'brave' }, null),
      queryHash({ ...plan, frequency: '15m' }, null),
      queryHash(plan, '0b9f6a52-7c1c-4f39-9a57-4a3a8f0d5e11'),
      queryHash(plan, '5d2b1c33-1e0a-4a7b-8f0e-2b6f9c4d7a10')
    ];
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('keeps the key an English query had before searches had a language, so those saved then go on where they were', () => {
    const plan = queryPlan({ language: 'en', exclusions: ['for hire'] }, 'need a pool builder', { provider: 'perplexity', sites: ['reddit'] }, '1h');
    expect(queryHash(plan, null)).toBe(createHash('sha256').update('[null,"perplexity","need a pool builder",["for hire"],["reddit"],"1h"]').digest('hex'));
  });
});

describe('findLink', () => {
  it('drops the fragment and tracking parameters and sorts the rest', () => {
    expect(findLink('https://www.reddit.com/r/pools/comments/a/?utm_source=x&b=2&a=1&fbclid=z#reply')).toEqual({
      url: 'https://www.reddit.com/r/pools/comments/a/?a=1&b=2',
      urlHash: findLink('https://reddit.com/r/pools/comments/a?b=2&a=1').urlHash
    });
    expect(findLink('https://example.com/post?ref=abc').url).toBe('https://example.com/post?ref=abc');
  });

  it('stores one post once, through www or not, http or https, and with or without a trailing slash', async () => {
    const host = fc.stringMatching(/^[a-z]{1,10}\.(com|net)$/);
    const path = fc.array(word, { maxLength: 3 }).map(parts => parts.join('/'));
    await fc.assert(
      fc.property(host, path, fc.boolean(), fc.boolean(), fc.boolean(), (name, rest, www, secure, slash) => {
        const link = `${secure ? 'https' : 'http'}://${www ? 'www.' : ''}${name}/${rest}${slash && rest ? '/' : ''}`;
        const { url, urlHash } = findLink(link);
        expect(urlHash).toBe(findLink(`https://${name}/${rest}`).urlHash);
        expect(findLink(url)).toEqual({ url, urlHash });
      })
    );
  });

  it('stores an Instagram post once, however its link is written, and drops who shared it', () => {
    const post = findLink('https://www.instagram.com/p/Cx1_a-B/');
    for (const link of ['https://instagram.com/reel/Cx1_a-B', 'https://www.instagram.com/ana.pools/p/Cx1_a-B/', 'https://www.instagram.com/ana.pools/reel/Cx1_a-B/?hl=en', 'https://m.instagram.com/p/Cx1_a-B/?img_index=2']) expect([link, findLink(link).urlHash]).toEqual([link, post.urlHash]);
    expect(findLink('https://www.instagram.com/p/Cx1_a-B/?igsh=abc')).toEqual(post);
    const others = ['https://www.instagram.com/p/cx1_a-b/', 'https://www.instagram.com/ana.pools/', 'https://www.instagram.com/p/', 'https://www.instagram.com/explore/tags/reel/Cx1_a-B/', 'https://notinstagram.com/p/Cx1_a-B/', 'https://www.threads.com/p/Cx1_a-B/'].map(link => findLink(link).urlHash);
    expect(new Set([post.urlHash, ...others]).size).toBe(7);
  });

  it('stores two Instagram posts as one only when their codes are the same', async () => {
    const code = fc.stringMatching(/^[A-Za-z0-9_-]{1,11}$/);
    // Codes that start alike, as those of posts made close together do.
    const codes = fc.tuple(code, code, code).map(([start, one, other]) => [`${start}-${one}`, `${start}-${other}`] as const);
    const form = fc.constantFrom('p/', 'reel/', 'ana.pools/p/', 'ana.pools/reel/');
    const linkTo = (kind: string, post: string) => findLink(`https://www.instagram.com/${kind}${post}/`).urlHash;
    await fc.assert(fc.property(codes, form, form, ([one, other], first, second) => { expect(linkTo(first, one) === linkTo(second, other)).toBe(one === other); }));
    await fc.assert(fc.property(code, form, form, (post, first, second) => { expect(linkTo(first, post)).toBe(linkTo(second, post)); }));
  });

  it('stores an Indeed job once, whichever country’s site or list its link came from', async () => {
    const key = fc.stringMatching(/^[0-9a-f]{16}$/);
    const host = fc.constantFrom('indeed.com', 'www.indeed.com', 'br.indeed.com', 'uk.indeed.com');
    const extra = fc.dictionary(fc.constantFrom('from', 'tk', 'viewtype', 'xkcb', 'continueUrl'), fc.string());
    const linkTo = (site: string, job: string, more: Record<string, string>) => findLink(`https://${site}/viewjob?${new URLSearchParams({ ...more, jk: job })}`).urlHash;
    await fc.assert(fc.property(key, host, host, extra, (job, one, other, more) => { expect(linkTo(one, job, more)).toBe(linkTo(other, job, {})); }));
    await fc.assert(fc.property(key, key, host, extra, (one, other, site, more) => { expect(linkTo(site, one, more) === linkTo(site, other, more)).toBe(one === other); }));
  });

  it('keeps apart Indeed ads without a job’s key, and pages with one that are not Indeed ads', () => {
    const links = ['https://www.indeed.com/viewjob?jk=30a49044c76c796e', 'https://www.indeed.com/viewjob?from=a', 'https://www.indeed.com/viewjob?jk=&from=b', 'https://www.indeed.com/viewjob?jk=&from=c', 'https://www.indeed.com/jobs?jk=30a49044c76c796e', 'https://www.indeed.com/viewjobs?jk=30a49044c76c796e', 'https://notindeed.com/viewjob?jk=30a49044c76c796e'];
    expect(new Set(links.map(link => findLink(link).urlHash)).size).toBe(links.length);
  });

  it('keeps apart posts on other paths, sites and query values', () => {
    const hashes = ['https://reddit.com/r/a', 'https://reddit.com/r/b', 'https://reddit.com/r/a?id=1', 'https://reddit.com/r/a?id=2', 'https://old.reddit.com/r/a', 'https://reddit.com:8443/r/a'].map(link => findLink(link).urlHash);
    expect(new Set(hashes).size).toBe(hashes.length);
  });
});
