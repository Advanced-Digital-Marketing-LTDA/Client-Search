import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { LANGUAGES, type Language } from './languages.js';
import { asksTheSame, creditsBySite, creditsTogether, expectedFinds, hasUnscored, MONTH_DAYS, monthlyEstimate, mostPerCall, phrasesEachRun, queryCredits, routesFor, type EstimatedProvider } from './estimate.js';
import { SITE_IDS, type SiteId } from './sites.js';

const MINUTE = 60_000;
const provider = (id: string, overrides: Partial<EstimatedProvider> = {}): EstimatedProvider => ({ id, sitesPerCall: 20, paths: false, sites: null, perCall: 1, perOpenCall: 1, perPost: 0, ...overrides });
const wide = provider('wide');
const oneSite = provider('oneSite', { sitesPerCall: 1, perCall: 4, perOpenCall: 2 });
const xOnly = provider('xOnly', { sitesPerCall: null, sites: ['x'], perCall: 0, perOpenCall: 0, perPost: 1 });

const anyProviders = fc.uniqueArray(fc.constantFrom(wide, oneSite, xOnly), { minLength: 1 });
const anySites = fc.uniqueArray(fc.constantFrom(...SITE_IDS));

describe('routesFor', () => {
  it('gives X to the engine that searches only X and the rest to the others, and everything to the others without it', () => {
    const sitesOf = (providers: EstimatedProvider[], picked: SiteId[]) => routesFor(providers, picked).map(route => [route.provider.id, route.sites]);
    expect(sitesOf([wide, xOnly, oneSite], ['reddit', 'x'])).toEqual([['wide', ['reddit']], ['xOnly', ['x']], ['oneSite', ['reddit']]]);
    expect(sitesOf([wide], ['reddit', 'x'])).toEqual([['wide', ['reddit', 'x']]]);
    expect(sitesOf([wide, xOnly], ['reddit'])).toEqual([['wide', ['reddit']], ['xOnly', []]]);
  });

  it('searches every picked site an engine can, and no other', async () => {
    await fc.assert(
      fc.property(anyProviders, anySites, (providers, picked) => {
        const routes = routesFor(providers, picked);
        expect(routes.map(route => route.provider)).toEqual(providers);
        const covered = new Set(routes.flatMap(route => route.sites));
        expect(covered).toEqual(new Set(providers.some(each => each.sites === null) ? picked : picked.filter(site => site === 'x')));
      })
    );
  });
});

describe('mostPerCall and creditsBySite', () => {
  it('give the most a call takes, and what it takes on each site only where that differs', () => {
    expect([mostPerCall(4), creditsBySite(4)]).toEqual([4, null]);
    expect([mostPerCall({ reddit: 7, indeed: 3 }), creditsBySite({ reddit: 7, indeed: 3 })]).toEqual([7, [{ name: 'Reddit', credits: 7 }, { name: 'Indeed', credits: 3 }]]);
  });
});

describe('monthlyEstimate', () => {
  it('counts runs, searches and credits as the scope’s frequency table does, for three phrases on one engine', () => {
    const table: [everyMinutes: number, runs: number, searches: number][] = [
      [15, 2_880, 8_640],
      [30, 1_440, 4_320],
      [60, 720, 2_160],
      [180, 240, 720],
      [360, 120, 360],
      [720, 60, 180],
      [1_440, 30, 90]
    ];
    for (const [every, runs, searches] of table) expect(monthlyEstimate({ phrases: 3, everyMs: every * MINUTE, providers: [wide], sites: ['reddit'] })).toMatchObject({ runs, searches, credits: searches, perPost: 0 });
  });

  it('counts a call for each site on an engine that takes one a call, at that engine’s credits', () => {
    // Quora and Indie Hackers are the two sites of forums. On the other engine each is a call of its own, as Reddit and the open web are, which takes fewer credits.
    expect(monthlyEstimate({ phrases: 2, everyMs: 1_440 * MINUTE, providers: [wide, oneSite, xOnly], sites: ['reddit', 'forums', 'web', 'x'] })).toEqual({
      runs: 30,
      searches: 30 * (6 + 8 + 2),
      credits: 30 * (6 + 28),
      creditsPerRun: 34,
      period: { name: 'day', credits: 34 },
      perPost: 1,
      providers: [
        { id: 'wide', searchesPerRun: 6, creditsPerRun: 6, searches: 180 },
        { id: 'oneSite', searchesPerRun: 8, creditsPerRun: 28, searches: 240 },
        { id: 'xOnly', searchesPerRun: 2, creditsPerRun: 0, searches: 60 }
      ]
    });
  });

  it('counts each call at its site’s credits on an engine where these differ, a subreddit’s at Reddit’s', () => {
    const bySite = provider('bySite', { sitesPerCall: 1, paths: true, sites: ['reddit', 'indeed'], perCall: { reddit: 7, indeed: 3 } });
    const month = (subreddits: string[]) => monthlyEstimate({ phrases: 2, everyMs: 1_440 * MINUTE, providers: [bySite], sites: ['reddit', 'indeed', 'x'], subreddits });
    expect(month([])).toMatchObject({ creditsPerRun: 2 * (7 + 3), searches: 30 * 4 });
    expect(month(['seo', 'localseo'])).toMatchObject({ creditsPerRun: 2 * (3 * 7 + 3), searches: 30 * 8 });
  });

  it('takes a call for each picked platform, on an engine that takes many sites a call', async () => {
    await fc.assert(
      fc.property(anySites, fc.integer({ min: 1, max: 20 }), (sites, phrases) => {
        expect(monthlyEstimate({ phrases, everyMs: 1_440 * MINUTE, providers: [wide], sites })).toMatchObject({ creditsPerRun: phrases * sites.length, credits: 30 * phrases * sites.length });
      })
    );
  });

  it('is nothing before a phrase, a site or an engine is picked', () => {
    const none = { searches: 0, credits: 0 };
    expect(monthlyEstimate({ phrases: 0, everyMs: 60 * MINUTE, providers: [wide], sites: ['reddit'] })).toMatchObject(none);
    expect(monthlyEstimate({ phrases: 2, everyMs: 60 * MINUTE, providers: [wide], sites: [] })).toMatchObject(none);
    expect(monthlyEstimate({ phrases: 2, everyMs: 60 * MINUTE, providers: [], sites: ['reddit'] })).toEqual({ ...none, runs: 720, creditsPerRun: 0, period: { name: 'day', credits: 0 }, perPost: 0, providers: [] });
  });

  it('gives the credits of a run, of a day or, for a search that runs less often than daily, of a week', () => {
    const of = (minutes: number) => monthlyEstimate({ phrases: 3, everyMs: minutes * MINUTE, providers: [wide, oneSite], sites: ['reddit', 'web'] });
    // Three phrases, each a call for Reddit and one for the open web: 2 credits on one engine, 4 and 2 on the other.
    expect(of(15)).toMatchObject({ creditsPerRun: 24, period: { name: 'day', credits: 24 * 96 }, credits: 24 * 96 * 30 });
    expect(of(1_440)).toMatchObject({ creditsPerRun: 24, period: { name: 'day', credits: 24 }, credits: 24 * 30 });
    expect(of(10_080)).toMatchObject({ creditsPerRun: 24, period: { name: 'week', credits: 24 } });
    expect(of(10_080).credits).toBeCloseTo((24 * 30) / 7, 6);
  });

  it('counts X posts only for an engine that has a platform to search', () => {
    const perPostOf = (sites: SiteId[]) => monthlyEstimate({ phrases: 2, everyMs: 60 * MINUTE, providers: [wide, xOnly], sites }).perPost;
    expect(perPostOf(['reddit'])).toBe(0);
    expect(perPostOf(['reddit', 'x'])).toBe(1);
  });

  it('never falls when a search gains a phrase or a site or runs more often, and adds up its engines', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 20 }), fc.integer({ min: 15, max: 10_080 }), fc.integer({ min: 2, max: 5 }), anyProviders, anySites, fc.constantFrom(...SITE_IDS), (phrases, minutes, factor, providers, sites, site) => {
        const search = { phrases, everyMs: minutes * factor * MINUTE, providers, sites };
        const base = monthlyEstimate(search);
        const more = [monthlyEstimate({ ...search, phrases: phrases + 1 }), monthlyEstimate({ ...search, everyMs: minutes * MINUTE }), monthlyEstimate({ ...search, sites: [...new Set([...sites, site])] })];
        for (const each of more) {
          expect(each.searches).toBeGreaterThanOrEqual(base.searches);
          expect(each.credits).toBeGreaterThanOrEqual(base.credits);
        }
        expect(more[1]!.searches).toBeCloseTo(base.searches * factor, 6);
        expect(base.providers.reduce((sum, each) => sum + each.searches, 0)).toBeCloseTo(base.searches, 6);
      })
    );
  });
});

describe('phrasesEachRun', () => {
  it('is every phrase, or one while they rotate, and none without any', () => {
    expect([phrasesEachRun(3, false), phrasesEachRun(3, true), phrasesEachRun(1, true), phrasesEachRun(0, true)]).toEqual([3, 1, 1, 0]);
  });
});

describe('expectedFinds', () => {
  const anyGroup = fc.record({ found: fc.integer({ min: 0, max: 5_000 }), scores: fc.array(fc.integer({ min: 0, max: 100 }), { minLength: 1, maxLength: 20 }) }).map(group => ({ ...group, scored: group.scores.length }));
  const anyPreview = fc.record({ groups: fc.array(anyGroup, { minLength: 1, maxLength: 4 }), days: fc.integer({ min: 1, max: 30 }) });
  const anyScore = fc.integer({ min: 0, max: 100 });

  it('spreads the finds of a preview that reach the lowest score over a month', () => {
    // 40 posts in 3 days, of which half of those scored reach 70: 20 in 3 days.
    expect(expectedFinds({ groups: [{ found: 40, scored: 4, scores: [70, 69, 100, 0] }], days: 3 }, 70)).toBe(200);
    expect(expectedFinds({ groups: [{ found: 1, scored: 1, scores: [90] }], days: 7 }, 70)).toBe(4);
    // Each platform counts by its own share: 10 of 100 job posts and all 10 social ones in 30 days, not half of 110.
    expect(expectedFinds({ groups: [{ found: 100, scored: 10, scores: [90, ...Array<number>(9).fill(0)] }, { found: 10, scored: 10, scores: Array<number>(10).fill(90) }], days: 30 }, 70)).toBe(20);
    expect(expectedFinds({ groups: [], days: 7 }, 0)).toBeNull();
    // Half of those scored pay too little, so their scores are not there.
    expect(expectedFinds({ groups: [{ found: 40, scored: 4, scores: [90, 80] }], days: 30 }, 70)).toBe(20);
    expect(expectedFinds({ groups: [{ found: 40, scored: 4, scores: [] }], days: 30 }, 0)).toBe(0);
    // A group none of whose posts was scored leaves nothing to expect by.
    expect(expectedFinds({ groups: [{ found: 1, scored: 1, scores: [90] }, { found: 3, scored: 0, scores: [] }], days: 7 }, 70)).toBeNull();
  });

  it('counts every find at a lowest score of zero, and never more at a higher one', async () => {
    await fc.assert(
      fc.property(anyPreview, anyScore, anyScore, (preview, one, other) => {
        expect(expectedFinds(preview, 0)).toBe(Math.round((preview.groups.reduce((sum, { found }) => sum + found, 0) / preview.days) * MONTH_DAYS));
        expect(expectedFinds(preview, Math.max(one, other))).toBeLessThanOrEqual(expectedFinds(preview, Math.min(one, other))!);
      })
    );
  });
});

describe('hasUnscored', () => {
  it('is so only when Claude scored none of a group’s posts, not when all of them pay too little', () => {
    const low = { found: 3, scored: 3, scores: [] };
    expect(hasUnscored([low, { found: 1, scored: 1, scores: [90] }])).toBe(false);
    expect(hasUnscored([low, { found: 1, scored: 0, scores: [] }])).toBe(true);
  });
});

describe('asksTheSame', () => {
  const search = { language: 'en', sells: 'service', offer: 'Custom pools', audience: 'Homeowners', painPoints: 'no one calls back\nprices keep changing', charges: 'job', minBudgets: '$50 per design\n$100 per month', phrases: 'need a pool\npool builder', exclusions: 'for hire', sites: ['reddit', 'x'], subreddits: 'r/localseo\nr/seo', providers: ['brave', 'xai'] };

  it('is so however the lists are ordered, spaced or repeated, and not once the offer or anything asked for changes', () => {
    expect(asksTheSame(search, { language: 'en', sells: 'service', offer: ' Custom pools\n', audience: 'Homeowners ', painPoints: 'Prices keep  changing\nno one calls back', charges: 'job', minBudgets: '$100 per  month\n$50 PER design', phrases: 'Pool  Builder\n\nneed a pool\npool builder', exclusions: ' FOR HIRE ', sites: ['x', 'reddit'], subreddits: 'https://www.reddit.com/r/SEO/\n localseo', providers: ['xai', 'brave'] })).toBe(true);
    for (const change of [{ language: 'pt' }, { sells: 'product' }, { charges: 'monthly' }, { minBudgets: '$51 per design\n$100 per month' }, { minBudgets: '' }, { offer: 'Pool repairs' }, { audience: 'Hotels' }, { painPoints: 'no one calls back' }, { phrases: 'need a pool' }, { phrases: 'need a pool\npool builders' }, { exclusions: '' }, { sites: ['reddit'] }, { sites: ['reddit', 'web'] }, { subreddits: 'r/seo' }, { providers: ['brave'] }]) expect(asksTheSame(search, { ...search, ...change })).toBe(false);
  });

  it('minds subreddits only while Reddit is picked', () => {
    const elsewhere = { ...search, sites: ['x'] };
    expect(asksTheSame(elsewhere, { ...elsewhere, subreddits: '' })).toBe(true);
  });

  it('takes any order, case, spacing or repeat of a list’s lines for the same, and any line more for another', async () => {
    const list = fc.constantFrom('painPoints', 'phrases', 'exclusions');
    const words = fc.stringMatching(/^[a-z]{1,8}( [a-z]{1,8}){0,2}$/);
    const lines = fc.uniqueArray(words, { minLength: 2, maxLength: 6 });
    await fc.assert(
      fc.property(list, lines, fc.array(fc.nat(5), { maxLength: 4 }), (field, [extra, ...kept], repeats) => {
        const one = { ...search, [field]: kept.join('\n') };
        const rewritten = [...kept].reverse().concat(repeats.map(at => kept[at % kept.length]!)).map(line => ` ${line.toUpperCase().replaceAll(' ', '  ')} `);
        expect(asksTheSame(one, { ...one, [field]: rewritten.join('\n') })).toBe(true);
        expect(asksTheSame(one, { ...one, [field]: [...kept, extra].join('\n') })).toBe(false);
        expect(asksTheSame({ ...one, [field]: [...kept, extra].join('\n') }, one)).toBe(false);
      })
    );
  });
});

describe('queryCredits', () => {
  const daily = { language: 'en' as Language, phrases: ['Need a  pool', 'pool builder'], exclusions: ['for hire', 'DIY'], everyMs: 1_440 * MINUTE, providers: [wide, oneSite], sites: ['reddit', 'upwork'] as SiteId[], rotating: null };

  it('counts once what two searches ask the same way as often, however it is written', () => {
    const alone = 30 * (2 * 2 + 2 * 2 * 4);
    const same = { ...daily, phrases: ['need a pool', 'spa'], exclusions: ['diy', 'For hire'], sites: ['upwork', 'reddit'] as SiteId[] };
    expect(creditsTogether(queryCredits(daily))).toBe(alone);
    expect(creditsTogether(queryCredits(daily), queryCredits(same))).toBe(alone * 1.5);
    expect(creditsTogether()).toBe(0);
  });

  it('counts apart what differs in language, engine, words to leave out, platforms or how often', () => {
    const base = { ...daily, phrases: ['need a pool'], providers: [wide] };
    for (const other of [{ language: 'pt' as const }, { exclusions: ['diy'] }, { sites: ['reddit'] as SiteId[] }, { everyMs: 720 * MINUTE }, { providers: [provider('else')] }]) {
      const second = queryCredits({ ...base, ...other });
      expect(creditsTogether(queryCredits(base), second)).toBe(60 + creditsTogether(second));
    }
  });

  it('takes a call more for each subreddit, and shares nothing with a search that looks in others, but for engines without Reddit', () => {
    const alone = { ...daily, phrases: ['need a pool'], providers: [wide], subreddits: ['localseo', 'seo'] };
    expect(creditsTogether(queryCredits(alone))).toBe(30 * 4);
    expect(creditsTogether(queryCredits(alone), queryCredits({ ...alone, subreddits: ['seo', 'localseo'] }))).toBe(30 * 4);
    expect(creditsTogether(queryCredits(alone), queryCredits({ ...alone, subreddits: [] }))).toBe(30 * (4 + 2));
    const jobs = { ...alone, sites: ['upwork'] as SiteId[] };
    expect(creditsTogether(queryCredits(jobs), queryCredits({ ...jobs, subreddits: [] }))).toBe(30);
    expect(monthlyEstimate({ phrases: 1, everyMs: daily.everyMs, providers: [wide], sites: daily.sites, subreddits: ['localseo', 'seo'] })).toMatchObject({ creditsPerRun: 4, credits: 120 });
  });

  it('takes one phrase a run for a search whose phrases rotate, and shares none of it with another', () => {
    const one = queryCredits({ ...daily, rotating: 'one' });
    expect(creditsTogether(one)).toBe(30 * (2 + 2 * 4));
    expect(creditsTogether(one, queryCredits({ ...daily, rotating: 'two' }), queryCredits(daily))).toBe(30 * (2 + 2 * 4) * 4);
    expect(queryCredits({ ...daily, phrases: [], rotating: 'one' })).toEqual({});
  });

  it('adds up to the search’s own estimate, and together to no less than the larger and no more than the sum', async () => {
    const anySearch = fc.record({ language: fc.constantFrom(...LANGUAGES), phrases: fc.uniqueArray(fc.constantFrom('a', 'b', 'c', 'd')), exclusions: fc.uniqueArray(fc.constantFrom('x', 'y')), everyMs: fc.constantFrom(15 * MINUTE, 60 * MINUTE), providers: anyProviders, sites: anySites, rotating: fc.constantFrom(null, 'one', 'two') });
    await fc.assert(
      fc.property(anySearch, anySearch, (one, other) => {
        fc.pre(one.rotating === null || one.rotating !== other.rotating);
        const [first, second] = [one, other].map(search => monthlyEstimate({ ...search, phrases: phrasesEachRun(search.phrases.length, search.rotating !== null) }).credits) as [number, number];
        const both = creditsTogether(queryCredits(one), queryCredits(other));
        expect(creditsTogether(queryCredits(one))).toBe(first);
        expect(both).toBeGreaterThanOrEqual(Math.max(first, second));
        expect(both).toBeLessThanOrEqual(first + second);
      })
    );
  });
});
