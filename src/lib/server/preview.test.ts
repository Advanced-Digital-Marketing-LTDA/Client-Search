import * as fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeDeclined, ClaudeUnavailable } from './ai/claude.js';
import { saveModels } from './ai/models.js';
import { creditEntries, finds, findScores, queries, searches, usageDays, workspaceFinds, workspaces } from './db/schema.js';
import { removeProviderKey, saveProviderKey } from './providers/keys.js';
import { PREVIEW_FINDS, previewSearch, PreviewTooLate, type PreviewContext } from './preview.js';
import { findLink } from './runner/plan.js';
import { SearchStopped } from './search/run.js';
import { NoProviderKey, type NewSearch } from './runner/searches.js';
import { answerScores, claudeAnswer, claudeRequest, MESSAGES_PATH, PLAIN_SCORE } from './testing/claude-stand-in.js';
import { appConnection } from './testing/database.js';
import { newWorkspace, randomWord } from './testing/finds.js';
import { captureLogs } from './testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from './testing/search-stand-in.js';

const { db, pool } = appConnection();
let claude: SearchStandIn;
let engines: SearchStandIn;
beforeAll(async () => {
  claude = await startSearchStandIn();
  engines = await startSearchStandIn();
});
beforeEach(() => answerScores(claude));
afterAll(async () => {
  await claude.close();
  await engines.close();
  await pool.end();
});

const NOW = new Date('2026-12-22T12:00:00.000Z');
const PERPLEXITY = '/perplexity/search';
const BRAVE = '/brave/res/v1/web/search';

const contextOf = (overrides: Partial<PreviewContext> = {}, logs = captureLogs()): PreviewContext => ({
  db,
  logger: logs.logger,
  keys: { mode: 'hosted', appKeys: { perplexity: { apiKey: 'pplx' }, brave: { apiKey: 'brave' }, anthropic: { apiKey: 'claude' } }, sealKey: Buffer.alloc(32) },
  claude: claude.origin,
  search: engines.endpoints,
  timeoutMs: 10_000,
  signal: new AbortController().signal,
  now: NOW,
  ...overrides
});
const searchFor = (overrides: Partial<NewSearch> = {}): NewSearch => ({ name: 'Pools', language: 'en', sells: 'service', offer: 'Custom pools', audience: 'Homeowners', painPoints: ['no builder calls back'], charges: 'job', phrases: [`pool ${randomWord()}`], exclusions: ['for hire'], routes: [{ provider: 'perplexity', sites: ['reddit'] }], lookBack: '7d', frequency: '1d', ...overrides });

interface Post {
  id: string;
  date?: string | null;
  snippet?: string;
}
/** Perplexity's answer with these posts on Reddit. */
const found = (posts: readonly Post[]) => ({ body: { results: posts.map(({ id, date = null, snippet = 'Who can build one?' }) => ({ title: `Post ${id}`, url: `https://www.reddit.com/r/pools/comments/${id}/`, snippet, date })) } });
const previewedAt = async (workspaceId: string) => (await db.select({ at: workspaces.previewedAt }).from(workspaces).where(eq(workspaces.id, workspaceId)))[0]!.at;
const shown = async (input: NewSearch, overrides: Partial<PreviewContext> = {}, logs = captureLogs()) => {
  const { id } = await newWorkspace(db);
  const preview = await previewSearch(contextOf(overrides, logs), id, input);
  if (preview === 'used') throw new Error('the preview was refused');
  return { ...preview, titles: preview.finds.map(find => find.title), workspaceId: id };
};

describe('previewSearch', () => {
  it('searches every phrase on every engine over the look-back, and shows each post once', async () => {
    const [one, two] = [`pool ${randomWord()}`, `spa ${randomWord()}`];
    engines.respond(PERPLEXITY, request => found([{ id: 'both', date: '2026-12-21' }, { id: 'old', date: '2026-12-15' }, { id: request.body.includes(one) ? 'one' : 'two', date: '2026-12-20' }]));
    engines.respond(BRAVE, () => ({ body: { type: 'search', web: { results: [{ title: 'Quora one', url: 'https://www.quora.com/Who-builds-pools', description: 'Who builds pools?' }] } } }));
    const before = engines.received().length;
    const preview = await shown(searchFor({ phrases: [one, two.toUpperCase()], routes: [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'brave', sites: ['web'] }], lookBack: '3d' }));
    const calls = engines.received().slice(before);
    expect(calls.map(call => (call.path === BRAVE ? 'brave' : (JSON.parse(call.body) as { query: string }).query)).sort()).toEqual(['brave', 'brave', one, two].sort());
    expect(preview).toMatchObject({ found: 4, days: 3, groups: [{ found: 3, scored: 3, scores: [80, 80, 80] }, { found: 1, scored: 1, scores: [80] }] });
    expect([...preview.titles].sort()).toEqual(['Post both', 'Post one', 'Post two', 'Quora one']);
    // The left-out phrases go for its posts as they do for a saved search's.
    engines.respond(PERPLEXITY, () => found([{ id: 'is FOR HIRE' }, { id: 'buyer', snippet: 'Who can build one? Reply: I am for hire' }]));
    expect((await shown(searchFor())).titles).toEqual(['Post buyer']);
  });

  it('searches each subreddit on its own too', async () => {
    const phrase = `pool ${randomWord()}`;
    engines.respond(PERPLEXITY, () => found([]));
    const before = engines.received().length;
    await shown(searchFor({ phrases: [phrase], subreddits: ['localseo'] }));
    expect(engines.received().slice(before).map(call => (JSON.parse(call.body) as { query: string }).query)).toEqual([phrase, `localseo ${phrase}`]);
  });

  it('scores and shows the newest posts, those with no date last, and tells how many there are', async () => {
    const days = fc.uniqueArray(fc.integer({ min: 1, max: 27 }), { maxLength: 27 });
    await fc.assert(
      fc.asyncProperty(days, fc.integer({ min: 0, max: 5 }), async (dated, undated) => {
        const posts = [...Array.from({ length: undated }, (_, n) => ({ id: `none${n}` })), ...dated.map(day => ({ id: `day${day}`, date: new Date(NOW.getTime() - day * 86_400_000).toISOString().slice(0, 10) }))];
        engines.respond(PERPLEXITY, () => found(posts));
        const before = claude.received().length;
        const preview = await shown(searchFor({ lookBack: '30d' }));
        const newest = [...dated.toSorted((a, b) => a - b).map(day => `Post day${day}`), ...Array.from({ length: undated }, (_, n) => `Post none${n}`)].slice(0, PREVIEW_FINDS);
        expect(preview.titles).toEqual(newest);
        expect(preview.found).toBe(posts.length);
        expect(claude.received()).toHaveLength(before + newest.length);
      }),
      { numRuns: 15 }
    );
  });

  it('scores posts from every platform in turn, however many newer ones one platform has', async () => {
    const sites = ['reddit', 'forums', 'linkedin'] as const;
    const links = { reddit: 'https://www.reddit.com/r/pools/comments/', linkedin: 'https://www.linkedin.com/posts/', forums: 'https://www.quora.com/' };
    const counts = fc.record({ reddit: fc.integer({ min: 0, max: 30 }), linkedin: fc.integer({ min: 0, max: 30 }), forums: fc.integer({ min: 0, max: 30 }) });
    await fc.assert(
      fc.asyncProperty(counts, async posted => {
        // LinkedIn's posts are the newest and the forums' the oldest.
        const date = { linkedin: '2026-12-21', reddit: '2026-12-19', forums: '2026-12-17' };
        engines.respond(PERPLEXITY, () => ({ body: { results: sites.flatMap(site => Array.from({ length: posted[site] }, (_, n) => ({ title: site, url: `${links[site]}${n}`, snippet: 's', date: date[site] }))) } }));
        const { titles, found, groups } = await shown(searchFor({ routes: [{ provider: 'perplexity', sites: [...sites] }] }));
        const shares = sites.map(site => titles.filter(title => title === site).length);
        const total = sites.reduce((sum, site) => sum + posted[site], 0);
        expect(titles).toHaveLength(Math.min(PREVIEW_FINDS, total));
        // A platform shows fewer than another only once all of its posts are shown, and with a place too few for each, the newest post gets it.
        if (sites.every(site => posted[site] >= PREVIEW_FINDS)) expect(shares).toEqual([7, 6, 7]);
        for (const [at, site] of sites.entries()) if (shares[at]! < posted[site]) expect(shares[at]).toBeGreaterThanOrEqual(Math.max(...shares) - 1);
        expect(titles).toEqual(['linkedin', 'reddit', 'forums'].flatMap(site => titles.filter(title => title === site)));
        expect(found).toBe(total);
        expect(groups).toEqual(sites.flatMap((site, at) => (posted[site] > 0 ? [{ found: posted[site], scored: shares[at], scores: Array(shares[at]).fill(80) }] : [])));
      }),
      { numRuns: 15, examples: [[{ reddit: 30, forums: 30, linkedin: 30 }]] }
    );
  });

  it('gives the last places to no platform more than another when no post is newer', async () => {
    const sites = ['reddit', 'forums', 'linkedin'] as const;
    const links = { reddit: 'https://www.reddit.com/r/pools/comments/', linkedin: 'https://www.linkedin.com/posts/', forums: 'https://www.quora.com/' };
    const shortest = new Set<string>();
    for (let at = 0; at < 12; at += 1) {
      engines.respond(PERPLEXITY, () => ({ body: { results: sites.flatMap(site => Array.from({ length: 20 }, (_, n) => ({ title: site, url: `${links[site]}${at}-${n}`, snippet: 's', date: null }))) } }));
      const { titles } = await shown(searchFor({ routes: [{ provider: 'perplexity', sites: [...sites] }] }));
      const shares = sites.map(site => titles.filter(title => title === site).length);
      expect(shares.toSorted()).toEqual([6, 7, 7]);
      shortest.add(sites[shares.indexOf(6)]!);
    }
    expect(shortest).toEqual(new Set(sites));
  });

  it('shows each post with its score but not its text, stores none of it, and logs no words of it', async () => {
    const score = { type: 'gig', intent: 64, summary: 'Wants a pool.', location: 'Austin', budget: '$50,000' } as const;
    const id = randomWord();
    engines.respond(PERPLEXITY, () => found([{ id, date: '2026-12-21', snippet: 'Call Dave at 512-555-0147' }]));
    claude.respond(MESSAGES_PATH, () => claudeAnswer({ inLanguage: true, ...score }));
    const logs = captureLogs();
    const { finds: shownFinds, workspaceId } = await shown(searchFor({ examples: [{ title: 'Pumps', summary: 'Sells pumps.', relevant: false }] }), {}, logs);
    expect(shownFinds).toEqual([{ ...score, budgetAmount: null, budgetUnit: null, budgetCurrency: null, low: false, good: false, url: `https://www.reddit.com/r/pools/comments/${id}/`, site: 'Reddit', title: `Post ${id}`, publishedAt: new Date('2026-12-21T00:00:00.000Z') }]);
    expect(claudeRequest(claude.received().at(-1)!)).toMatchObject({ context: { offer: 'Custom pools', examples: [{ title: 'Pumps', summary: 'Sells pumps.', relevant: false }] }, input: { title: `Post ${id}`, text: 'Call [name] at [phone]' } });
    expect(claudeRequest(claude.received().at(-1)!).context.business).toBeNull();
    for (const table of [searches, queries, workspaceFinds, findScores, creditEntries, usageDays]) expect(await db.select().from(table).where(eq(table.workspaceId, workspaceId))).toEqual([]);
    expect(await db.select().from(finds).where(eq(finds.title, `Post ${id}`))).toEqual([]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Search previewed', workspaceId, found: 1, scored: 1 }));
    for (const secret of ['555-0147', `Post ${id}`, 'pplx']) expect(logs.raw()).not.toContain(secret);
  });

  it('scores by who would buy when the search sells a product', async () => {
    engines.respond(PERPLEXITY, () => found([{ id: randomWord(), date: '2026-12-21' }]));
    claude.respond(MESSAGES_PATH, () => claudeAnswer(PLAIN_SCORE));
    await shown(searchFor({ sells: 'product' }));
    expect(claudeRequest(claude.received().at(-1)!).system).toContain('how likely the writer is to buy');
  });

  it('searches in the language of the search, and scores by it', async () => {
    engines.respond(PERPLEXITY, () => found([{ id: randomWord(), date: '2026-12-21' }]));
    claude.respond(MESSAGES_PATH, () => claudeAnswer(PLAIN_SCORE));
    await shown(searchFor({ language: 'es' }));
    expect(JSON.parse(engines.received().at(-1)!.body!)).toMatchObject({ search_language_filter: ['es'] });
    expect(claudeRequest(claude.received().at(-1)!).system).toContain('true when the post is written in Spanish');
  });

  it('marks the finds that pay under the search’s smallest budget, and leaves their scores out of its estimate', async () => {
    engines.respond(PERPLEXITY, () => found([{ id: 'low', date: '2026-12-21' }, { id: 'enough', date: '2026-12-20' }]));
    claude.respond(MESSAGES_PATH, request => claudeAnswer({ ...PLAIN_SCORE, priced: { unit: 1, amount: claudeRequest(request).input.title === 'Post low' ? 49 : 50 } }));
    const { finds: marked, groups } = await shown(searchFor({ minBudgets: [{ amount: 50, currency: 'USD', unit: 'design' }] }));
    expect(marked.map(({ title, low, good }) => [title, low, good])).toEqual([['Post low', true, false], ['Post enough', false, true]]);
    expect(groups).toEqual([{ found: 2, scored: 2, scores: [80] }]);
  });

  it('leaves out, logged, only the post Claude refuses to score', async () => {
    engines.respond(PERPLEXITY, () => found([{ id: 'bad' }, { id: 'good' }]));
    claude.respond(MESSAGES_PATH, request => (claudeRequest(request).input.title === 'Post bad' ? claudeAnswer('', { stop_reason: 'refusal' }) : claudeAnswer(PLAIN_SCORE)));
    const logs = captureLogs();
    const preview = await shown(searchFor(), {}, logs);
    expect(preview).toMatchObject({ titles: ['Post good'], found: 2 });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Find left out of the preview: Claude could not score it', workspaceId: preview.workspaceId, site: 'reddit', urlHash: expect.any(String), err: expect.anything() }));
    const [left, kept] = ['Find left out of the preview: Claude could not score it', 'Post scored'].map(msg => logs.lines().filter(line => line.msg === msg));
    expect(kept).toEqual([expect.objectContaining({ workspaceId: preview.workspaceId, site: 'reddit', urlHash: findLink(preview.finds[0]!.url).urlHash })]);
    expect(left?.[0]?.urlHash).not.toBe(kept?.[0]?.urlHash);
  });

  it('counts each post and score on the platform it is from, and a platform Claude scored none of', async () => {
    const posts = [['https://www.upwork.com/jobs/1', '2026-12-21'], ['https://www.reddit.com/r/pools/comments/refused/', '2026-12-20'], ['https://www.quora.com/refused', '2026-12-19'], ['https://www.reddit.com/r/pools/comments/1/', '2026-12-18'], ['https://www.upwork.com/jobs/2', '2026-12-17']];
    const intents: Record<string, number> = { 'jobs/1': 10, 'jobs/2': 20, 'comments/1/': 90 };
    claude.respond(MESSAGES_PATH, request => {
      const { text } = claudeRequest(request).input as { text: string };
      return text in intents ? claudeAnswer({ ...PLAIN_SCORE, intent: intents[text] }) : claudeAnswer('', { stop_reason: 'refusal' });
    });
    engines.respond(PERPLEXITY, () => ({ body: { results: posts.map(([url, date]) => ({ title: 'Pool', url, snippet: Object.keys(intents).find(end => url!.endsWith(end)) ?? 'refused', date })) } }));
    const { groups, found } = await shown(searchFor({ routes: [{ provider: 'perplexity', sites: ['reddit', 'upwork', 'forums'] }] }));
    expect({ groups, found }).toEqual({ found: 5, groups: [{ found: 2, scored: 1, scores: [90] }, { found: 2, scored: 2, scores: [10, 20] }, { found: 1, scored: 0, scores: [] }] });
  });

  it('gives a workspace on the app’s keys one, however many it asks for at once, and spends nothing on the next', async () => {
    engines.respond(PERPLEXITY, () => ({ ...found([{ id: 'one' }]), delayMs: 50 }));
    const { id } = await newWorkspace(db);
    const outcomes = await Promise.all([1, 2, 3].map(() => previewSearch(contextOf(), id, searchFor())));
    expect(outcomes.filter(outcome => outcome !== 'used')).toHaveLength(1);
    expect(await previewedAt(id)).toEqual(NOW);
    const before = engines.received().length;
    expect(await previewSearch(contextOf(), id, searchFor())).toBe('used');
    expect(engines.received()).toHaveLength(before);
  });

  it('previews as often as asked on a self-hosted server’s own keys, scoring with the model picked for them', async () => {
    engines.respond(PERPLEXITY, () => found([{ id: 'one' }]));
    const { id } = await newWorkspace(db);
    const sealKey = Buffer.alloc(32, 1);
    for (const provider of ['perplexity', 'anthropic'] as const) await saveProviderKey(db, captureLogs().logger, sealKey, id, provider, { apiKey: 'own' }, NOW);
    await saveModels(db, captureLogs().logger, id, { reading: { model: 'claude-sonnet-5-6', effort: 'high' }, writing: { model: 'claude-opus-5-6', effort: 'low' } });
    for (let time = 0; time < 2; time += 1) expect(await previewSearch(contextOf({ keys: { mode: 'self-hosted', appKeys: {}, sealKey } }), id, searchFor())).toMatchObject({ found: 1 });
    expect(claudeRequest(claude.received().at(-1)!)).toMatchObject({ model: 'claude-sonnet-5-6', output_config: { effort: 'high' } });
    expect(await previewedAt(id)).toBeNull();
  });

  it('leaves the free preview when it finds nothing, and fails when Claude scores none of what it finds', async () => {
    const { id } = await newWorkspace(db);
    engines.respond(PERPLEXITY, () => found([]));
    expect(await previewSearch(contextOf(), id, searchFor())).toEqual({ finds: [], found: 0, days: 7, groups: [] });
    engines.respond(PERPLEXITY, () => found([{ id: 'one' }, { id: 'two' }]));
    claude.respond(MESSAGES_PATH, () => claudeAnswer('', { stop_reason: 'refusal' }));
    await expect(previewSearch(contextOf(), id, searchFor())).rejects.toBeInstanceOf(ClaudeDeclined);
    expect(await previewedAt(id)).toBeNull();
  });

  it('fails, and stops asking, when an engine or Claude does, and leaves the free preview', async () => {
    const { id } = await newWorkspace(db);
    const phrases = Array.from({ length: 20 }, () => `pool ${randomWord()}`);
    const logs = captureLogs();
    engines.respond(PERPLEXITY, () => ({ status: 500, body: 'down' }));
    const before = engines.received().length;
    await expect(previewSearch(contextOf({}, logs), id, searchFor({ phrases }))).rejects.toMatchObject({ constructor: SearchStopped, provider: 'Perplexity' });
    expect(engines.received().length - before).toBeLessThan(phrases.length);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Search not previewed', workspaceId: id, late: false, err: expect.anything() }));
    engines.respond(PERPLEXITY, () => found([{ id: 'one' }]));
    claude.respond(MESSAGES_PATH, () => ({ status: 529, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }));
    await expect(previewSearch(contextOf(), id, searchFor())).rejects.toBeInstanceOf(ClaudeUnavailable);
    expect(await previewedAt(id)).toBeNull();
  });

  it('names the Claude key when it is removed while the engines search', async () => {
    const { id } = await newWorkspace(db);
    const context = contextOf({ keys: { mode: 'self-hosted', appKeys: {}, sealKey: Buffer.alloc(32) } });
    for (const provider of ['perplexity', 'anthropic'] as const) await saveProviderKey(db, context.logger, context.keys.sealKey, id, provider, { apiKey: randomWord() }, NOW);
    engines.respond(PERPLEXITY, () => ({ ...found([{ id: 'one' }]), delayMs: 500 }));
    const before = engines.received().length;
    const failure = previewSearch(context, id, searchFor()).catch((err: unknown) => err);
    await expect.poll(() => engines.received().length, { timeout: 5_000 }).toBe(before + 1);
    await removeProviderKey(db, context.logger, id, 'anthropic');
    expect(await failure).toMatchObject({ constructor: NoProviderKey, workspaceId: id, providers: ['Anthropic (Claude)'] });
  });

  it('blames Claude when it is what takes too long', async () => {
    const { id } = await newWorkspace(db);
    engines.respond(PERPLEXITY, () => found([{ id: 'one' }]));
    claude.respond(MESSAGES_PATH, () => ({ ...claudeAnswer(PLAIN_SCORE), delayMs: 2_000 }));
    await expect(previewSearch(contextOf({ timeoutMs: 500 }), id, searchFor())).rejects.toBeInstanceOf(ClaudeUnavailable);
    expect(await previewedAt(id)).toBeNull();
  });

  it('gives up once it takes too long, but not in the name of time when the caller left', async () => {
    const { id } = await newWorkspace(db);
    engines.respond(PERPLEXITY, () => ({ ...found([]), delayMs: 2_000 }));
    await expect(previewSearch(contextOf({ timeoutMs: 100 }), id, searchFor())).rejects.toBeInstanceOf(PreviewTooLate);
    await expect(previewSearch(contextOf({ signal: AbortSignal.timeout(100) }), id, searchFor())).rejects.toBeInstanceOf(SearchStopped);
    expect(await previewedAt(id)).toBeNull();
  });
});
