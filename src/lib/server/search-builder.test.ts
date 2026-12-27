import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SITE_IDS, SITES } from '../search/sites.js';
import type { KeySettings } from './providers/keys.js';
import { PROVIDERS } from './providers/registry.js';
import type { EmailFrequency } from './alerts/schedule.js';
import { FREQUENCIES, LOOK_BACKS } from './runner/plan.js';
import { AUDIENCE_LIMIT, newSearch, OFFER_LIMIT } from './runner/searches.js';
import { creditsOf, emailText, searchesOn, searchIn, slowedText, takesCredits, valuesIn, withDraft, type SearchValues } from './search-builder.js';
import { ADAPTERS } from './search/run.js';
import { captureLogs } from './testing/log-capture.js';

const filled: SearchValues = { name: ' Pools ', language: 'pt', sells: 'product', offer: ' Custom pools ', audience: ' Homeowners ', painPoints: 'No builder calls back\n\nno builder  calls back\nprices keep changing', charges: 'free_build', minBudgets: 'R$50 por Design\n\n100/month', phrases: 'need a pool\n\nNeed a  POOL\npool builder', rotates: false, exclusions: 'for hire\nFor hire', sites: ['reddit', 'x'], subreddits: '', providers: ['perplexity'], lookBack: '7d', frequency: '1d', minScore: '70', emailFrequency: '', emailHour: '9', emailWeekday: '1', emailTimeZone: '', notify: false, client: '', examples: '[]' };
const quiet = captureLogs().logger;
const providerIds = Object.keys(ADAPTERS);

/** The errors the fields get, or undefined when they describe a search. */
const errorsOf = (changes: Partial<SearchValues>, logs = captureLogs()) => {
  const read = searchIn({ ...filled, ...changes }, logs.logger);
  return read.ok ? undefined : { status: read.failure.status, errors: read.failure.data.errors, kept: read.failure.data.values };
};
const refusal = (changes: Partial<SearchValues>, errors: Record<string, string>) => expect(errorsOf(changes)).toEqual({ status: 400, errors, kept: { ...filled, ...changes } });

describe('takesCredits', () => {
  it('is only for a workspace on the hosted service that did not buy the lifetime plan', () => {
    const takes = (mode: KeySettings['mode'], lifetime: boolean) => takesCredits({ mode, appKeys: {}, sealKey: Buffer.alloc(32) }, { id: 'w1', name: 'Pools', lifetime, previewed: false, stealth: false, searchLanguage: 'en' });
    expect([takes('hosted', false), takes('hosted', true), takes('self-hosted', false), takes('self-hosted', true)]).toEqual([true, false, false, false]);
  });
});

describe('searchIn', () => {
  it('reads the fields as the search they describe', () => {
    expect(searchIn(filled, quiet)).toEqual({
      ok: true,
      search: { name: 'Pools', language: 'pt', sells: 'product', offer: 'Custom pools', audience: 'Homeowners', painPoints: ['No builder calls back', 'prices keep changing'], charges: 'free_build', minBudgets: [{ amount: 50, currency: 'BRL', unit: 'design' }, { amount: 100, currency: 'USD', unit: 'month' }], phrases: ['need a pool', 'pool builder'], rotates: false, exclusions: ['for hire'], routes: [{ provider: 'perplexity', sites: ['reddit', 'x'] }], subreddits: [], lookBack: '7d', frequency: '1d', minScore: 70, examples: [], email: null, notify: false, clientId: null }
    });
    expect(searchIn({ ...filled, sites: ['reddit', 'x', 'reddit'], providers: ['perplexity', 'xai', 'xai'], minScore: ' 0 ' }, quiet)).toMatchObject({
      ok: true,
      search: { routes: [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'xai', sites: ['x'] }], minScore: 0 }
    });
  });

  it('takes each field at its limit and refuses one past it, saying what to change and keeping what was typed', () => {
    const many = (count: number, length = 8) => Array.from({ length: count }, (_, n) => String(n).padStart(length, 'a')).join('\n');
    for (const atLimit of [{ name: 'a'.repeat(100) }, { offer: 'a'.repeat(OFFER_LIMIT) }, { audience: 'a'.repeat(AUDIENCE_LIMIT) }, { painPoints: many(10, 200) }, { phrases: many(20) }, { phrases: 'a'.repeat(500) }, { exclusions: many(20, 100) }, { exclusions: '' }, { minScore: '100' }]) expect(errorsOf(atLimit)).toBeUndefined();
    refusal({ name: ' ' }, { name: 'Name this search.' });
    refusal({ name: 'a'.repeat(101) }, { name: 'Use at most 100 characters.' });
    for (const sells of ['', 'Product', 'both']) refusal({ sells }, { sells: 'Pick a service or a product.' });
    for (const language of ['', 'PT', 'fr']) refusal({ language }, { language: 'Pick a language from the list.' });
    refusal({ offer: '\n' }, { offer: 'Say what you sell and where.' });
    refusal({ offer: 'a'.repeat(OFFER_LIMIT + 1) }, { offer: 'Use at most 500 characters.' });
    refusal({ audience: ' ' }, { audience: 'Say whose posts count.' });
    refusal({ audience: 'a'.repeat(AUDIENCE_LIMIT + 1) }, { audience: 'Use at most 300 characters.' });
    refusal({ painPoints: '\n' }, { painPoints: 'Write at least one pain point.' });
    refusal({ painPoints: many(11) }, { painPoints: 'Use at most 10 pain points, one on each line.' });
    refusal({ painPoints: `no one calls\n${'a'.repeat(201)}` }, { painPoints: 'Keep each pain point to at most 200 characters.' });
    refusal({ phrases: ' \n ' }, { phrases: 'Write at least one phrase a buyer would use.' });
    refusal({ phrases: many(21) }, { phrases: 'Use at most 20 phrases, one on each line.' });
    refusal({ phrases: 'need a pool\n?!' }, { phrases: 'Phrase 2 must hold a word and at most 500 characters.' });
    refusal({ phrases: 'a'.repeat(501) }, { phrases: 'Phrase 1 must hold a word and at most 500 characters.' });
    refusal({ exclusions: many(21) }, { exclusions: 'Use at most 20 phrases to leave out, one on each line.' });
    refusal({ exclusions: 'a'.repeat(101) }, { exclusions: 'Keep each phrase to leave out to at most 100 characters.' });
    refusal({ sites: [] }, { sites: 'Pick at least one platform for your search engines, or clear them to search only the free platforms.' });
    refusal({ sites: ['reddit', 'myspace'] }, { sites: 'Pick from the list.' });
    refusal({ providers: [] }, { providers: 'Pick at least one search engine for these platforms, or clear them to search only the free ones.' });
    refusal({ providers: ['anthropic'] }, { providers: 'Pick from the list.' });
    refusal({ lookBack: '90d' }, { lookBack: 'Pick how far back to look.' });
    refusal({ frequency: '' }, { frequency: 'Pick how often to search.' });
    for (const minScore of ['', '101', '-1', '7.5', '1e1', 'high']) refusal({ minScore }, { minScore: 'Use a whole number from 0 to 100.' });
    expect(Object.keys(errorsOf({ name: '', offer: '', phrases: '', sites: ['myspace'], providers: ['anthropic'], lookBack: '', frequency: '', minScore: '' })!.errors).sort()).toEqual(['frequency', 'lookBack', 'minScore', 'name', 'offer', 'phrases', 'providers', 'sites']);
  });

  it('reads subreddits as they may be typed, each once, and refuses what is not one, too many, or any without Reddit', () => {
    const many = (count: number) => Array.from({ length: count }, (_, n) => `r/pools${n}`).join('\n');
    const read = searchIn({ ...filled, subreddits: 'r/LocalSEO\n\nhttps://www.reddit.com/r/smallbusiness/\nlocalseo' }, quiet);
    expect(read).toMatchObject({ ok: true, search: { subreddits: ['localseo', 'smallbusiness'] } });
    expect(errorsOf({ subreddits: many(10) })).toBeUndefined();
    refusal({ subreddits: many(11) }, { subreddits: 'Use at most 10 subreddits, one on each line.' });
    refusal({ subreddits: 'r/pools\nlocal seo' }, { subreddits: '“local seo” is not a subreddit. Write its name, such as r/localseo.' });
    refusal({ subreddits: '1!' }, { subreddits: '“1!” is not a subreddit. Write its name, such as r/localseo.' });
    refusal({ subreddits: 'r/pools', sites: ['x'] }, { subreddits: 'Pick Reddit to look in subreddits, or clear them.' });
  });

  it('takes a search of the free platforms alone, keeping whether more phrases rotate than an engine would take', () => {
    const phrases = Array.from({ length: 4 }, (_, n) => `need pool ${n}`).join('\n');
    for (const rotates of [false, true]) expect(searchIn({ ...filled, sites: [], providers: [], phrases, frequency: '7d', rotates }, quiet)).toMatchObject({ ok: true, search: { routes: [], rotates } });
  });

  it('rotates phrases only when each still comes round within 30 days, naming how many do', () => {
    const phrases = (count: number) => Array.from({ length: count }, (_, n) => `need pool ${n}`).join('\n');
    expect(searchIn({ ...filled, rotates: true }, quiet)).toMatchObject({ ok: true, search: { rotates: true } });
    for (const fits of [{ frequency: '7d', phrases: phrases(3) }, { frequency: '1d', phrases: phrases(20) }]) expect(errorsOf({ ...fits, rotates: true })).toBeUndefined();
    refusal({ rotates: true, frequency: '7d', phrases: phrases(4) }, { rotates: 'Searching every week, at most 3 phrases can rotate, so each is searched within 30 days. Use fewer phrases or search more often.' });
    expect(errorsOf({ frequency: '7d', phrases: phrases(4) })).toBeUndefined();
  });

  it('reads smallest budgets in any unit, and names the line that gives none or a unit twice', () => {
    const lines = (count: number) => Array.from({ length: count }, (_, n) => `$1 per unit ${n}`).join('\n');
    for (const minBudgets of ['', ' \n', lines(10)]) expect(errorsOf({ minBudgets })).toBeUndefined();
    refusal({ minBudgets: lines(11) }, { minBudgets: 'Use at most 10 budgets, one on each line.' });
    refusal({ minBudgets: '$50 per design\n\n$50 per design\n$100' }, { minBudgets: 'Write “$100” as an amount in $, R$ or € and its unit, such as $50 per design.' });
    refusal({ minBudgets: '$50 per design\n$100 per month\n$60 a DESIGN' }, { minBudgets: '“$60 a DESIGN” names a unit you gave above. Keep one amount for each.' });
    refusal({ minBudgets: 'R$250 per design\n€50 per design' }, { minBudgets: '“€50 per design” names a unit you gave above. Keep one amount for each.' });
    for (const charges of ['', 'yearly']) refusal({ charges }, { charges: 'Pick how you charge.' });
  });

  it('reads the finds marked in a preview, and refuses marks that are not ones the page made', () => {
    const mark = { title: null, summary: 'Wants a pool.', relevant: true };
    expect(searchIn({ ...filled, examples: JSON.stringify([mark]) }, quiet)).toMatchObject({ ok: true, search: { examples: [mark] } });
    const marks = (count: number) => JSON.stringify(Array.from({ length: count }, () => mark));
    expect(errorsOf({ examples: marks(20) })).toBeUndefined();
    const unread: [examples: string, reason: unknown][] = [
      ['', 'not JSON'],
      ['[{"title":"Private', 'not JSON'],
      ['null', [': invalid_type']],
      ['{}', [': invalid_type']],
      [marks(21), [': too_big']],
      [JSON.stringify([{ ...mark, title: 'Private', relevant: 'yes' }]), ['0.relevant: invalid_type']],
      [JSON.stringify([{ ...mark, summary: '' }]), ['0.summary: too_small']]
    ];
    for (const [examples, reason] of unread) {
      const logs = captureLogs();
      expect(errorsOf({ examples }, logs)).toEqual({ status: 400, errors: { examples: 'Your marks could not be read, so they were cleared. Mark the finds again.' }, kept: { ...filled, examples: '[]' } });
      expect(logs.lines()).toEqual([expect.objectContaining({ level: 40, msg: 'Marked finds could not be read', reason })]);
      expect(logs.raw()).not.toContain('Private');
    }
  });

  it('reads when to email new finds, with the hour, day and time zone only where they count', () => {
    const emailOf = (changes: Partial<SearchValues>) => {
      const read = searchIn({ ...filled, ...changes }, quiet);
      return read.ok ? read.search.email : read.failure.data.errors;
    };
    const at = { emailHour: '17', emailWeekday: '0', emailTimeZone: 'America/Sao_Paulo' };
    expect(emailOf({ ...at, emailFrequency: '' })).toBeNull();
    expect(emailOf({ ...at, emailFrequency: 'immediate' })).toEqual({ frequency: 'immediate' });
    expect(emailOf({ emailFrequency: '15m', emailHour: 'x', emailWeekday: '', emailTimeZone: '' })).toEqual({ frequency: '15m' });
    expect(emailOf({ ...at, emailFrequency: '1d', emailWeekday: '' })).toEqual({ frequency: '1d', hour: 17, timeZone: 'America/Sao_Paulo' });
    expect(emailOf({ ...at, emailFrequency: '7d' })).toEqual({ frequency: '7d', hour: 17, weekday: 0, timeZone: 'America/Sao_Paulo' });
    refusal({ emailFrequency: '2h' }, { emailFrequency: 'Pick how often to email you.' });
    refusal({ emailFrequency: '7d', emailHour: '', emailWeekday: '7', emailTimeZone: '' }, { emailHour: 'Pick an hour.', emailWeekday: 'Pick a day.', emailTimeZone: 'Pick your time zone.' });
    for (const emailHour of ['24', '-1', '1.5', ' ', '1e1']) refusal({ emailFrequency: '1d', emailHour, emailTimeZone: 'UTC' }, { emailHour: 'Pick an hour.' });
  });

  it('refuses an engine left with no platform, saying which to pick or clear', () => {
    refusal({ sites: ['reddit'], providers: ['xai'] }, { sites: 'None of your search engines searches Reddit. Pick an engine that does, or clear it.', providers: 'xAI searches only X. Pick X, or clear xAI.' });
    refusal({ sites: ['reddit'], providers: ['perplexity', 'xai'] }, { providers: 'xAI searches only X. Pick X, or clear xAI.' });
    refusal({ sites: ['x'], providers: ['brave', 'xai'] }, { providers: 'Brave has no platform left to search. Pick another platform, or clear Brave.' });
  });

  it('refuses a platform no picked engine searches, rather than leave it out unsaid', () => {
    refusal({ sites: ['x', 'reddit', 'web'], providers: ['xai'] }, { sites: 'None of your search engines searches Reddit, Open web. Pick an engine that does, or clear them.' });
  });

  it('gives only searches that can be saved, on every picked engine and site', async () => {
    await fc.assert(
      fc.property(
        fc.record({ sites: fc.uniqueArray(fc.constantFrom(...SITE_IDS)), providers: fc.uniqueArray(fc.constantFrom(...providerIds)), lookBack: fc.constantFrom(...LOOK_BACKS), frequency: fc.constantFrom(...FREQUENCIES), minScore: fc.integer({ min: -5, max: 105 }).map(String), phrases: fc.string(), exclusions: fc.string() }),
        picked => {
          const values = { ...filled, ...picked };
          const read = searchIn(values, quiet);
          if (!read.ok) {
            expect(Object.keys(read.failure.data.errors)).not.toEqual([]);
            return;
          }
          expect(newSearch.safeParse(read.search).success).toBe(true);
          expect(read.search.routes.map(route => route.provider)).toEqual(picked.providers);
          expect(new Set(read.search.routes.flatMap(route => route.sites))).toEqual(new Set(picked.sites));
        }
      ),
      { numRuns: 500 }
    );
  });
});

describe('valuesIn', () => {
  it('reads every value of a list, and a field that was not sent or is a file as empty, and no marks as none', () => {
    const form = new FormData();
    form.append('name', 'Pools');
    form.append('sites', 'reddit');
    form.append('sites', 'x');
    form.append('sites', new File(['x'], 'x.txt'));
    form.append('offer', new File(['x'], 'x.txt'));
    expect(valuesIn(form)).toEqual({ name: 'Pools', language: '', sells: '', offer: '', audience: '', painPoints: '', charges: '', minBudgets: '', phrases: '', rotates: false, exclusions: '', sites: ['reddit', 'x'], subreddits: '', providers: [], lookBack: '', frequency: '', minScore: '', emailFrequency: '', emailHour: '', emailWeekday: '', emailTimeZone: '', notify: false, client: '', examples: '[]' });
  });
});

describe('slowedText', () => {
  it('says how long a search waits, and nothing while it keeps its frequency, also when its phrases rotate too long to wait more', () => {
    const waits = (emptyRuns: number | null, rotates: boolean | null) => slowedText({ frequency: '1d', emptyRuns, rotates, phrases: Array.from({ length: 20 }, (_, n) => `pool ${n}`) });
    expect([waits(null, null), waits(1, null), waits(1, false), waits(1, true)]).toEqual([null, '2 days', '2 days', null]);
  });
});

describe('emailText', () => {
  it('says when a search emails its finds, and nothing for one that does not', () => {
    const text = (emailFrequency: EmailFrequency | null, emailHour: number | null = null, emailWeekday: number | null = null, emailTimeZone: string | null = null) => emailText({ emailFrequency, emailHour, emailWeekday, emailTimeZone });
    expect(text(null)).toBeNull();
    expect(text('immediate')).toBe('immediately');
    expect(text('30m')).toBe('every 30 minutes');
    expect(text('1d', 0, null, 'America/Sao_Paulo')).toBe('every day at 12:00 AM (America/Sao Paulo)');
    expect(text('7d', 17, 6, 'UTC')).toBe('every Saturday at 5:00 PM (UTC)');
  });
});

describe('withDraft', () => {
  it('replaces both lists and leaves the other fields as they were typed', () => {
    expect(withDraft(filled, { phrases: ['one', 'two'], exclusions: ['three'] })).toEqual({ ...filled, phrases: 'one\ntwo', exclusions: 'three' });
  });
});

describe('creditsOf', () => {
  it('is what the search’s calls take in 30 days, by each engine’s credits a call', () => {
    // Perplexity: 2 phrases, a call for social sites and one for job sites, 1 credit. Brave: 2 phrases, a call for each of 2 sites, 5 credits. xAI charges by the post.
    const routes = [
      { provider: 'perplexity' as const, sites: ['reddit' as const, 'upwork' as const] },
      { provider: 'brave' as const, sites: ['reddit' as const, 'upwork' as const] },
      { provider: 'xai' as const, sites: ['x' as const] }
    ];
    const daily = { id: 's1', rotates: null, subreddits: null, language: 'en' as const, phrases: ['a', 'b'], exclusions: ['c'], routes, frequency: '1d' as const };
    const often = { id: 's1', rotates: null, subreddits: null, language: 'en' as const, phrases: ['a', 'b'], exclusions: [], routes: routes.slice(0, 1), frequency: '15m' as const };
    expect(creditsOf([daily])).toMatchObject({ credits: 30 * (4 + 20), perPost: 5 });
    expect(creditsOf([often])).toMatchObject({ credits: 11_520, perPost: 0 });
    expect(creditsOf([daily, often])).toMatchObject({ credits: 11_520 + 30 * (4 + 20), perPost: 5 });
    expect(creditsOf([])).toEqual({ credits: 0, perPost: 0, queries: {} });
  });

  it('counts each engine only on the platforms the search saved for it', () => {
    // An hourly phrase, on Perplexity at 1 credit a call and on Brave at 5, each on one platform of its own.
    const routes = [
      { provider: 'perplexity' as const, sites: ['reddit' as const] },
      { provider: 'brave' as const, sites: ['upwork' as const] }
    ];
    expect(creditsOf([{ id: 's1', rotates: null, subreddits: null, language: 'en', phrases: ['a'], exclusions: [], routes, frequency: '1h' }]).credits).toBe(720 * (1 + 5));
  });

  it('counts a call more for each phrase and subreddit, only on the engines that search Reddit', () => {
    const routes = [
      { provider: 'perplexity' as const, sites: ['reddit' as const] },
      { provider: 'brave' as const, sites: ['upwork' as const] }
    ];
    const hourly = { id: 's1', rotates: null, subreddits: ['localseo', 'seo'], language: 'en' as const, phrases: ['a'], exclusions: [], routes, frequency: '1h' as const };
    expect(creditsOf([hourly]).credits).toBe(720 * (3 + 5));
    expect(['perplexity' as const, 'brave' as const].map(engine => searchesOn([hourly], engine))).toEqual([2_160, 720]);
  });

  it('takes the credits of a query two searches share once, as a run does', () => {
    const hourly = { id: 's1', rotates: null, subreddits: null, language: 'en' as const, phrases: ['a'], exclusions: [], routes: [{ provider: 'perplexity' as const, sites: ['reddit' as const] }], frequency: '1h' as const };
    const shared = creditsOf([hourly, { ...hourly, phrases: ['A', 'b'] }]);
    expect(shared.credits).toBe(1_440);
    expect(Object.values(shared.queries)).toEqual([720, 720]);
    expect(creditsOf([hourly, { ...hourly, language: 'pt' }]).credits).toBe(1_440);
    expect(searchesOn([hourly, hourly, { ...hourly, language: 'pt' }], 'perplexity')).toBe(1_440);
  });

  it('counts one phrase a run for a search that rotates them, which shares no query', () => {
    const hourly = { id: 's1', rotates: true, subreddits: null, language: 'en' as const, phrases: ['a', 'b', 'c'], exclusions: [], routes: [{ provider: 'brave' as const, sites: ['reddit' as const] }], frequency: '1h' as const };
    expect(creditsOf([hourly]).credits).toBe(720 * 5);
    expect(creditsOf([hourly, { ...hourly, id: 's2' }, { ...hourly, id: 's3', rotates: false }]).credits).toBe(720 * 5 * 5);
    expect(searchesOn([hourly, { ...hourly, id: 's2' }], 'brave')).toBe(1_440);
  });
});
