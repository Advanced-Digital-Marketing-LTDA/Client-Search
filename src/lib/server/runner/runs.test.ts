import { randomBytes, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, notInArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import { creditEntries, expiredFinds, finds, findScores, jobs, providerKeys, queries, queryRuns, searches, searchQueries, searchUsageDays, usageDays, workspaceFinds, workspaces } from '../db/schema.js';
import { DISPATCH_JOB, jobHandlers } from '../jobs/kinds.js';
import { creditBalance, RUN_HOLD } from '../billing/credits.js';
import type { ClaimedJob } from '../jobs/queue.js';
import { removeProviderKey, saveProviderKey, type KeySettings } from '../providers/keys.js';
import type { ProviderId } from '../providers/registry.js';
import type { SearchProviderId } from '../search/adapter.js';
import { DAY_MS, HOUR_MS } from '../search/window.js';
import { appConnection } from '../testing/database.js';
import { NO_EMAILS } from '../testing/alerts.js';
import { givePlan, randomWord } from '../testing/finds.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { impatient, TOO_SLOW_MS } from '../testing/impatient.js';
import { earlierEachTime } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { saveModels, STANDARD_MODELS, type ModelChoice } from '../ai/models.js';
import { answerScores, claudeAnswer, claudeRequest, MESSAGES_PATH, PLAIN_SCORE } from '../testing/claude-stand-in.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { SITE_IDS } from '../../search/sites.js';
import { creditsOf } from '../search-builder.js';
import { suggestedSubreddits } from '../subreddits.js';
import { findLink, FREE_SOURCES, nextSlot } from './plan.js';
import { dispatchRuns, recipientsOf, RUN_ATTEMPTS, RUN_JOB, runQuery, type RunnerSettings } from './runs.js';
import { SCORES_AT_A_TIME } from './scoring.js';
import { deleteSearch, moveSearches, NoProviderKey, AUDIENCE_LIMIT, OFFER_LIMIT, PAIN_POINT_LIMITS, pauseSearch, saveSearch, searchesOf, updateSearch, type NewSearch } from './searches.js';

const { db, pool } = appConnection();
let standIn: SearchStandIn;
let claude: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
  claude = await startSearchStandIn();
  answerScores(claude);
});
afterAll(async () => {
  await standIn.close();
  await claude.close();
  await pool.end();
});

// Dispatching reaches every query and link due by its time, so each test runs a day before the one before it and
// never reaches another test's rows; this file's rows are in the 2300s, which no other file's sweeps reach.
const nextNow = earlierEachTime(new Date('2399-12-01T00:00:00.000Z'));
const sealKey = randomBytes(32);
const appKeys: KeySettings['appKeys'] = { dataforseo: { login: 'app', password: randomUUID() }, perplexity: { apiKey: 'pplx-app' }, xai: { apiKey: 'xai-app' }, brave: { apiKey: 'brave-app' }, apify: { apiKey: 'apify-app' }, anthropic: { apiKey: 'claude-app' } };
const HN_PATH = '/api/v1/search_by_date';
const keysOf = (mode: KeySettings['mode']): KeySettings => ({ mode, appKeys: mode === 'hosted' ? appKeys : {}, sealKey });
const runnerOf = (mode: KeySettings['mode']): RunnerSettings => ({
  keys: keysOf(mode),
  endpoints: standIn.endpoints,
  sources: { hackernews: `${standIn.origin}${HN_PATH}`, mastodon: [standIn.origin], jetstream: 'ws://127.0.0.1:1/' },
  claude: claude.origin,
  camera: ''
});
const pathOf = (provider: SearchProviderId) => new URL(standIn.endpoints[provider]).pathname;
const jobOf = (now: Date, attempt = 1): ClaimedJob => ({ id: randomUUID(), kind: RUN_JOB, payload: {}, attempt, maxAttempts: RUN_ATTEMPTS, lockedBy: 'runner-test', lockedUntil: now });

const newWorkspace = async (lifetimeAt: Date | null = null) => (await db.insert(workspaces).values({ name: 'Runner test', lifetimeAt }).returning({ id: workspaces.id }))[0]!.id;
const saveKey = (workspaceId: string, provider: ProviderId, apiKey: string) => saveProviderKey(db, captureLogs().logger, sealKey, workspaceId, provider, { apiKey }, new Date());
/** Saves a workspace its own key for a provider, and one for Claude, which scores its finds. */
const saveOwnKey = async (workspaceId: string, provider: SearchProviderId = 'perplexity', apiKey: string = randomUUID()) => {
  await saveKey(workspaceId, provider, apiKey);
  await saveKey(workspaceId, 'anthropic', `claude-${workspaceId}`);
};
const grant = (workspaceId: string, amount: number) => db.insert(creditEntries).values({ workspaceId, amount, reason: 'test grant' });
/** A buyer phrase no other test asks for, since searches on the app's keys share their queries across workspaces. */
const newPhrase = () => `need a pool builder ${randomWord()}`;
const search = (overrides: Partial<NewSearch> = {}): NewSearch => ({
  name: 'Pool leads',
  language: 'en',
  sells: 'service',
  offer: 'Custom pools in Austin, Texas',
  audience: 'Homeowners',
  charges: 'job',
  painPoints: ['no builder calls back'],
  phrases: [newPhrase()],
  exclusions: ['for hire'],
  routes: [{ provider: 'perplexity', sites: ['reddit'] }],
  lookBack: '24h',
  frequency: '1h',
  ...overrides
});
const linkedQueries = (searchId: string, free: boolean) =>
  db
    .select({ query: queries })
    .from(searchQueries)
    .innerJoin(queries, eq(queries.id, searchQueries.queryId))
    .where(and(eq(searchQueries.searchId, searchId), (free ? inArray : notInArray)(queries.provider, [...FREE_SOURCES])))
    .orderBy(asc(queries.text), asc(queries.provider))
    .then(rows => rows.map(row => row.query));
/** The search's queries on paid providers. */
const queriesOf = (searchId: string) => linkedQueries(searchId, false);
/** The search's queries on the free sources. */
const freeQueriesOf = (searchId: string) => linkedQueries(searchId, true);
const runsOf = (queryId: string) => db.select().from(queryRuns).where(eq(queryRuns.queryId, queryId)).orderBy(asc(queryRuns.startedAt), asc(queryRuns.searchId));
const usedBy = (searchId: string) => db.select().from(searchUsageDays).where(eq(searchUsageDays.searchId, searchId));
const findsOf = (workspaceId: string) =>
  db
    .select({ url: finds.url, title: finds.title, snippet: finds.snippet, site: finds.site, searchId: workspaceFinds.searchId })
    .from(workspaceFinds)
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .where(eq(workspaceFinds.workspaceId, workspaceId))
    .orderBy(asc(finds.url));
const perplexityAnswer = (...urls: string[]) => ({ body: { id: 'r1', results: urls.map(url => ({ title: 'Need a pool builder', url, snippet: 'Who can build one?', date: null })) } });
const seconds = (time: Date) => Math.floor(time.getTime() / 1000);
const story = (id: string, at: Date, title: string) => ({ objectID: id, created_at_i: seconds(at), title, story_text: null, _tags: ['story'] });
const hackerNewsAnswer = (hits: unknown[]) => ({ body: { hits, nbHits: hits.length, page: 0, nbPages: 1, hitsPerPage: 1000 } });
/** Makes the queued run of a query and returns it once it ended. */
const runOnce = async (runner: RunnerSettings, runId: string, now: Date, logs = captureLogs()) => {
  await jobHandlers(db, runner, NO_EMAILS, null)[RUN_JOB]!({ runId }, { job: jobOf(now), logger: logs.logger, now, signal: new AbortController().signal });
  return (await db.select().from(queryRuns).where(eq(queryRuns.id, runId)))[0]!;
};

describe('saveSearch', () => {
  it('shares a query among searches on the app’s keys that ask the same thing as often, and keeps the rest apart', async () => {
    const now = nextNow();
    const [first, second, lifetime] = [await newWorkspace(), await newWorkspace(), await newWorkspace(now)];
    await saveOwnKey(lifetime);
    const [phrase, other] = [newPhrase(), `pool builder wanted ${randomUUID().slice(0, 8)}`];
    const logs = captureLogs();
    const a = await saveSearch(db, logs.logger, runnerOf('hosted').keys, first, search({ phrases: [phrase, other], routes: [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'xai', sites: ['x'] }] }), now);
    const b = await saveSearch(db, logs.logger, runnerOf('hosted').keys, second, search({ phrases: [`  ${phrase.toUpperCase().replace(/ /g, '   ')} `], exclusions: ['FOR HIRE', 'for hire'] }), now);
    const c = await saveSearch(db, logs.logger, runnerOf('hosted').keys, lifetime, search({ phrases: [phrase] }), now);
    const d = await saveSearch(db, logs.logger, runnerOf('hosted').keys, second, search({ phrases: [phrase], frequency: '15m' }), now);
    const ofA = await queriesOf(a);
    expect(ofA.map(query => [query.text, query.provider])).toEqual([
      [phrase, 'perplexity'],
      [phrase, 'xai'],
      [other, 'perplexity'],
      [other, 'xai']
    ]);
    expect(ofA.every(query => query.workspaceId === null && query.coveredUntil.getTime() === now.getTime() && query.nextRunAt.getTime() === nextSlot(now, '1h').getTime())).toBe(true);
    const [ofB] = await queriesOf(b);
    expect(ofB).toEqual(ofA[0]);
    expect(ofB).toMatchObject({ exclusions: ['for hire'], sites: ['reddit'], frequency: '1h' });
    const [ofC] = await queriesOf(c);
    expect(ofC).toMatchObject({ workspaceId: lifetime, text: phrase });
    expect(ofC!.id).not.toBe(ofB!.id);
    const [ofD] = await queriesOf(d);
    expect(ofD).toMatchObject({ workspaceId: null, frequency: '15m', nextRunAt: nextSlot(now, '15m') });
    expect(ofD!.id).not.toBe(ofB!.id);
    // Two phrases on two providers and on the three free sources.
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Search saved', workspaceId: first, searchId: a, phrases: 2, providers: 2, queries: 10 }));
  });

  it('keeps every query of a self-hosted server to its own workspace', async () => {
    const now = nextNow();
    const [first, second] = [await newWorkspace(), await newWorkspace()];
    await saveOwnKey(first);
    await saveOwnKey(second);
    const phrases = [newPhrase()];
    const [ofFirst] = await queriesOf(await saveSearch(db, captureLogs().logger, runnerOf('self-hosted').keys, first, search({ phrases }), now));
    const [ofSecond] = await queriesOf(await saveSearch(db, captureLogs().logger, runnerOf('self-hosted').keys, second, search({ phrases }), now));
    expect([ofFirst?.workspaceId, ofSecond?.workspaceId]).toEqual([first, second]);
  });

  it('saves a search with as many buyer phrases as a draft may hold', async () => {
    const phrases = Array.from({ length: 20 }, newPhrase);
    const id = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, await newWorkspace(), search({ phrases }), nextNow());
    expect((await db.select({ phrases: searches.phrases }).from(searches).where(eq(searches.id, id)))[0]).toEqual({ phrases });
  });

  it('shows finds scored 30 or more unless the search says another lowest score, from 0 to 100', async () => {
    const workspaceId = await newWorkspace();
    const saved = async (overrides: Partial<NewSearch>) => {
      const id = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search(overrides), nextNow());
      return (await db.select({ minScore: searches.minScore }).from(searches).where(eq(searches.id, id)))[0]!.minScore;
    };
    expect([await saved({}), await saved({ minScore: 0 }), await saved({ minScore: 100 })]).toEqual([30, 0, 100]);
    const unfit: NewSearch['minBudgets'][] = [[{ amount: 0, currency: 'USD', unit: 'design' }], [{ amount: 50, currency: 'USD', unit: 'Design' }], [{ amount: 50, currency: 'USD', unit: '' }], [{ amount: 50, currency: 'USD', unit: 'design' }, { amount: 60, currency: 'BRL', unit: 'design' }]];
    for (const minBudgets of unfit) await expect(saved({ minBudgets })).rejects.toThrow(/minBudgets/);
    for (const minScore of [-1, 101, 70.5]) await expect(saved({ minScore })).rejects.toThrow(/minScore/);
  });

  it('refuses, and logs, a search that is not valid or a workspace that does not exist, saving nothing', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    const refusals: [NewSearch, RegExp][] = [
      [search({ phrases: [] }), /phrases/],
      [search({ phrases: Array.from({ length: 21 }, newPhrase) }), /phrases/],
      [search({ routes: [{ provider: 'perplexity', sites: [] }] }), /Too small.*\n.*routes\[0\]\.sites/],
      [search({ routes: [{ provider: 'xai', sites: ['reddit'] }] }), /xAI does not search Reddit/],
      [search({ routes: [{ provider: 'perplexity', sites: ['reddit', 'reddit'] }] }), /names a site twice/],
      [search({ routes: [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'perplexity', sites: ['web'] }] }), /names a provider twice/],
      [search({ subreddits: ['localseo', 'localseo'] }), /names a subreddit twice/],
      [search({ subreddits: ['r/localseo'] }), /is not a subreddit/],
      [search({ subreddits: Array.from({ length: 11 }, (_, n) => `pools${n}`) }), /subreddits/],
      [search({ subreddits: ['localseo'], routes: [{ provider: 'perplexity', sites: ['upwork'] }] }), /looks in subreddits but not on Reddit/],
      [search({ frequency: '2h' as never }), /frequency/],
      [search({ lookBack: '90d' as never }), /lookBack/],
      [search({ name: ' ' }), /name/],
      [search({ offer: ' ' }), /offer/],
      [search({ offer: 'a'.repeat(OFFER_LIMIT + 1) }), /offer/],
      [search({ audience: ' ' }), /audience/],
      [search({ audience: 'a'.repeat(AUDIENCE_LIMIT + 1) }), /audience/],
      [search({ painPoints: [] }), /painPoints/],
      [search({ charges: undefined as never }), /charges/],
      ...['fr', 'PT', undefined].map((language): [NewSearch, RegExp] => [search({ language: language as never }), /language/]),
      ...['GBP', 'usd', undefined].map((currency): [NewSearch, RegExp] => [search({ minBudgets: [{ amount: 50, currency: currency as never, unit: 'design' }] }), /minBudgets/]),
      [search({ painPoints: Array.from({ length: PAIN_POINT_LIMITS.points + 1 }, newPhrase) }), /painPoints/],
      [search({ routes: [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'tavily', sites: ['reddit'] }] }), /no key is there for Tavily$/]
    ];
    for (const [input, reason] of refusals) {
      const logs = captureLogs();
      await expect(saveSearch(db, logs.logger, runnerOf('hosted').keys, workspaceId, input, now)).rejects.toThrow(reason);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: expect.stringMatching(/^Search refused/), workspaceId }));
    }
    const missing = randomUUID();
    const logs = captureLogs();
    await expect(saveSearch(db, logs.logger, runnerOf('hosted').keys, missing, search(), now)).rejects.toThrow(`workspace ${missing} does not exist`);
    expect(logs.lines()).toEqual([expect.objectContaining({ level: 40, msg: 'Search refused: no such workspace', workspaceId: missing })]);
    expect(await db.select().from(searches).where(eq(searches.workspaceId, workspaceId))).toEqual([]);
  });
});

describe('updateSearch', () => {
  const save = (workspaceId: string, input: NewSearch, now: Date) => saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, input, now);
  const update = (workspaceId: string, searchId: string, input: NewSearch, now: Date, logs = captureLogs()) => updateSearch(db, logs.logger, keysOf('hosted'), workspaceId, searchId, input, now);
  const linksOf = async (searchId: string) => {
    const rows = await db.select({ text: queries.text, provider: queries.provider, joinedAt: searchQueries.joinedAt, backfilledAt: searchQueries.backfilledAt }).from(searchQueries).innerJoin(queries, eq(queries.id, searchQueries.queryId)).where(and(eq(searchQueries.searchId, searchId), eq(queries.provider, 'perplexity'))).orderBy(asc(queries.text));
    return new Map(rows.map(({ text, ...row }) => [text, row]));
  };

  it('replaces every setting, keeps the queries that stay as they were, starts the new ones with a first run and drops the rest', async () => {
    const updatedAt = nextNow();
    const savedAt = nextNow();
    const workspaceId = await newWorkspace();
    const [kept, dropped, added] = [newPhrase(), newPhrase(), newPhrase()];
    const searchId = await save(workspaceId, search({ phrases: [kept, dropped] }), savedAt);
    await db.update(searchQueries).set({ backfilledAt: savedAt }).where(eq(searchQueries.searchId, searchId));
    await pauseSearch(db, captureLogs().logger, workspaceId, searchId, { paused: true, now: savedAt });
    const input = search({ name: 'Spas', offer: 'Hot tubs', phrases: [kept, added], lookBack: '3d', minScore: 85 });
    const logs = captureLogs();
    expect(await update(workspaceId, searchId, input, updatedAt, logs)).toBe(true);
    const [row] = await searchesOf(db, captureLogs().logger, workspaceId);
    expect(row).toMatchObject({ ...input, id: searchId, pausedAt: savedAt });
    const links = await linksOf(searchId);
    expect([...links.keys()].sort()).toEqual([kept, added].sort());
    expect(links.get(kept)).toMatchObject({ joinedAt: savedAt, backfilledAt: savedAt });
    expect(links.get(added)).toMatchObject({ joinedAt: updatedAt, backfilledAt: null });
    expect((await freeQueriesOf(searchId)).map(query => query.text).sort()).toEqual([kept, kept, kept, added, added, added].sort());
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Search changed', workspaceId, searchId, change: 'replaced', found: true }));
  });

  it('keeps a search on its workspace’s own key, and moves it there when its plan now uses one', async () => {
    const updatedAt = nextNow();
    const savedAt = nextNow();
    const phrase = newPhrase();
    const [workspaceId, selfHosted] = [await newWorkspace(), await newWorkspace()];
    const searchId = await save(workspaceId, search({ phrases: [phrase] }), savedAt);
    expect((await queriesOf(searchId)).map(query => query.workspaceId)).toEqual([null]);
    await db.update(workspaces).set({ lifetimeAt: savedAt }).where(eq(workspaces.id, workspaceId));
    await saveOwnKey(workspaceId);
    expect(await update(workspaceId, searchId, search({ phrases: [phrase] }), updatedAt)).toBe(true);
    expect((await queriesOf(searchId)).map(query => query.workspaceId)).toEqual([workspaceId]);
    await saveOwnKey(selfHosted);
    const theirs = await saveSearch(db, captureLogs().logger, keysOf('self-hosted'), selfHosted, search({ phrases: [phrase] }), savedAt);
    expect(await updateSearch(db, captureLogs().logger, keysOf('self-hosted'), selfHosted, theirs, search({ phrases: [phrase], frequency: '1d' }), updatedAt)).toBe(true);
    expect((await queriesOf(theirs)).map(query => [query.workspaceId, query.frequency])).toEqual([[selfHosted, '1d']]);
  });

  it('starts a changed query from two days before where the one it replaces left off when that is before the look-back, at most 30 days back', async () => {
    const now = nextNow();
    const daysBefore = (days: number) => new Date(now.getTime() - days * DAY_MS);
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 100);
    const changes: [savedDaysAgo: number, change: Partial<NewSearch>, since: Date][] = [
      [6, { frequency: '1d', lookBack: '24h' }, daysBefore(8)],
      [4, { exclusions: [], lookBack: '7d' }, daysBefore(7)],
      [45, { routes: [{ provider: 'perplexity', sites: ['x'] }], lookBack: '24h' }, daysBefore(30)]
    ];
    for (const [savedDaysAgo, change, since] of changes) {
      const phrase = newPhrase();
      const searchId = await save(workspaceId, search({ phrases: [phrase], frequency: '7d' }), daysBefore(savedDaysAgo));
      const added = newPhrase();
      await update(workspaceId, searchId, search({ phrases: [phrase, added], frequency: '7d', ...change }), now);
      await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
      const byText = new Map((await queriesOf(searchId)).map(query => [query.text, query.id]));
      expect(await runsOf(byText.get(phrase)!)).toMatchObject([{ searchId, since, until: now }]);
      // A phrase that replaces none looks back as a new search does.
      expect(await runsOf(byText.get(added)!)).toMatchObject([{ searchId, since: change.lookBack === '7d' ? daysBefore(7) : daysBefore(1) }]);
    }
  });

  it('starts a query changed twice before its first run from two days before where the first one left off', async () => {
    const now = nextNow();
    const daysBefore = (days: number) => new Date(now.getTime() - days * DAY_MS);
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 100);
    const phrases = [newPhrase()];
    const weekly = search({ phrases, frequency: '7d' });
    const searchId = await save(workspaceId, weekly, daysBefore(6));
    await update(workspaceId, searchId, { ...weekly, frequency: '1d' }, daysBefore(1));
    await update(workspaceId, searchId, { ...weekly, frequency: '1h' }, now);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    expect(await runsOf((await queriesOf(searchId))[0]!.id)).toMatchObject([{ searchId, since: daysBefore(8), until: now }]);
  });

  it('leaves another search’s links to a query they shared', async () => {
    const updatedAt = nextNow();
    const now = nextNow();
    const phrase = newPhrase();
    const [mine, theirs] = [await newWorkspace(), await newWorkspace()];
    const [first, second] = [await save(mine, search({ phrases: [phrase] }), now), await save(theirs, search({ phrases: [phrase] }), now)];
    await update(mine, first, search(), updatedAt);
    expect((await linksOf(first)).has(phrase)).toBe(false);
    expect((await linksOf(second)).get(phrase)).toMatchObject({ joinedAt: now });
  });

  it('changes nothing when the search is another workspace’s, is gone, is not valid or needs a key that is not there', async () => {
    const updatedAt = nextNow();
    const workspaceId = await newWorkspace();
    const input = search({ minScore: 40 });
    const searchId = await save(workspaceId, input, nextNow());
    const before = [await searchesOf(db, captureLogs().logger, workspaceId), await linksOf(searchId)];
    const stranger = await newWorkspace();
    const logs = captureLogs();
    expect(await update(stranger, searchId, search(), updatedAt, logs)).toBe(false);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ msg: 'Search changed', workspaceId: stranger, searchId, found: false }));
    // Also in a workspace that has no key for what it asks.
    for (const owner of [workspaceId, await newWorkspace(updatedAt)]) expect(await update(owner, randomUUID(), search(), updatedAt)).toBe(false);
    await expect(update(workspaceId, searchId, search({ phrases: [] }), updatedAt)).rejects.toThrow(/phrases/);
    const refused = await update(workspaceId, searchId, search({ routes: [{ provider: 'tavily', sites: ['reddit'] }] }), updatedAt).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(NoProviderKey);
    expect(refused).toMatchObject({ workspaceId, providers: ['Tavily'] });
    expect([await searchesOf(db, captureLogs().logger, workspaceId), await linksOf(searchId)]).toEqual(before);
    expect(await searchesOf(db, captureLogs().logger, stranger)).toEqual([]);
  });
});

describe('moveSearches', () => {
  const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);
  const move = (on: Database, workspaceId: string, lifetimeAt: Date | null, now: Date) =>
    on.transaction(async tx => {
      await tx.update(workspaces).set({ lifetimeAt }).where(eq(workspaces.id, workspaceId));
      await moveSearches(tx, captureLogs().logger, workspaceId, lifetimeAt !== null, now);
    });
  const paidFor = async (input: NewSearch, now: Date) => {
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 100);
    await saveOwnKey(workspaceId);
    return { workspaceId, searchId: await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, input, now) };
  };
  const firstRunOf = async (searchId: string, now: Date) => {
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    return runsOf((await queriesOf(searchId))[0]!.id);
  };

  it('goes on from two days before where a search left off, or on xAI from there, at most 30 days back, looking back only when it had not yet', async () => {
    const now = nextNow();
    const cases = [
      { savedDaysAgo: 2, lookedBack: true, moves: [0], since: 4 },
      // Its look-back was queued and not made yet.
      { savedDaysAgo: 2, lookedBack: true, queued: true, moves: [0], since: 7 },
      { savedDaysAgo: 2, lookedBack: true, moves: [1, 0], since: 4 },
      { savedDaysAgo: 2, lookedBack: true, moves: [0], since: 2, routes: [{ provider: 'xai', sites: ['x'] }] satisfies NewSearch['routes'] },
      { savedDaysAgo: 45, lookedBack: true, moves: [0], since: 30 },
      { savedDaysAgo: 2, lookedBack: false, moves: [1, 0], since: 7 }
    ];
    for (const { savedDaysAgo, lookedBack, queued, moves, since, routes } of cases) {
      const savedAt = daysBefore(now, savedDaysAgo);
      const { workspaceId, searchId } = await paidFor(search({ lookBack: '7d', frequency: '7d', ...(routes && { routes }) }), savedAt);
      if (routes) await saveKey(workspaceId, 'xai', randomUUID());
      if (lookedBack) await db.update(searchQueries).set({ backfilledAt: savedAt }).where(eq(searchQueries.searchId, searchId));
      if (queued) await db.insert(queryRuns).values({ queryId: (await queriesOf(searchId))[0]!.id, searchId, since: daysBefore(savedAt, 7), until: savedAt, startedAt: savedAt });
      for (const [step, daysAgo] of moves.entries()) await move(db, workspaceId, step % 2 === 0 ? savedAt : null, daysBefore(now, daysAgo));
      expect(await firstRunOf(searchId, now)).toMatchObject([{ searchId, since: daysBefore(now, since), until: now }]);
    }
  });

  it('keeps every search’s queries, of those that share a phrase and of one that is paused, there and back', async () => {
    const now = nextNow();
    const [shared, own, other] = [newPhrase(), newPhrase(), newPhrase()];
    const { workspaceId, searchId } = await paidFor(search({ phrases: [shared, own] }), now);
    const save = (input: NewSearch) => saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, input, now);
    const [second, paused] = [await save(search({ phrases: [shared] })), await save(search({ phrases: [other] }))];
    await pauseSearch(db, captureLogs().logger, workspaceId, paused, { paused: true, now });
    for (const lifetimeAt of [now, null]) {
      await move(db, workspaceId, lifetimeAt, now);
      const asked = await Promise.all([searchId, second, paused].map(async id => (await queriesOf(id)).map(query => [query.text, query.workspaceId])));
      const owner = lifetimeAt && workspaceId;
      expect(asked).toEqual([[shared, own].sort().map(text => [text, owner]), [[shared, owner]], [[other, owner]]]);
      expect(await freeQueriesOf(searchId)).toHaveLength(6);
    }
  });

  it('has a save, an edit and a run wait for a change of plan that is on, and follow it', async () => {
    const now = nextNow();
    const input = search();
    const { workspaceId, searchId } = await paidFor(input, now);
    const [run] = await firstRunOf(searchId, now);
    const name = `plan-${randomUUID()}`;
    const [own, worker, observer] = [appConnection(name), appConnection(name), appConnection()];
    const before = standIn.received().length;
    try {
      let saving!: Promise<string>;
      let rest!: Promise<unknown>;
      await db.transaction(async tx => {
        await move(tx as Database, workspaceId, now, now);
        saving = saveSearch(own.db, captureLogs().logger, keysOf('hosted'), workspaceId, input, now);
        const editing = updateSearch(own.db, captureLogs().logger, keysOf('hosted'), workspaceId, searchId, { ...input, name: 'Changed' }, now);
        rest = Promise.all([saving, editing, runQuery(worker.db, runnerOf('hosted'), { runId: run!.id }, { job: jobOf(now), logger: captureLogs().logger, now, signal: new AbortController().signal })]);
        await expect.poll(() => sessionsWaitingForLock(observer.db, name, workspaces), { timeout: 5_000 }).toBe(3);
      });
      await rest;
      for (const id of [searchId, await saving]) expect((await queriesOf(id)).map(query => query.workspaceId)).toEqual([workspaceId]);
      expect(standIn.received()).toHaveLength(before);
      expect(await db.select().from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, RUN_HOLD)))).toEqual([]);
    } finally {
      await Promise.all([own.pool.end(), worker.pool.end(), observer.pool.end()]);
    }
  });
});

describe('pauseSearch and deleteSearch', () => {
  it('pause, resume and delete only the workspace’s own search, keeping what it found', async () => {
    const now = nextNow();
    const [workspaceId, stranger] = [await newWorkspace(), await newWorkspace()];
    const save = () => saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search(), now);
    const [searchId, other] = [await save(), await save()];
    const [find] = await db.insert(finds).values({ url: `https://example.com/${searchId}`, urlHash: randomBytes(32).toString('hex'), site: 'example.com', title: 'Need a pool' }).returning();
    await db.insert(workspaceFinds).values({ workspaceId, findId: find!.id, searchId });
    const paused = async () => new Map((await searchesOf(db, captureLogs().logger, workspaceId)).map(each => [each.id, each.pausedAt]));
    const { logger, lines } = captureLogs();
    expect(await pauseSearch(db, logger, stranger, searchId, { paused: true, now })).toBe(false);
    expect(await deleteSearch(db, logger, stranger, searchId)).toBe(false);
    expect(await paused()).toEqual(new Map([[searchId, null], [other, null]]));
    expect(await pauseSearch(db, logger, workspaceId, searchId, { paused: true, now })).toBe(true);
    expect(await paused()).toEqual(new Map([[searchId, now], [other, null]]));
    expect(await pauseSearch(db, logger, workspaceId, searchId, { paused: false, now })).toBe(true);
    expect(await paused()).toEqual(new Map([[searchId, null], [other, null]]));
    expect(await deleteSearch(db, logger, workspaceId, searchId)).toBe(true);
    expect(await deleteSearch(db, logger, workspaceId, searchId)).toBe(false);
    expect(await paused()).toEqual(new Map([[other, null]]));
    expect((await findsOf(workspaceId)).map(({ url, searchId: from }) => [url, from])).toEqual([[find!.url, null]]);
    expect(lines().map(line => [line.workspaceId, line.change, line.found])).toEqual([
      [stranger, 'paused', false],
      [stranger, 'deleted', false],
      [workspaceId, 'paused', true],
      [workspaceId, 'resumed', true],
      [workspaceId, 'deleted', true],
      [workspaceId, 'deleted', false]
    ]);
  });
});

describe('saving while the unused queries are deleted', () => {
  it('keeps a link made to an unused query just before a dispatch deletes those', async () => {
    const now = nextNow();
    const [phrase, workspaceId] = [newPhrase(), await newWorkspace()];
    const old = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search({ phrases: [phrase] }), now);
    const unused = [...(await queriesOf(old)), ...(await freeQueriesOf(old))].sort((a, b) => (a.hash < b.hash ? -1 : 1));
    await deleteSearch(db, captureLogs().logger, workspaceId, old);
    const name = `saving-${randomUUID()}`;
    const [own, holder, observer, dispatcher] = [appConnection(name), appConnection(), appConnection(), appConnection(`${name}-dispatch`)];
    let finish!: () => void;
    const finishing = new Promise<void>(resolve => (finish = resolve));
    try {
      let hold!: () => void;
      const held = new Promise<void>(resolve => (hold = resolve));
      // Holds up the save at its last query, once it has linked the others.
      const other = holder.db.transaction(async tx => {
        await tx.select().from(queries).where(eq(queries.id, unused.at(-1)!.id)).for('update');
        hold();
        await finishing;
      });
      await held;
      const saving = saveSearch(own.db, captureLogs().logger, keysOf('hosted'), workspaceId, search({ phrases: [phrase] }), now);
      await expect.poll(() => sessionsWaitingForLock(observer.db, name, queries), { timeout: 5_000 }).toBe(1);
      let dispatchDone = false;
      const dispatched = dispatchRuns(dispatcher.db, captureLogs().logger, keysOf('hosted'), now).finally(() => (dispatchDone = true));
      // By now it has deleted the unused queries, or waits for one of these.
      await expect.poll(async () => dispatchDone || (await sessionsWaitingForLock(observer.db, `${name}-dispatch`, queries)) === 1, { timeout: 5_000 }).toBe(true);
      finish();
      await other;
      const [searchId] = await Promise.all([saving, dispatched]);
      expect([...(await queriesOf(searchId)), ...(await freeQueriesOf(searchId))].map(query => query.hash).sort()).toEqual(unused.map(query => query.hash));
    } finally {
      finish();
      await Promise.all([own.pool.end(), holder.pool.end(), observer.pool.end(), dispatcher.pool.end()]);
    }
  });

  it('saves searches with the same phrases in any order at once', async () => {
    const now = nextNow();
    const phrases = Array.from({ length: 12 }, newPhrase);
    const saves = await Promise.all(Array.from({ length: 6 }, async (_, n) => saveSearch(db, captureLogs().logger, keysOf('hosted'), await newWorkspace(), search({ phrases: n % 2 === 0 ? phrases : phrases.toReversed() }), now)));
    for (const searchId of saves) expect(await queriesOf(searchId)).toHaveLength(12);
  });
});

describe('dispatchRuns', () => {
  it('queues each search link’s first run over its look-back, once, and each query’s run once it is due', async () => {
    const saved = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 100);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ lookBack: '3d' }), saved);
    const [query] = await queriesOf(searchId);
    const first = await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), saved);
    // Its Perplexity query's, Hacker News' and Mastodon's; Bluesky is read live.
    expect(first).toMatchObject({ backfills: 3, runs: 0 });
    const [backfill] = await runsOf(query!.id);
    expect(backfill).toMatchObject({ searchId, since: new Date(saved.getTime() - 3 * DAY_MS), until: saved, status: 'started', startedAt: saved });
    const [job] = await db.select().from(jobs).where(eq(jobs.dedupeKey, `${RUN_JOB}:${backfill!.id}`));
    expect(job).toMatchObject({ kind: RUN_JOB, payload: { runId: backfill!.id }, status: 'queued', maxAttempts: RUN_ATTEMPTS, runAt: saved });
    expect(await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), saved)).toMatchObject({ backfills: 0, runs: 0 });
    const due = query!.nextRunAt;
    const logs = captureLogs();
    // The free sources run every 15 minutes, so they are due on the hour too.
    expect(await dispatchRuns(db, logs.logger, keysOf('hosted'), due)).toMatchObject({ runs: 3, backfills: 0 });
    const scheduled = (await runsOf(query!.id))[1];
    expect(scheduled).toMatchObject({ searchId: null, since: new Date(saved.getTime() - 2 * DAY_MS), until: due, status: 'started' });
    expect((await db.select().from(queries).where(eq(queries.id, query!.id)))[0]).toMatchObject({ nextRunAt: nextSlot(due, '1h'), coveredUntil: saved });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Run queued', queryId: query!.id, runId: scheduled!.id }));
    // A query with its run still going waits for it, even once its next time comes.
    expect(await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), nextSlot(due, '1h'))).toMatchObject({ runs: 0 });
    expect(await runsOf(query!.id)).toHaveLength(2);
  });

  it('finds a post its engine lists only hours after it was written, once and at no more calls, but asks xAI, which reads X itself, for no more than the time since', async () => {
    const saved = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 100);
    const searchId = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search({ routes: [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'xai', sites: ['x'] }] }), saved);
    await db.update(searchQueries).set({ backfilledAt: saved }).where(eq(searchQueries.searchId, searchId));
    const [engine, x] = await queriesOf(searchId);
    const hourAfter = (hours: number) => new Date(engine!.nextRunAt.getTime() + hours * HOUR_MS);
    const [late, old] = [`https://www.reddit.com/r/localseo/comments/${randomWord()}`, `https://www.reddit.com/r/localseo/comments/${randomWord()}`];
    const listed = (url: string, at: Date) => ({ title: 'Looking for SEO services', url, snippet: 'My budget is $300 a month.', date: at.toISOString() });
    const runAt = async (hours: number, results: unknown[]) => {
      await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), hourAfter(hours));
      standIn.answer(pathOf('perplexity'), { body: { id: 'r1', results } });
      const run = (await runsOf(engine!.id)).at(-1)!;
      return runOnce(runnerOf('hosted'), run.id, hourAfter(hours));
    };
    await runAt(0, []);
    expect((await runsOf(x!.id))[0]).toMatchObject({ since: saved });
    // The first empty run made the search wait two hours.
    const both = [listed(late, hourAfter(-5)), listed(old, hourAfter(-60))];
    expect(await runAt(2, both)).toMatchObject({ status: 'done', calls: 1, finds: 1 });
    expect((await findsOf(workspaceId)).map(find => find.url)).toEqual([late]);
    const scored = claude.received().length;
    expect(await runAt(3, both)).toMatchObject({ status: 'done', calls: 1 });
    expect(claude.received()).toHaveLength(scored);
    expect(await findsOf(workspaceId)).toHaveLength(1);
  });

  it('looks in each of a search’s subreddits in a call of its own, takes its credits, and suggests the one a good post turned up in', async () => {
    const saved = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 100);
    const phrase = newPhrase();
    const searchId = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search({ phrases: [phrase], subreddits: ['seo', 'localseo'], routes: [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'xai', sites: ['x'] }] }), saved);
    const [query] = await queriesOf(searchId);
    expect(query!.subreddits).toEqual(['localseo', 'seo']);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), saved);
    const [url, answer] = [`https://www.reddit.com/r/localseo/comments/${randomWord()}`, `https://www.reddit.com/r/smallbusiness/comments/${randomWord()}`];
    for (const each of [[], [url], [answer]]) standIn.answer(pathOf('perplexity'), perplexityAnswer(...each));
    const before = standIn.received().length;
    expect(await runOnce(runnerOf('hosted'), (await runsOf(query!.id))[0]!.id, saved)).toMatchObject({ status: 'done', calls: 3, finds: 2 });
    expect(standIn.received().slice(before).map(call => (JSON.parse(call.body) as { query: string }).query)).toEqual([phrase, `localseo ${phrase}`, `seo ${phrase}`]);
    expect(await creditBalance(db, workspaceId)).toBe(97);
    expect((await suggestedSubreddits(db, captureLogs().logger, workspaceId)).get(searchId)).toEqual([{ name: 'smallbusiness', finds: 1 }]);
  });

  it('runs nothing for a paused search, and moves a query no workspace can take to its next time without a run', async () => {
    const now = nextNow();
    const broke = await newWorkspace();
    const pausedSearch = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, await newWorkspace(), search(), now);
    await db.update(searches).set({ pausedAt: now }).where(eq(searches.id, pausedSearch));
    const brokeSearch = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, broke, search(), now);
    const [paused] = await queriesOf(pausedSearch);
    const [unpaid] = await queriesOf(brokeSearch);
    const logs = captureLogs();
    const dueAt = unpaid!.nextRunAt;
    await jobHandlers(db, runnerOf('hosted'), NO_EMAILS, null)[DISPATCH_JOB]!({}, { job: jobOf(dueAt), logger: logs.logger, now: dueAt, signal: new AbortController().signal });
    expect(await runsOf(paused!.id)).toEqual([]);
    // Its first run waits until the workspace has credits.
    expect(await runsOf(unpaid!.id)).toEqual([]);
    expect((await db.select().from(searchQueries).where(and(eq(searchQueries.searchId, brokeSearch), eq(searchQueries.queryId, unpaid!.id))))[0]!.backfilledAt).toBeNull();
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'First run waits: the search cannot take it yet', searchId: brokeSearch }));
    for (const query of [paused!, unpaid!]) expect((await db.select().from(queries).where(eq(queries.id, query.id)))[0]).toMatchObject({ nextRunAt: nextSlot(query.nextRunAt, '1h'), coveredUntil: now });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Run left out a workspace: not enough credits', queryId: unpaid!.id, workspaceId: broke, balance: 0, least: 1 }));
  });

  it('looks no more than 30 days back for late posts either', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 100);
    const searchId = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search(), new Date(now.getTime() - 29 * DAY_MS));
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.searchId, searchId));
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    expect(await runsOf((await queriesOf(searchId))[0]!.id)).toMatchObject([{ since: new Date(now.getTime() - 30 * DAY_MS) }]);
  });

  it('picks up at most 30 days back, and marks failed a run whose job failed on every attempt, so its query runs again', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 100);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), new Date(now.getTime() - 60 * DAY_MS));
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.searchId, searchId));
    const [query] = await queriesOf(searchId);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const [run] = await runsOf(query!.id);
    expect(run).toMatchObject({ since: new Date(now.getTime() - 30 * DAY_MS), until: now });
    await db.update(jobs).set({ status: 'failed', finishedAt: now, lastError: 'Perplexity answered 503' }).where(eq(jobs.dedupeKey, `${RUN_JOB}:${run!.id}`));
    const later = new Date(now.getTime() + HOUR_MS);
    const logs = captureLogs();
    expect(await dispatchRuns(db, logs.logger, keysOf('hosted'), later)).toMatchObject({ lost: 1, runs: 1 });
    const [lost, again] = await runsOf(query!.id);
    expect(lost).toMatchObject({ id: run!.id, status: 'failed', error: 'Perplexity answered 503', finishedAt: later });
    expect(again).toMatchObject({ status: 'started', since: new Date(later.getTime() - 30 * DAY_MS), until: later });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Run failed: its job ended without finishing it', runId: run!.id, queryId: query!.id, error: 'Perplexity answered 503' }));
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Run picks up only 30 days back: the span before was never searched', queryId: query!.id }));
    // A run whose job is gone altogether is marked failed the same way.
    await db.delete(jobs).where(eq(jobs.dedupeKey, `${RUN_JOB}:${again!.id}`));
    const last = new Date(later.getTime() + HOUR_MS);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), last);
    expect((await runsOf(query!.id))[1]).toMatchObject({ id: again!.id, status: 'failed', error: 'its job ended without finishing it' });
  });
  it('queues a first run again a run apart after it failed for good, giving back the credits it set aside', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 10);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ lookBack: '3d' }), now);
    const [query] = await queriesOf(searchId);
    const since = new Date(now.getTime() - 3 * DAY_MS);
    const backfilledAt = async () => (await db.select().from(searchQueries).where(and(eq(searchQueries.searchId, searchId), eq(searchQueries.queryId, query!.id))))[0]!.backfilledAt;
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const [first] = await runsOf(query!.id);
    standIn.answer(pathOf('perplexity'), { status: 503, body: { error: 'busy' } });
    await expect(runQuery(db, runnerOf('hosted'), { runId: first!.id }, { job: jobOf(now, RUN_ATTEMPTS), logger: captureLogs().logger, now, signal: new AbortController().signal })).rejects.toThrow(/503/);
    expect(await backfilledAt()).toBeNull();
    const soon = new Date(now.getTime() + 30 * 60_000);
    const logs = captureLogs();
    expect(await dispatchRuns(db, logs.logger, keysOf('hosted'), soon)).toMatchObject({ backfills: 0 });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'First run waits: it failed less than a run apart ago', searchId }));
    const later = new Date(now.getTime() + HOUR_MS);
    expect(await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), later)).toMatchObject({ backfills: 1 });
    const second = (await runsOf(query!.id)).find(run => run.searchId === searchId && run.id !== first!.id);
    expect(second).toMatchObject({ since, until: later, status: 'started' });
    // An attempt that set credits aside and then was lost, as when its worker stopped, gives them back too.
    await db.insert(creditEntries).values({ workspaceId, amount: -1, reason: RUN_HOLD, runId: second!.id, createdAt: later });
    await db.delete(jobs).where(eq(jobs.dedupeKey, `${RUN_JOB}:${second!.id}`));
    const lost = new Date(later.getTime() + HOUR_MS);
    expect(await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), lost)).toMatchObject({ lost: 1, backfills: 0 });
    expect(await backfilledAt()).toBeNull();
    expect(await creditBalance(db, workspaceId)).toBe(10);
    expect(await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), new Date(lost.getTime() + HOUR_MS))).toMatchObject({ backfills: 1 });
  });
});

describe('runQuery', () => {
  it('stores each find once, gives it to every workspace on the query, charges each its credits and counts its usage', async () => {
    const saved = nextNow();
    const [first, second] = [await newWorkspace(), await newWorkspace()];
    await grant(first, 10);
    await grant(second, 10);
    const phrases = [newPhrase()];
    const firstSearch = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, first, search({ phrases }), saved);
    const secondSearch = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, second, search({ phrases }), saved);
    await db.update(searchQueries).set({ backfilledAt: saved }).where(eq(searchQueries.queryId, (await queriesOf(firstSearch))[0]!.id));
    const [query] = await queriesOf(firstSearch);
    const due = query!.nextRunAt;
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
    const [queued] = await runsOf(query!.id);
    const expired = 'https://www.reddit.com/r/pools/comments/gone/';
    await db.insert(expiredFinds).values({ urlHash: findLink(expired).urlHash, expiredAt: saved }).onConflictDoNothing();
    standIn.answer(pathOf('perplexity'), perplexityAnswer('https://www.reddit.com/r/pools/comments/a1/?utm_source=share#c', expired, `https://www.reddit.com/r/pools/comments/z${randomUUID()}/`, 'https://reddit.com/r/pools/comments/a1'));
    const before = standIn.received().length;
    const ran = new Date(due.getTime() + 60_000);
    const logs = captureLogs();
    const run = await runOnce(runnerOf('hosted'), queued!.id, ran, logs);
    const [sent] = standIn.received().slice(before);
    expect(sent?.headers.authorization).toBe('Bearer pplx-app');
    expect(run).toMatchObject({ status: 'done', calls: 1, postsFetched: 0, finds: 2, until: ran, finishedAt: ran, error: null });
    for (const [workspaceId, searchId] of [
      [first, firstSearch],
      [second, secondSearch]
    ] as const) {
      const given = await findsOf(workspaceId);
      expect(given).toHaveLength(2);
      expect(given[0]).toEqual({ url: 'https://www.reddit.com/r/pools/comments/a1/', title: 'Need a pool builder', snippet: null, site: 'reddit', searchId });
      expect(await creditBalance(db, workspaceId)).toBe(9);
      expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toEqual([{ workspaceId, day: ran.toISOString().slice(0, 10), provider: 'perplexity', calls: 1, postsFetched: 0, credits: 1 }]);
      expect(await usedBy(searchId)).toEqual([{ searchId, day: ran.toISOString().slice(0, 10), calls: 1, postsFetched: 0, credits: 1 }]);
    }
    expect(await db.select().from(finds).where(eq(finds.urlHash, findLink(expired).urlHash))).toEqual([]);
    expect((await db.select().from(queries).where(eq(queries.id, query!.id)))[0]!.coveredUntil).toEqual(ran);
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Run finished', runId: queued!.id, recipients: 2, calls: 1, credits: 1, finds: 2, expired: 1, given: 4 });
    // Made again, as a job whose lease was lost is, the run is left as it ended.
    const again = captureLogs();
    expect(await runOnce(runnerOf('hosted'), queued!.id, ran, again)).toEqual(run);
    expect(standIn.received()).toHaveLength(before + 1);
    expect(again.lines()).toEqual([expect.objectContaining({ level: 20, msg: 'Run not made again: it already ended', status: 'done' })]);
  });

  it('charges xAI by the X posts it read, adds a day’s runs together, and leaves the query’s coverage to its scheduled runs', async () => {
    // An X post's date is in its id, which reaches only so far ahead, so this test runs on today's dates and deletes
    // its workspace after, so no later test's dispatch reaches its query.
    const saved = new Date('2026-12-21T12:00:00.000Z');
    const workspaceId = await newWorkspace();
    let queryIds: string[] = [];
    try {
      await grant(workspaceId, 100);
      const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ routes: [{ provider: 'xai', sites: ['x'] }] }), saved);
      const [query] = await queriesOf(searchId);
      queryIds = [query!, ...(await freeQueriesOf(searchId))].map(each => each.id);
      await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), saved);
      const [backfill] = await runsOf(query!.id);
      const post = `https://x.com/i/status/${(BigInt(saved.getTime() - HOUR_MS) - 1_288_834_974_657n) << 22n}`;
      const text = `Wants a pool builder [[1]](${post})`;
      const xaiAnswer = (posts: number) => ({
        body: {
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text, annotations: [{ type: 'url_citation', url: post, start_index: 21, end_index: text.length }] }] }],
          usage: { server_side_tool_usage_details: { x_search_calls: 1, x_posts_fetched: posts } }
        }
      });
      standIn.answer(pathOf('xai'), xaiAnswer(9));
      await runOnce(runnerOf('hosted'), backfill!.id, saved);
      expect((await db.select().from(queries).where(eq(queries.id, query!.id)))[0]!.coveredUntil).toEqual(saved);
      const due = query!.nextRunAt;
      await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
      const scheduled = (await runsOf(query!.id))[1]!;
      standIn.answer(pathOf('xai'), xaiAnswer(4));
      await runOnce(runnerOf('hosted'), scheduled.id, due);
      expect(await creditBalance(db, workspaceId)).toBe(100 - 45 - 20);
      expect(await db.select().from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.runId, scheduled.id)))).toEqual([expect.objectContaining({ amount: -20, reason: 'search run' })]);
      expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toEqual([{ workspaceId, day: '2026-12-21', provider: 'xai', calls: 2, postsFetched: 13, credits: 65 }]);
      expect(await usedBy(searchId)).toEqual([{ searchId, day: '2026-12-21', calls: 2, postsFetched: 13, credits: 65 }]);
      expect(await findsOf(workspaceId)).toEqual([{ url: post, title: null, snippet: null, site: 'x', searchId }]);
    } finally {
      await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    }
    // Its queries, on the app's keys, outlive the workspace until the next dispatch finds no search on them. Other test
    // files leave unused queries behind too, so the count may be higher.
    expect(queryIds).toHaveLength(4);
    expect(await db.$count(queries, inArray(queries.id, queryIds))).toBe(4);
    expect((await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), saved)).unused).toBeGreaterThanOrEqual(4);
    expect(await db.$count(queries, inArray(queries.id, queryIds))).toBe(0);
  });

  it('runs a lifetime workspace’s query on its own key and a self-hosted one’s on the saved key, charging neither', async () => {
    for (const mode of ['hosted', 'self-hosted'] as const) {
      const now = nextNow();
      const workspaceId = await newWorkspace(mode === 'hosted' ? now : null);
      const apiKey = randomUUID();
      await saveOwnKey(workspaceId, 'perplexity', apiKey);
      const searchId = await saveSearch(db, captureLogs().logger, runnerOf(mode).keys, workspaceId, search(), now);
      const [query] = await queriesOf(searchId);
      await dispatchRuns(db, captureLogs().logger, keysOf(mode), now);
      const [backfill] = await runsOf(query!.id);
      standIn.answer(pathOf('perplexity'), perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`));
      const before = standIn.received().length;
      expect(await runOnce(runnerOf(mode), backfill!.id, now)).toMatchObject({ status: 'done', calls: 1 });
      expect(standIn.received()[before]?.headers.authorization).toBe(`Bearer ${apiKey}`);
      expect(await findsOf(workspaceId)).toHaveLength(1);
      expect(await db.select().from(creditEntries).where(eq(creditEntries.workspaceId, workspaceId))).toEqual([]);
      expect(await db.select({ calls: usageDays.calls, credits: usageDays.credits }).from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toEqual([{ calls: 1, credits: 0 }]);
    }
  });

  it('has the searches of a workspace on its own keys wait for the key of their provider', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace(now);
    await saveOwnKey(workspaceId);
    const searchId = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search(), now);
    const [query] = await queriesOf(searchId);
    await removeProviderKey(db, captureLogs().logger, workspaceId, 'perplexity');
    const logs = captureLogs();
    await dispatchRuns(db, logs.logger, keysOf('hosted'), now);
    expect(await runsOf(query!.id)).toEqual([]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, workspaceId, provider: 'perplexity', queryId: query!.id }));
    await saveOwnKey(workspaceId);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    expect(await runsOf(query!.id)).toMatchObject([{ searchId, status: 'started' }]);
  });

  it('gives nothing to a workspace that ran out of credits, and skips a run no workspace can take', async () => {
    const saved = nextNow();
    const [paying, broke] = [await newWorkspace(), await newWorkspace()];
    await grant(paying, 5);
    await grant(broke, 1);
    const phrases = [newPhrase()];
    const payingSearch = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, paying, search({ phrases }), saved);
    await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, broke, search({ phrases }), saved);
    const [query] = await queriesOf(payingSearch);
    await db.update(searchQueries).set({ backfilledAt: saved }).where(eq(searchQueries.queryId, query!.id));
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), query!.nextRunAt);
    const [run] = await runsOf(query!.id);
    await grant(broke, -1);
    standIn.answer(pathOf('perplexity'), perplexityAnswer(`https://www.reddit.com/r/decks/comments/${randomUUID()}/`));
    await runOnce(runnerOf('hosted'), run!.id, query!.nextRunAt);
    expect(await findsOf(paying)).toHaveLength(1);
    expect(await findsOf(broke)).toEqual([]);
    expect([await creditBalance(db, paying), await creditBalance(db, broke)]).toEqual([4, 0]);

    const later = nextSlot(query!.nextRunAt, '1h');
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), later);
    const next = (await runsOf(query!.id))[1]!;
    await db.update(searches).set({ pausedAt: later }).where(eq(searches.id, payingSearch));
    const before = standIn.received().length;
    const logs = captureLogs();
    expect(await runOnce(runnerOf('hosted'), next.id, later, logs)).toMatchObject({ status: 'skipped', finishedAt: later, calls: null });
    expect(standIn.received()).toHaveLength(before);
    expect((await db.select().from(queries).where(eq(queries.id, query!.id)))[0]!.coveredUntil).toEqual(query!.nextRunAt);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Run skipped: no search on the query can take it', runId: next.id }));
  });

  it('leaves a failed run going for the queue to retry, marks it failed on its last attempt, and charges nothing', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 10);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), now);
    const [query] = await queriesOf(searchId);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const [run] = await runsOf(query!.id);
    const attempt = async (number: number, logs = captureLogs()) => {
      standIn.answer(pathOf('perplexity'), { status: 503, body: { error: 'busy' } });
      await expect(runQuery(db, runnerOf('hosted'), { runId: run!.id }, { job: jobOf(now, number), logger: logs.logger, now, signal: new AbortController().signal })).rejects.toThrow(/503/);
      return logs;
    };
    const firstLogs = await attempt(1);
    expect((await runsOf(query!.id))[0]).toMatchObject({ status: 'started', error: null, finishedAt: null });
    expect(firstLogs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Run failed', runId: run!.id, attempt: 1, last: false }));
    expect(await creditBalance(db, workspaceId)).toBe(10);
    await attempt(RUN_ATTEMPTS);
    expect((await runsOf(query!.id))[0]).toMatchObject({ status: 'failed', finishedAt: now, error: expect.stringMatching(/503/) });
    expect(await creditBalance(db, workspaceId)).toBe(10);
    expect(await findsOf(workspaceId)).toEqual([]);
  });

  it('refuses a payload that is not a run, and does nothing for a run whose query was deleted', async () => {
    const now = nextNow();
    const context = { job: jobOf(now), logger: captureLogs().logger, now, signal: new AbortController().signal };
    await expect(runQuery(db, runnerOf('hosted'), { runId: 'nope' }, context)).rejects.toThrow(`${RUN_JOB} payload is invalid`);
    const logs = captureLogs();
    const runId = randomUUID();
    await runQuery(db, runnerOf('hosted'), { runId }, { ...context, logger: logs.logger });
    expect(logs.lines()).toEqual([expect.objectContaining({ level: 30, msg: 'Run not made: it was deleted with its query or search', runId })]);
  });
});

describe('shared queries', () => {
  it('gives a first run only to its own search, and charges a workspace once for a run however many of its searches share it', async () => {
    const saved = nextNow();
    const [early, late] = [await newWorkspace(), await newWorkspace()];
    await grant(early, 10);
    await grant(late, 10);
    const phrase = newPhrase();
    const earlySearch = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, early, search({ phrases: [phrase, phrase.toUpperCase()] }), saved);
    const [query] = await queriesOf(earlySearch);
    expect(await queriesOf(earlySearch)).toHaveLength(1);
    await db.update(searchQueries).set({ backfilledAt: saved }).where(eq(searchQueries.searchId, earlySearch));
    const joined = new Date(saved.getTime() + 60_000);
    const lateSearch = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, late, search({ phrases: [phrase] }), joined);
    const twin = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, late, search({ phrases: [phrase] }), new Date(joined.getTime() + 1));
    await db.update(searchQueries).set({ backfilledAt: joined }).where(eq(searchQueries.searchId, twin));
    // Joining a query leaves its times as they were.
    expect((await db.select().from(queries).where(eq(queries.id, query!.id)))[0]).toEqual(query);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), joined);
    const [first] = await runsOf(query!.id);
    expect(first).toMatchObject({ searchId: lateSearch });
    standIn.answer(pathOf('perplexity'), perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`));
    await runOnce(runnerOf('hosted'), first!.id, joined);
    expect([await creditBalance(db, early), await creditBalance(db, late)]).toEqual([10, 9]);
    expect(await findsOf(early)).toEqual([]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, early))).toEqual([]);

    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), query!.nextRunAt);
    const scheduled = (await runsOf(query!.id)).find(run => run.searchId === null)!;
    const url = `https://www.reddit.com/r/pools/comments/${randomUUID()}/`;
    standIn.answer(pathOf('perplexity'), perplexityAnswer(url));
    await runOnce(runnerOf('hosted'), scheduled.id, query!.nextRunAt);
    expect([await creditBalance(db, early), await creditBalance(db, late)]).toEqual([9, 8]);
    expect((await findsOf(late)).filter(find => find.url === url)).toEqual([expect.objectContaining({ searchId: lateSearch })]);
    expect(await db.select({ calls: usageDays.calls }).from(usageDays).where(eq(usageDays.workspaceId, late))).toEqual([{ calls: 2 }]);
    // What the workspace's searches share counts on the first of them alone.
    expect([await usedBy(earlySearch), await usedBy(lateSearch), await usedBy(twin)]).toMatchObject([[{ calls: 1, credits: 1 }], [{ calls: 2, credits: 2 }], []]);

    // Only its own first run counts on the other one.
    const later = new Date(query!.nextRunAt.getTime() + 1);
    await db.update(searchQueries).set({ backfilledAt: null }).where(eq(searchQueries.searchId, twin));
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), later);
    const own = (await runsOf(query!.id)).find(run => run.searchId === twin)!;
    standIn.answer(pathOf('perplexity'), perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`));
    await runOnce(runnerOf('hosted'), own.id, later);
    expect([await usedBy(lateSearch), await usedBy(twin)]).toMatchObject([[{ calls: 2, credits: 2 }], [{ calls: 1, credits: 1 }]]);
  });

  it('charges a DataForSEO run more for its call to a site than for its call to the open web', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 20);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ routes: [{ provider: 'dataforseo', sites: ['reddit', 'web'] }] }), now);
    const [query] = await queriesOf(searchId);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const [run] = await runsOf(query!.id);
    const ok = { status_code: 20000, status_message: 'Ok.' };
    for (const _call of ['reddit', 'web']) standIn.answer(pathOf('dataforseo'), { body: { ...ok, tasks: [{ ...ok, result: [{ items: [] }] }] } });
    expect(await runOnce(runnerOf('hosted'), run!.id, now)).toMatchObject({ status: 'done' });
    expect(await creditBalance(db, workspaceId)).toBe(20 - 12 - 4);
    expect(await usedBy(searchId)).toMatchObject([{ calls: 2, credits: 16 }]);
  });

  it.each([
    // Perplexity takes a call for each of the eleven platforms. Brave takes one for each of their 16 domains, and one for the open web, at 5 credits each.
    { provider: 'perplexity' as const, body: { results: [] }, calls: 11, credits: 11 },
    { provider: 'brave' as const, body: { type: 'search' }, calls: 17, credits: 85 }
  ])('sets aside, charges and counts for a run on every platform what the builder estimated: $credits credits on $provider', async ({ provider, body, calls, credits }) => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, credits);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ routes: [{ provider, sites: SITE_IDS }], frequency: '1d' }), now);
    const [saved] = await searchesOf(db, captureLogs().logger, workspaceId);
    expect(creditsOf([saved!]).credits).toBe(30 * credits);
    const [query] = await queriesOf(searchId);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const [queued] = await runsOf(query!.id);
    const before = standIn.received().length;
    for (let call = 0; call < calls; call += 1) standIn.answer(pathOf(provider), { body });
    expect(await runOnce(runnerOf('hosted'), queued!.id, now)).toMatchObject({ status: 'done' });
    expect(standIn.received().slice(before)).toHaveLength(calls);
    expect(await creditBalance(db, workspaceId)).toBe(0);
    expect(await usedBy(searchId)).toMatchObject([{ calls, credits }]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toMatchObject([{ calls, credits }]);
  });

  it('makes a run for a workspace that holds exactly its fewest credits, and not for one a credit short', async () => {
    const now = nextNow();
    const [enough, short] = [await newWorkspace(), await newWorkspace()];
    // Brave searches one site a call, and job boards are five sites: five calls at 5 credits each.
    await grant(enough, 25);
    await grant(short, 24);
    const phrases = [newPhrase()];
    const route = { provider: 'brave' as const, sites: ['jobBoards' as const] };
    const enoughSearch = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, enough, search({ phrases, routes: [route] }), now);
    await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, short, search({ phrases, routes: [route] }), now);
    const [query] = await queriesOf(enoughSearch);
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.queryId, query!.id));
    const logs = captureLogs();
    await dispatchRuns(db, logs.logger, keysOf('hosted'), query!.nextRunAt);
    expect(await runsOf(query!.id)).toHaveLength(1);
    const leftOut = logs.lines().filter(line => line.msg === 'Run left out a workspace: not enough credits' && line.queryId === query!.id);
    expect(leftOut).toEqual([expect.objectContaining({ workspaceId: short, balance: 24, least: 25 })]);
  });

  it('leaves out of a query on the app’s keys a workspace whose plan now uses its own key, and lets its first run wait', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 10);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), now);
    const [query] = await queriesOf(searchId);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const [first] = await runsOf(query!.id);
    await db.update(workspaces).set({ lifetimeAt: now }).where(eq(workspaces.id, workspaceId));
    const before = standIn.received().length;
    const logs = captureLogs();
    expect(await runOnce(runnerOf('hosted'), first!.id, now, logs)).toMatchObject({ status: 'skipped' });
    expect(standIn.received()).toHaveLength(before);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Run left out a workspace: its plan uses its own key, so its search must be saved again to run on it', workspaceId, searchId }));
    expect((await db.select().from(searchQueries).where(and(eq(searchQueries.searchId, searchId), eq(searchQueries.queryId, query!.id))))[0]!.backfilledAt).toBeNull();
  });

  it('does not run a query that has covered up to now, and never moves its coverage back', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 10);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), now);
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.searchId, searchId));
    const [query] = await queriesOf(searchId);
    const due = query!.nextRunAt;
    await db.update(queries).set({ coveredUntil: due }).where(eq(queries.id, query!.id));
    const logs = captureLogs();
    await dispatchRuns(db, logs.logger, keysOf('hosted'), due);
    expect(await runsOf(query!.id)).toEqual([]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Run skipped: the query has covered up to now', queryId: query!.id }));
    const next = nextSlot(due, '1h');
    await db.update(queries).set({ coveredUntil: new Date(next.getTime() - 1) }).where(eq(queries.id, query!.id));
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), next);
    const [run] = await runsOf(query!.id);
    const ahead = new Date(next.getTime() + DAY_MS);
    await db.update(queries).set({ coveredUntil: ahead }).where(eq(queries.id, query!.id));
    standIn.answer(pathOf('perplexity'), perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`));
    await runOnce(runnerOf('hosted'), run!.id, next);
    expect((await db.select().from(queries).where(eq(queries.id, query!.id)))[0]!.coveredUntil).toEqual(ahead);
  });

  it('stores nothing and charges nothing for a run that ended while its provider was called', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 10);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), now);
    const [query] = await queriesOf(searchId);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const [run] = await runsOf(query!.id);
    standIn.answer(pathOf('perplexity'), { ...perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`), delayMs: 300 });
    const logs = captureLogs();
    const before = standIn.received().length;
    const running = runOnce(runnerOf('hosted'), run!.id, now, logs);
    // The run ends once its call has reached the provider, which answers only after its delay.
    await expect.poll(() => standIn.received().length, { interval: 5, timeout: 2_000 }).toBeGreaterThan(before);
    await db.update(queryRuns).set({ status: 'failed', error: 'test', finishedAt: now }).where(eq(queryRuns.id, run!.id));
    expect(await running).toMatchObject({ status: 'failed', error: 'test' });
    expect(await creditBalance(db, workspaceId)).toBe(10);
    expect(await findsOf(workspaceId)).toEqual([]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Run results not stored: the run ended while its finds were fetched and scored', runId: run!.id, status: 'failed' }));
  });

  it('sets a run’s credits aside before calling, so runs made at once cannot take a workspace below zero', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 1);
    const [one, two] = [await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), now), await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), now)];
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.searchId, one));
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.searchId, two));
    const [[oneQuery], [twoQuery]] = [await queriesOf(one), await queriesOf(two)];
    const due = oneQuery!.nextRunAt;
    // Each search's Perplexity, Hacker News and Mastodon queries.
    expect(await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due)).toMatchObject({ runs: 6 });
    const [[oneRun], [twoRun]] = [await runsOf(oneQuery!.id), await runsOf(twoQuery!.id)];
    // An attempt lost after setting credits aside leaves them set aside until the run is tried again.
    await db.insert(creditEntries).values({ workspaceId, amount: -1, reason: RUN_HOLD, runId: oneRun!.id, createdAt: due });
    standIn.answer(pathOf('perplexity'), { ...perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`), delayMs: 300 });
    const before = standIn.received().length;
    const running = runOnce(runnerOf('hosted'), oneRun!.id, due);
    await expect.poll(() => standIn.received().length, { interval: 5, timeout: 2_000 }).toBeGreaterThan(before);
    expect(await creditBalance(db, workspaceId)).toBe(0);
    const logs = captureLogs();
    expect(await runOnce(runnerOf('hosted'), twoRun!.id, due, logs)).toMatchObject({ status: 'skipped' });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Run left out a workspace: not enough credits', workspaceId, balance: 0, least: 1 }));
    expect(await running).toMatchObject({ status: 'done', finds: 1 });
    expect(await creditBalance(db, workspaceId)).toBe(0);
    expect(await db.select({ amount: creditEntries.amount, reason: creditEntries.reason }).from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.runId, oneRun!.id)))).toEqual([{ amount: -1, reason: 'search run' }]);
  });

  it('gives back the credits set aside for a run whose search is deleted, or edited to ask something else, while it calls', async () => {
    const now = nextNow();
    const endings: ((workspaceId: string, searchId: string) => Promise<unknown>)[] = [
      (workspaceId, searchId) => deleteSearch(db, captureLogs().logger, workspaceId, searchId),
      (workspaceId, searchId) => updateSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, searchId, search(), now)
    ];
    for (const end of endings) {
      const workspaceId = await newWorkspace();
      await grant(workspaceId, 5);
      const searchId = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search(), now);
      const [query] = await queriesOf(searchId);
      const [other] = await queriesOf(await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search(), now));
      await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
      // Another run of the workspace still calls, and keeps what it set aside.
      const [otherRun] = await runsOf(other!.id);
      await db.insert(creditEntries).values({ workspaceId, amount: -1, reason: RUN_HOLD, runId: otherRun!.id });
      const [run] = await runsOf(query!.id);
      standIn.answer(pathOf('perplexity'), { ...perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`), delayMs: 400 });
      const before = standIn.received().length;
      const running = runOnce(runnerOf('hosted'), run!.id, now);
      await expect.poll(() => standIn.received().length, { interval: 5, timeout: 2_000 }).toBeGreaterThan(before);
      expect(await creditBalance(db, workspaceId)).toBe(3);
      await end(workspaceId, searchId);
      const logs = captureLogs();
      await dispatchRuns(db, logs.logger, keysOf('hosted'), now);
      await running;
      expect(await creditBalance(db, workspaceId)).toBe(4);
      expect(await runOnce(runnerOf('hosted'), run!.id, now)).toBeUndefined();
      expect(await findsOf(workspaceId)).toEqual([]);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Credits given back: their runs were deleted with their query or search', workspaces: [workspaceId] }));
    }
  });

  it('gives every workspace on a shared run its finds, scored, when one of its searches is deleted while it calls or scores', async () => {
    const stages: [stage: 'provider' | 'claude', waitFor: () => SearchStandIn][] = [
      ['provider', () => standIn],
      ['claude', () => claude]
    ];
    for (const [stage, waitFor] of stages) {
      const now = nextNow();
      const [leaving, staying] = [await newWorkspace(), await newWorkspace()];
      const asked = { offer: `Pools ${randomWord()}`, examples: [{ title: null, summary: 'Wants a pool', relevant: true }] };
      const shared = search(asked);
      const searchIds: string[] = [];
      for (const workspaceId of [leaving, staying]) {
        await grant(workspaceId, 5);
        searchIds.push(await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, shared, new Date(now.getTime() - HOUR_MS)));
      }
      const [query] = await queriesOf(searchIds[0]!);
      const [run] = await db.insert(queryRuns).values({ queryId: query!.id, searchId: null, since: new Date(now.getTime() - HOUR_MS), until: now, startedAt: now }).returning();
      const url = `https://www.reddit.com/r/pools/comments/${randomUUID()}/`;
      standIn.answer(pathOf('perplexity'), { ...perplexityAnswer(url), delayMs: stage === 'provider' ? 400 : 0 });
      claude.answer(MESSAGES_PATH, { ...claudeAnswer(PLAIN_SCORE), delayMs: stage === 'claude' ? 400 : 0 });
      const before = waitFor().received().length;
      const logs = captureLogs();
      const running = runOnce(runnerOf('hosted'), run!.id, now, logs);
      await expect.poll(() => waitFor().received().length, { interval: 5, timeout: 2_000 }).toBeGreaterThan(before);
      expect(await deleteSearch(db, captureLogs().logger, leaving, searchIds[0]!)).toBe(true);
      expect(await running).toMatchObject({ status: 'done', finds: 1 });
      expect(claude.received().slice(-2).map(request => claudeRequest(request).context)).toEqual([expect.objectContaining(asked), expect.objectContaining(asked)]);
      expect(await findsOf(leaving)).toMatchObject([{ url, searchId: null }]);
      expect(await findsOf(staying)).toMatchObject([{ url, searchId: searchIds[1] }]);
      expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, leaving))).toMatchObject([{ calls: 1, credits: 1 }]);
      expect([await usedBy(searchIds[0]!), await usedBy(searchIds[1]!)]).toMatchObject([[], [{ calls: 1, credits: 1 }]]);
      expect(logs.lines().filter(({ msg }) => msg === 'Run counted on its workspace alone: its search was deleted meanwhile')).toMatchObject([{ level: 30, runId: run!.id, workspaceId: leaving, searchId: searchIds[0] }]);
      for (const workspaceId of [leaving, staying]) expect(await creditBalance(db, workspaceId)).toBe(4);
    }
  });

  it('gives the other workspaces of a shared run its finds when one of them is deleted while it calls', async () => {
    const now = nextNow();
    const [leaving, staying] = [await newWorkspace(), await newWorkspace()];
    const shared = search({ offer: `Pools ${randomWord()}` });
    const searchIds: string[] = [];
    for (const workspaceId of [leaving, staying]) {
      await grant(workspaceId, 5);
      searchIds.push(await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, shared, new Date(now.getTime() - HOUR_MS)));
    }
    const [query] = await queriesOf(searchIds[1]!);
    const [run] = await db.insert(queryRuns).values({ queryId: query!.id, searchId: null, since: new Date(now.getTime() - HOUR_MS), until: now, startedAt: now }).returning();
    const url = `https://www.reddit.com/r/pools/comments/${randomUUID()}/`;
    standIn.answer(pathOf('perplexity'), { ...perplexityAnswer(url), delayMs: 400 });
    const before = standIn.received().length;
    const running = runOnce(runnerOf('hosted'), run!.id, now);
    await expect.poll(() => standIn.received().length, { interval: 5, timeout: 2_000 }).toBeGreaterThan(before);
    await db.delete(workspaces).where(eq(workspaces.id, leaving));
    expect(await running).toMatchObject({ status: 'done', finds: 1 });
    expect(await findsOf(leaving)).toEqual([]);
    expect(await findsOf(staying)).toMatchObject([{ url, searchId: searchIds[1] }]);
    expect(await creditBalance(db, staying)).toBe(4);
  });

  it('gives back only the credits its own attempt set aside when it fails, not those of an attempt that took over', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 5);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), now);
    const [query] = await queriesOf(searchId);
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.searchId, searchId));
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), query!.nextRunAt);
    const [run] = await runsOf(query!.id);
    standIn.answer(pathOf('perplexity'), { status: 503, body: { error: 'busy' }, delayMs: 300 });
    const before = standIn.received().length;
    const failing = runQuery(db, runnerOf('hosted'), { runId: run!.id }, { job: jobOf(now), logger: captureLogs().logger, now, signal: new AbortController().signal });
    await expect.poll(() => standIn.received().length, { interval: 5, timeout: 2_000 }).toBeGreaterThan(before);
    // An attempt that took over once this one's lease ran out gave back this one's credits and set its own aside.
    await db.delete(creditEntries).where(and(eq(creditEntries.runId, run!.id), eq(creditEntries.reason, RUN_HOLD)));
    await db.insert(creditEntries).values({ workspaceId, amount: -1, reason: RUN_HOLD, runId: run!.id, createdAt: now });
    await expect(failing).rejects.toThrow(/503/);
    expect(await db.select({ amount: creditEntries.amount }).from(creditEntries).where(and(eq(creditEntries.runId, run!.id), eq(creditEntries.reason, RUN_HOLD)))).toEqual([{ amount: -1 }]);
    expect(await creditBalance(db, workspaceId)).toBe(4);
  });

  it('stores nothing and charges nothing when another attempt took the run over while it called', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 5);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), now);
    const [query] = await queriesOf(searchId);
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.searchId, searchId));
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), query!.nextRunAt);
    const [run] = await runsOf(query!.id);
    standIn.answer(pathOf('perplexity'), { ...perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`), delayMs: 300 });
    const before = standIn.received().length;
    const logs = captureLogs();
    const running = runOnce(runnerOf('hosted'), run!.id, now, logs);
    await expect.poll(() => standIn.received().length, { interval: 5, timeout: 2_000 }).toBeGreaterThan(before);
    // An attempt that took over gave back this one's credits, then failed and gave back its own.
    await db.delete(creditEntries).where(and(eq(creditEntries.runId, run!.id), eq(creditEntries.reason, RUN_HOLD)));
    expect(await running).toMatchObject({ status: 'started', finds: null });
    expect(await creditBalance(db, workspaceId)).toBe(5);
    expect(await findsOf(workspaceId)).toEqual([]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Run results not stored: another attempt took the run over', runId: run!.id }));
  });

  it('leaves a first run as it ended when another attempt finished it while this one was starting', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 1);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), now);
    const [query] = await queriesOf(searchId);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const [run] = await runsOf(query!.id);
    // The other attempt's charge took the last credit.
    await grant(workspaceId, -1);
    const name = `runner-race-${randomUUID().slice(0, 8)}`;
    const [own, holder, observer] = [appConnection(name), appConnection(), appConnection()];
    try {
      let finish!: () => void;
      const finishing = new Promise<void>(resolve => (finish = resolve));
      let hold!: () => void;
      const held = new Promise<void>(resolve => (hold = resolve));
      const other = holder.db.transaction(async tx => {
        await tx.select().from(queryRuns).where(eq(queryRuns.id, run!.id)).for('update');
        hold();
        await finishing;
        await tx.update(queryRuns).set({ status: 'done', finishedAt: now }).where(eq(queryRuns.id, run!.id));
      });
      await held;
      const logs = captureLogs();
      const attempt = runQuery(own.db, runnerOf('hosted'), { runId: run!.id }, { job: jobOf(now, 2), logger: logs.logger, now, signal: new AbortController().signal });
      await expect.poll(() => sessionsWaitingForLock(observer.db, name, queryRuns), { timeout: 5_000 }).toBe(1);
      finish();
      await other;
      await attempt;
      expect((await runsOf(query!.id))[0]).toMatchObject({ status: 'done' });
      expect((await db.select().from(searchQueries).where(and(eq(searchQueries.searchId, searchId), eq(searchQueries.queryId, query!.id))))[0]!.backfilledAt).toEqual(now);
      expect(await db.select().from(creditEntries).where(eq(creditEntries.runId, run!.id))).toEqual([]);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Run not made again: it already ended', status: 'done' }));
    } finally {
      await Promise.all([own.pool.end(), holder.pool.end(), observer.pool.end()]);
    }
  });

  it('waits for a search or workspace that is being deleted, rather than deadlock, when it queues, starts, stores or fails its first run', { timeout: 20_000 }, async () => {
    const name = `runner-deletion-${randomUUID().slice(0, 8)}`;
    const [own, holder, observer] = [appConnection(name), appConnection(), appConnection()];
    const attempt = (runId: string, now: Date) => runQuery(own.db, runnerOf('hosted'), { runId }, { job: jobOf(now, RUN_ATTEMPTS), logger: captureLogs().logger, now, signal: new AbortController().signal });
    const stages = ['queue', 'start', 'store', 'fail'] as const;
    try {
      for (const table of [searches, workspaces])
        for (const stage of stages) {
          const now = nextNow();
          const workspaceId = await newWorkspace();
          await grant(workspaceId, 5);
          const searchId = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search(), now);
          const [query] = await queriesOf(searchId);
          if (stage !== 'queue') await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
          const [run] = await runsOf(query!.id);
          const before = standIn.received().length;
          let working: Promise<unknown> | undefined;
          if (stage === 'store' || stage === 'fail') {
            standIn.answer(pathOf('perplexity'), stage === 'fail' ? { status: 503, body: { error: 'busy' }, delayMs: 400 } : { ...perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`), delayMs: 400 });
            working = attempt(run!.id, now).catch((err: unknown) => err);
            await expect.poll(() => standIn.received().length, { interval: 5, timeout: 2_000 }).toBeGreaterThan(before);
          }
          await holder.db.transaction(async tx => {
            const deleted = eq(table.id, table === searches ? searchId : workspaceId);
            // A deletion locks its own row before those that go with it.
            await tx.select({ id: table.id }).from(table).where(deleted).for('update');
            working ??= (stage === 'queue' ? dispatchRuns(own.db, captureLogs().logger, keysOf('hosted'), now) : attempt(run!.id, now)).catch((err: unknown) => err);
            await expect.poll(() => sessionsWaitingForLock(observer.db, name, table), { timeout: 5_000 }).toBe(1);
            await tx.delete(table).where(deleted);
          });
          const outcome = await working;
          if (stage === 'queue') expect(outcome).toMatchObject({ backfills: 0 });
          else if (stage === 'fail') expect(outcome).toMatchObject({ message: expect.stringContaining('503') });
          else expect(outcome).toBeUndefined();
          expect(await runsOf(query!.id)).toEqual([]);
          expect(await findsOf(workspaceId)).toEqual([]);
        }
    } finally {
      await Promise.all([own.pool.end(), holder.pool.end(), observer.pool.end()]);
    }
  });

  it('queues the other runs when one query cannot be dispatched, then fails loudly', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 10);
    const good = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), now);
    const [goodQuery] = await queriesOf(good);
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.searchId, good));
    const [broken] = await db
      .insert(queries)
      .values({ hash: randomBytes(32).toString('hex'), workspaceId: null, provider: 'retired' as never, text: 'x', exclusions: [], sites: ['reddit'], frequency: '1h', coveredUntil: now, nextRunAt: goodQuery!.nextRunAt })
      .returning();
    try {
      await db.insert(searchQueries).values({ searchId: good, queryId: broken!.id, joinedAt: now, backfilledAt: now });
      const logs = captureLogs();
      await expect(dispatchRuns(db, logs.logger, keysOf('hosted'), goodQuery!.nextRunAt)).rejects.toThrow(/^1 of \d+ runs could not be queued$/);
      expect(await runsOf(goodQuery!.id)).toHaveLength(1);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Run could not be queued', queryId: broken!.id }));
    } finally {
      await db.delete(queries).where(eq(queries.id, broken!.id));
    }
  });
});


describe('free sources', () => {
  const MASTODON_PATH = '/api/v1/timelines/tag/hiring';
  const toot = (id: string, at: Date, content: string) => ({ id, uri: `https://origin.test/users/a/statuses/${id}`, url: `https://origin.test/@a/${id}`, created_at: at.toISOString(), content, spoiler_text: '', visibility: 'public', account: { id: '1', acct: 'a' }, reblog: null });
  const freeQuery = async (searchId: string, source: string) => (await freeQueriesOf(searchId)).find(query => query.provider === source)!;

  it('links each phrase of every search to one query on each free source, shared by every workspace whatever its plan', async () => {
    const now = nextNow();
    const [hosted, lifetime] = [await newWorkspace(), await newWorkspace(now)];
    await saveOwnKey(lifetime);
    const phrases = [newPhrase(), newPhrase()];
    const one = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, hosted, search({ phrases, frequency: '1d' }), now);
    const two = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, lifetime, search({ phrases: [phrases[0]!.toUpperCase()] }), now);
    const ofOne = await freeQueriesOf(one);
    expect(ofOne.map(query => [query.text, query.provider])).toEqual([...phrases].sort().flatMap(phrase => FREE_SOURCES.map(source => [phrase, source])).sort((a, b) => Number(a.join() > b.join()) - Number(a.join() < b.join())));
    expect(ofOne.every(query => query.workspaceId === null && query.frequency === '15m' && query.sites.length === 0 && query.nextRunAt.getTime() === nextSlot(now, '15m').getTime())).toBe(true);
    expect((await freeQueriesOf(two)).map(query => query.id)).toEqual(ofOne.filter(query => query.text === phrases[0]).map(query => query.id));
    const links = await db.select({ queryId: searchQueries.queryId, backfilledAt: searchQueries.backfilledAt }).from(searchQueries).where(eq(searchQueries.searchId, one));
    for (const query of ofOne) expect(links.find(link => link.queryId === query.id)?.backfilledAt).toEqual(query.provider === 'bluesky' ? now : null);
    const logs = captureLogs();
    await expect(saveSearch(db, logs.logger, runnerOf('hosted').keys, hosted, search({ phrases: ['!!!'] }), now)).rejects.toThrow(/must hold a word/);
  });

  it('runs Hacker News for every workspace on it, without credits, and records what it left unread', async () => {
    // Late enough in its month for the month's freelancer thread to be up.
    let saved = nextNow();
    while (saved.getUTCDate() < 10) saved = nextNow();
    // One workspace has a plan but no credits left and one is on the lifetime plan: neither matters to a free source.
    const [broke, lifetime] = [await newWorkspace(), await newWorkspace(saved)];
    await givePlan(db, broke);
    await saveOwnKey(lifetime);
    const phrase = newPhrase();
    // One has no paid engine either.
    const brokeSearch = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, broke, search({ phrases: [phrase], routes: [] }), saved);
    const lifetimeSearch = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, lifetime, search({ phrases: [phrase] }), saved);
    await db.update(searchQueries).set({ backfilledAt: saved }).where(inArray(searchQueries.searchId, [brokeSearch, lifetimeSearch]));
    const query = await freeQuery(brokeSearch, 'hackernews');
    const due = query.nextRunAt;
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
    const [run] = await runsOf(query.id);
    expect(run).toMatchObject({ searchId: null, since: saved, until: due, status: 'started' });
    const id = String(Date.now());
    standIn.answer(HN_PATH, hackerNewsAnswer([story(id, new Date(due.getTime() - 60_000), `Ask HN: ${phrase} in Austin`), story(`${id}1`, new Date(due.getTime() - 60_000), 'Ask HN: something else')]));
    standIn.answer(HN_PATH, hackerNewsAnswer([]));
    const logs = captureLogs();
    const ran = await runOnce(runnerOf('hosted'), run!.id, due, logs);
    // The month's freelancer thread is not on the stand-in, which Hacker News reports as a part it could not read.
    expect(ran).toMatchObject({ status: 'done', calls: 0, postsFetched: 0, finds: 1, error: expect.stringMatching(/^Left unread: Ask HN: Freelancer\? Seeking freelancer\? \(/) });
    for (const [workspaceId, searchId] of [
      [broke, brokeSearch],
      [lifetime, lifetimeSearch]
    ] as const) {
      expect(await findsOf(workspaceId)).toEqual([{ url: `https://news.ycombinator.com/item?id=${id}`, title: `Ask HN: ${phrase} in Austin`, snippet: null, site: 'hackernews', searchId }]);
      expect(await creditBalance(db, workspaceId)).toBe(0);
      expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toEqual([]);
    }
    expect((await db.select().from(queries).where(eq(queries.id, query.id)))[0]!.coveredUntil).toEqual(due);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Run finished with part of what it found left out', runId: run!.id, unread: [expect.any(String)], unscored: 0, turnedDown: [] }));
  });

  it('runs on the hosted service only for workspaces with a paid plan, credits or the lifetime plan, and on a self-hosted server for any', async () => {
    const saved = nextNow();
    const [nothing, unpaid, paid, credited, lifetime] = [await newWorkspace(), await newWorkspace(), await newWorkspace(), await newWorkspace(), await newWorkspace(saved)];
    await givePlan(db, unpaid, 'past_due');
    await givePlan(db, paid);
    await grant(credited, 1);
    for (const workspaceId of [nothing, unpaid, paid, credited, lifetime]) await saveOwnKey(workspaceId);
    const phrase = newPhrase();
    const ids = [];
    for (const workspaceId of [nothing, unpaid, paid, credited, lifetime]) ids.push(await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ phrases: [phrase] }), saved));
    const query = await freeQuery(ids[0]!, 'hackernews');
    const logs = captureLogs();
    const recipients = async (mode: KeySettings['mode']) => (await recipientsOf(db, logs.logger, keysOf(mode), query, null)).map(({ workspaceId }) => workspaceId);
    expect(new Set(await recipients('hosted'))).toEqual(new Set([paid, credited, lifetime]));
    expect(logs.lines().filter(line => line.msg === 'Run left out a workspace: it has no paid plan and no credits').map(line => line.workspaceId)).toEqual([nothing, unpaid]);
    expect(await recipients('self-hosted')).toHaveLength(5);
  });

  it('scores with the model a workspace picked on its own key, on the lifetime plan too, and with the standard one on the app’s', async () => {
    const saved = nextNow();
    const [picked, standard, lifetime] = [await newWorkspace(), await newWorkspace(), await newWorkspace(saved)];
    const phrase = newPhrase();
    const ids = [];
    for (const workspaceId of [picked, standard, lifetime]) {
      await givePlan(db, workspaceId);
      await saveOwnKey(workspaceId);
      ids.push(await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ phrases: [phrase] }), saved));
    }
    const [opus, haiku]: ModelChoice[] = [{ model: 'claude-opus-5-6', effort: 'medium' }, { model: 'claude-haiku-5-5', effort: 'low' }];
    for (const workspaceId of [picked, lifetime]) await saveModels(db, captureLogs().logger, workspaceId, { reading: opus!, writing: { model: 'claude-fable-5-2', effort: 'high' } });
    const query = await freeQuery(ids[0]!, 'hackernews');
    const scoredBy = async (mode: KeySettings['mode']) => new Map((await recipientsOf(db, captureLogs().logger, keysOf(mode), query, null)).map(recipient => [recipient.workspaceId, recipient.scoredBy]));
    expect(await scoredBy('self-hosted')).toEqual(new Map([[picked, opus], [standard, haiku], [lifetime, opus]]));
    expect(await scoredBy('hosted')).toEqual(new Map([[picked, haiku], [standard, haiku], [lifetime, opus]]));
  });

  it('fails a free run when its source fails as a whole, leaving its span to the next run, and takes no credits', async () => {
    const saved = nextNow();
    const workspaceId = await newWorkspace();
    await givePlan(db, workspaceId);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ phrases: [newPhrase()] }), saved);
    await db.update(searchQueries).set({ backfilledAt: saved }).where(eq(searchQueries.searchId, searchId));
    const query = await freeQuery(searchId, 'hackernews');
    const due = query.nextRunAt;
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
    const [run] = await runsOf(query.id);
    for (const attempt of [1, RUN_ATTEMPTS]) {
      standIn.answer(HN_PATH, { status: 503, body: { message: 'busy' } });
      const logs = captureLogs();
      await expect(runQuery(db, runnerOf('hosted'), { runId: run!.id }, { job: jobOf(due, attempt), logger: logs.logger, now: due, signal: new AbortController().signal })).rejects.toThrow(/503/);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Run failed', runId: run!.id, attempt, last: attempt === RUN_ATTEMPTS }));
    }
    expect((await runsOf(query.id))[0]).toMatchObject({ status: 'failed', finishedAt: due, error: expect.stringMatching(/503/) });
    expect((await db.select().from(queries).where(eq(queries.id, query.id)))[0]!.coveredUntil).toEqual(query.coveredUntil);
    expect(query.coveredUntil!.getTime()).toBeLessThan(due.getTime());
    expect(await findsOf(workspaceId)).toEqual([]);
    expect(await db.select().from(creditEntries).where(eq(creditEntries.workspaceId, workspaceId))).toEqual([]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toEqual([]);
  });

  it('runs Mastodon on each instance, keeping what the others found when one fails', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await givePlan(db, workspaceId);
    const phrase = newPhrase();
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ phrases: [phrase], lookBack: '1h' }), now);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const query = await freeQuery(searchId, 'mastodon');
    const [first] = await runsOf(query.id);
    expect(first).toMatchObject({ searchId, since: new Date(now.getTime() - HOUR_MS), until: now });
    const id = String(Date.now());
    standIn.answer(MASTODON_PATH, { body: [toot(id, new Date(now.getTime() - 60_000), `<p>We ${phrase}</p>`), toot(`${id}1`, new Date(now.getTime() - 60_000), '<p>Hiring a web developer</p>')] });
    // The page after holds nothing, so the instance has been read back to the start of the span.
    standIn.answer(MASTODON_PATH, { body: [] });
    const unreachable = 'http://127.0.0.1:1';
    const runner = runnerOf('hosted');
    const ran = await runOnce({ ...runner, sources: { ...runner.sources, mastodon: [standIn.origin, unreachable] } }, first!.id, now);
    expect(ran).toMatchObject({ status: 'done', finds: 1, error: `Left unread: ${unreachable}` });
    expect(await findsOf(workspaceId)).toEqual([{ url: `https://origin.test/@a/${id}`, title: null, snippet: null, site: 'mastodon', searchId }]);
    // A first run is the search's own, so the query's coverage waits for its scheduled runs.
    expect((await db.select().from(queries).where(eq(queries.id, query.id)))[0]!.coveredUntil).toEqual(now);
  });

  it('never queues a run of a Bluesky query, which the live listener reads instead', async () => {
    const now = nextNow();
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, await newWorkspace(), search(), now);
    const query = await freeQuery(searchId, 'bluesky');
    await db.update(searchQueries).set({ backfilledAt: null }).where(eq(searchQueries.queryId, query.id));
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), query.nextRunAt);
    expect(await runsOf(query.id)).toEqual([]);
  });
});

const claudeDown = { status: 529, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } };
/** A workspace with credits and a search whose first run is queued. */
const queued = async (overrides: Partial<NewSearch> = {}) => {
  const now = nextNow();
  const workspaceId = await newWorkspace();
  await grant(workspaceId, 10);
  const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(overrides), now);
  await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
  const [query] = await queriesOf(searchId);
  const [run] = await runsOf(query!.id);
  return { now, workspaceId, searchId, query: query!, runId: run!.id };
};

describe('scoring in runs', () => {
  const claudeLimited = { status: 429, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'rate_limit_error', message: 'Slow down' } } };
  const scoresOf = (workspaceId: string) => db.select({ url: finds.url, type: findScores.type, intent: findScores.intent, summary: findScores.summary, location: findScores.location, budget: findScores.budget }).from(findScores).innerJoin(finds, eq(finds.id, findScores.findId)).where(eq(findScores.workspaceId, workspaceId));

  it('keeps a blank title as none, so the find is named by its summary', async () => {
    const { now, workspaceId, runId } = await queued();
    const url = `https://www.reddit.com/r/pools/comments/${randomUUID()}/`;
    standIn.answer(pathOf('perplexity'), { body: { id: 'r1', results: [{ title: ' ', url, snippet: 'Need a pool', date: null }] } });
    claude.answer(MESSAGES_PATH, claudeAnswer({ inLanguage: true, type: 'request', intent: 92, summary: 'Wants a pool.', location: null, budget: null }));
    expect(await runOnce(runnerOf('hosted'), runId, now, captureLogs())).toMatchObject({ status: 'done', finds: 1 });
    expect(await findsOf(workspaceId)).toMatchObject([{ url, title: null }]);
  });

  it('scores finds by how the search charges, and keeps what each pays in the search’s own unit', async () => {
    const { now, workspaceId, runId } = await queued({ charges: 'free_build', minBudgets: [{ amount: 100, currency: 'USD', unit: 'month' }, { amount: 50, currency: 'BRL', unit: 'design' }] });
    standIn.answer(pathOf('perplexity'), perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`));
    claude.answer(MESSAGES_PATH, claudeAnswer({ inLanguage: true, type: 'gig', intent: 60, summary: 'Wants 4 logos.', location: null, budget: '$120 for 4 designs', priced: { unit: 2, amount: 30 } }));
    expect(await runOnce(runnerOf('hosted'), runId, now, captureLogs())).toMatchObject({ status: 'done', finds: 1 });
    expect(claudeRequest(claude.received().at(-1)!).system).toMatch(/builds for free/);
    expect(await db.select({ amount: findScores.budgetAmount, unit: findScores.budgetUnit, currency: findScores.budgetCurrency }).from(findScores).where(eq(findScores.workspaceId, workspaceId))).toEqual([{ amount: 30, currency: 'BRL', unit: 'design' }]);
  });

  it('searches in the language of the search, and scores its finds by it', async () => {
    const { now, runId } = await queued({ language: 'pt' });
    standIn.answer(pathOf('perplexity'), perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`));
    claude.answer(MESSAGES_PATH, claudeAnswer(PLAIN_SCORE));
    expect(await runOnce(runnerOf('hosted'), runId, now, captureLogs())).toMatchObject({ status: 'done', finds: 1 });
    expect(standIn.received().filter(({ body }) => body?.includes('search_language_filter')).at(-1)?.body).toContain('"search_language_filter":["pt"]');
    expect(claudeRequest(claude.received().at(-1)!).system).toMatch(/true when the post is written in Portuguese/);
  });

  it('scores finds by who would buy when the search sells a product', async () => {
    const { now, runId } = await queued({ sells: 'product' });
    standIn.answer(pathOf('perplexity'), perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`));
    const before = claude.received().length;
    expect(await runOnce(runnerOf('hosted'), runId, now, captureLogs())).toMatchObject({ status: 'done', finds: 1 });
    expect(claude.received().slice(before).map(request => claudeRequest(request).system)).toEqual([expect.stringContaining('how likely the writer is to buy')]);
  });

  it('keeps each find’s score and never the post’s text, and does not score it again in a later run', async () => {
    const { now, workspaceId, runId, query } = await queued();
    const url = `https://www.reddit.com/r/pools/comments/${randomUUID()}/`;
    const secret = randomWord();
    standIn.answer(pathOf('perplexity'), { body: { id: 'r1', results: [{ title: 'Need a pool', url, snippet: `Budget is $50,000 ${secret}`, date: null }] } });
    const score = { type: 'request', intent: 92, summary: 'Wants a pool.', location: null, budget: '$50,000' } as const;
    claude.answer(MESSAGES_PATH, claudeAnswer({ inLanguage: true, ...score }));
    const before = claude.received().length;
    const logs = captureLogs();
    expect(await runOnce(runnerOf('hosted'), runId, now, logs)).toMatchObject({ status: 'done', finds: 1, error: null });
    const [call] = claude.received().slice(before);
    expect(call!.headers.authorization).toBe('Bearer claude-app');
    expect(claudeRequest(call!)).toMatchObject({ context: { offer: 'Custom pools in Austin, Texas', audience: 'Homeowners', painPoints: ['no builder calls back'] }, input: { title: 'Need a pool', text: `Budget is $50,000 ${secret}` } });
    expect(await scoresOf(workspaceId)).toEqual([{ url, ...score }]);
    expect(await findsOf(workspaceId)).toMatchObject([{ url, snippet: null }]);
    expect(logs.raw()).not.toContain(secret);

    const due = query.nextRunAt;
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
    const next = (await runsOf(query.id)).find(run => run.searchId === null)!;
    standIn.answer(pathOf('perplexity'), perplexityAnswer(url));
    expect(await runOnce(runnerOf('hosted'), next.id, due)).toMatchObject({ status: 'done', finds: 1 });
    expect(claude.received()).toHaveLength(before + 1);
  });

  it('stores and charges nothing while Claude is down, so the queue runs it again', async () => {
    const { now, workspaceId, runId } = await queued();
    const answer = perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`);
    standIn.answer(pathOf('perplexity'), answer);
    claude.answer(MESSAGES_PATH, claudeDown);
    const logs = captureLogs();
    await expect(runOnce(runnerOf('hosted'), runId, now, logs)).rejects.toThrow('Claude answered 529');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Run failed', runId, last: false }));
    expect(await findsOf(workspaceId)).toEqual([]);
    expect(await creditBalance(db, workspaceId)).toBe(10);
    standIn.answer(pathOf('perplexity'), answer);
    expect(await runOnce(runnerOf('hosted'), runId, now)).toMatchObject({ status: 'done', finds: 1 });
    expect(await creditBalance(db, workspaceId)).toBe(9);
  });

  it('records on the run how many finds Claude would not score', async () => {
    const { now, workspaceId, runId } = await queued();
    const urls = [0, 1].map(() => `https://www.reddit.com/r/pools/comments/${randomUUID()}/`);
    standIn.answer(pathOf('perplexity'), perplexityAnswer(...urls));
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    const logs = captureLogs();
    expect(await runOnce(runnerOf('hosted'), runId, now, logs)).toMatchObject({ status: 'done', finds: 1, error: 'Left unscored: 1' });
    expect(await findsOf(workspaceId)).toHaveLength(1);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Run finished with part of what it found left out', runId, unscored: 1 }));
  });

  it('leaves out of a free run a workspace with no Claude key, one whose key cannot be read, and one whose key Claude turns down', async () => {
    const saved = nextNow();
    const phrase = newPhrase();
    const [hosted, keyless, unreadable, refused] = [await newWorkspace(), await newWorkspace(saved), await newWorkspace(saved), await newWorkspace(saved)];
    await givePlan(db, hosted);
    for (const workspaceId of [keyless, unreadable, refused]) await saveOwnKey(workspaceId);
    const ids = [];
    for (const workspaceId of [hosted, keyless, unreadable, refused]) ids.push(await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ phrases: [phrase] }), saved));
    await db.update(searchQueries).set({ backfilledAt: saved }).where(inArray(searchQueries.searchId, ids));
    await removeProviderKey(db, captureLogs().logger, keyless, 'anthropic');
    await db.update(providerKeys).set({ sealed: randomBytes(64) }).where(and(eq(providerKeys.workspaceId, unreadable), eq(providerKeys.provider, 'anthropic')));
    const query = (await freeQueriesOf(ids[0]!)).find(each => each.provider === 'hackernews')!;
    const due = query.nextRunAt;
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
    const [run] = await runsOf(query.id);
    const id = String(Date.now());
    standIn.answer(HN_PATH, hackerNewsAnswer([story(id, new Date(due.getTime() - 60_000), `Ask HN: ${phrase}`)]));
    standIn.answer(HN_PATH, hackerNewsAnswer([]));
    claude.respond(MESSAGES_PATH, request => (request.headers.authorization === `Bearer claude-${refused}` ? { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid key' } } } : claudeAnswer(PLAIN_SCORE)));
    const logs = captureLogs();
    const ran = await runOnce(runnerOf('hosted'), run!.id, due, logs);
    answerScores(claude);
    expect(ran).toMatchObject({ status: 'done', finds: 1, error: expect.stringMatching(new RegExp(`; Claude turned down the key of: ${refused}$`)) });
    expect(await findsOf(hosted)).toHaveLength(1);
    for (const workspaceId of [keyless, unreadable, refused]) expect(await findsOf(workspaceId)).toEqual([]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Run left out a workspace: it has no key for a provider the run needs', provider: 'anthropic', queryId: query.id, workspaceId: keyless }));
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Run left out a workspace: its key for a provider the run needs cannot be read', provider: 'anthropic', queryId: query.id, workspaceId: unreadable }));
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Workspace left out: Claude turned down its own key', workspaceId: refused }));
  });

  it('keeps what an attempt scored before it failed, charging nothing for it, and has the next one score only the rest', async () => {
    const { now, workspaceId, runId, query } = await queued();
    const answer = perplexityAnswer(...Array.from({ length: SCORES_AT_A_TIME + 2 }, () => `https://www.reddit.com/r/pools/comments/${randomUUID()}/`));
    standIn.answer(pathOf('perplexity'), answer);
    const before = claude.received().length;
    let scored = 0;
    claude.respond(MESSAGES_PATH, () => ((scored += 1) > SCORES_AT_A_TIME ? claudeDown : claudeAnswer(PLAIN_SCORE)));
    await expect(runOnce(runnerOf('hosted'), runId, now)).rejects.toThrow('Claude answered 529');
    expect(await findsOf(workspaceId)).toHaveLength(SCORES_AT_A_TIME);
    expect(await creditBalance(db, workspaceId)).toBe(10);
    expect((await db.select().from(queries).where(eq(queries.id, query.id)))[0]!.coveredUntil).toEqual(query.coveredUntil);

    // Claude refuses what is left, but the run brought finds already, so it takes its credits.
    const again = claude.received().length;
    expect(again).toBeLessThanOrEqual(before + SCORES_AT_A_TIME + 2);
    claude.respond(MESSAGES_PATH, () => claudeAnswer('', { stop_reason: 'refusal' }));
    standIn.answer(pathOf('perplexity'), answer);
    expect(await runOnce(runnerOf('hosted'), runId, now)).toMatchObject({ status: 'done', finds: SCORES_AT_A_TIME, error: 'Left unscored: 2' });
    answerScores(claude);
    expect(claude.received()).toHaveLength(again + 2);
    expect(await creditBalance(db, workspaceId)).toBe(9);
  });

  it('gives a free run’s finds to the rest while Claude limits one workspace’s own key, and leaves it out only on the last attempt', async () => {
    const saved = nextNow();
    const phrase = newPhrase();
    const [hosted, limited] = [await newWorkspace(), await newWorkspace(saved)];
    await givePlan(db, hosted);
    await saveOwnKey(limited);
    const ids = [];
    for (const workspaceId of [hosted, limited]) ids.push(await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ phrases: [phrase] }), saved));
    await db.update(searchQueries).set({ backfilledAt: saved }).where(inArray(searchQueries.searchId, ids));
    const query = (await freeQueriesOf(ids[0]!)).find(each => each.provider === 'hackernews')!;
    const runAt = async (due: Date) => {
      await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
      return (await runsOf(query.id)).at(-1)!.id;
    };
    const finding = (id: string, at: Date) => {
      standIn.answer(HN_PATH, hackerNewsAnswer([story(id, new Date(at.getTime() - 60_000), `Ask HN: ${phrase}`)]));
      standIn.answer(HN_PATH, hackerNewsAnswer([]));
    };
    const limit = () => claude.respond(MESSAGES_PATH, request => (request.headers.authorization === `Bearer claude-${limited}` ? claudeLimited : claudeAnswer(PLAIN_SCORE)));
    const first = query.nextRunAt;
    const firstRun = await runAt(first);
    limit();
    const id = String(Date.now());
    finding(id, first);
    await expect(runOnce(runnerOf('hosted'), firstRun, first)).rejects.toThrow('Of the 2 workspaces the run is for, Claude limits the key of 1 and takes too long for 0');
    expect([await findsOf(hosted), await findsOf(limited)].map(list => list.length)).toEqual([1, 0]);
    answerScores(claude);
    finding(id, first);
    expect(await runOnce(runnerOf('hosted'), firstRun, first)).toMatchObject({ status: 'done', finds: 1 });
    expect(await findsOf(limited)).toMatchObject([{ url: (await findsOf(hosted))[0]!.url }]);

    const second = new Date(first.getTime() + 3_600_000);
    const secondRun = await runAt(second);
    limit();
    finding(`${id}1`, second);
    const logs = captureLogs();
    await runQuery(db, runnerOf('hosted'), { runId: secondRun }, { job: { ...jobOf(second), attempt: RUN_ATTEMPTS }, logger: logs.logger, now: second, signal: new AbortController().signal });
    answerScores(claude);
    expect((await runsOf(query.id)).find(run => run.id === secondRun)).toMatchObject({ status: 'done', finds: 1, error: expect.stringMatching(new RegExp(`; Claude limits the key of: ${limited}$`)) });
    expect([await findsOf(hosted), await findsOf(limited)].map(list => list.length)).toEqual([2, 1]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'Workspace left out: Claude limits its own key', workspaceId: limited }));
  });

  it('tries a run again for a workspace whose picked model is too slow, and leaves it out only on the last attempt, by name', async () => {
    const saved = nextNow();
    const phrase = newPhrase();
    const [hosted, slow] = [await newWorkspace(), await newWorkspace(saved)];
    await givePlan(db, hosted);
    await saveOwnKey(slow);
    await db.update(workspaces).set({ claudeModels: { ...STANDARD_MODELS, reading: { model: 'claude-opus-5-6', effort: 'high' } } }).where(eq(workspaces.id, slow));
    const ids = [];
    for (const workspaceId of [hosted, slow]) ids.push(await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ phrases: [phrase] }), saved));
    await db.update(searchQueries).set({ backfilledAt: saved }).where(inArray(searchQueries.searchId, ids));
    const query = (await freeQueriesOf(ids[0]!)).find(each => each.provider === 'hackernews')!;
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), query.nextRunAt);
    const runId = (await runsOf(query.id)).at(-1)!.id;
    claude.respond(MESSAGES_PATH, request => ({ ...claudeAnswer(PLAIN_SCORE), delayMs: request.headers.authorization === `Bearer claude-${slow}` ? TOO_SLOW_MS : 0 }));
    const id = String(Date.now());
    const attempt = (n: number) => {
      standIn.answer(HN_PATH, hackerNewsAnswer([story(id, new Date(query.nextRunAt.getTime() - 60_000), `Ask HN: ${phrase}`)]));
      standIn.answer(HN_PATH, hackerNewsAnswer([]));
      return impatient(() => runQuery(db, runnerOf('hosted'), { runId }, { job: { ...jobOf(query.nextRunAt), attempt: n }, logger: captureLogs().logger, now: query.nextRunAt, signal: new AbortController().signal }));
    };
    await expect(attempt(1)).rejects.toThrow('Of the 2 workspaces the run is for, Claude limits the key of 0 and takes too long for 1');
    await attempt(RUN_ATTEMPTS);
    answerScores(claude);
    expect((await runsOf(query.id)).find(run => run.id === runId)).toMatchObject({ status: 'done', error: expect.stringMatching(new RegExp(`; Claude takes too long for: ${slow}$`)) });
    expect([await findsOf(hosted), await findsOf(slow)].map(list => list.length)).toEqual([1, 0]);
  });

  it('charges nothing for a run whose every find Claude left unscored', async () => {
    const { now, workspaceId, runId } = await queued();
    standIn.answer(pathOf('perplexity'), perplexityAnswer(`https://www.reddit.com/r/pools/comments/${randomUUID()}/`));
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await runOnce(runnerOf('hosted'), runId, now)).toMatchObject({ status: 'done', finds: 0, error: 'Left unscored: 1' });
    expect(await creditBalance(db, workspaceId)).toBe(10);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toMatchObject([{ calls: 1, credits: 0 }]);
  });

  it('asks Claude only once about a post it leaves unscored, and charges a later run that finds nothing else', async () => {
    const saved = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 10);
    const searchId = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search(), saved);
    await db.update(searchQueries).set({ backfilledAt: saved }).where(eq(searchQueries.searchId, searchId));
    const [query] = await queriesOf(searchId);
    const url = `https://www.reddit.com/r/pools/comments/${randomUUID()}/`;
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    const before = claude.received().length;
    const runAt = async (hours: number) => {
      const now = new Date(query!.nextRunAt.getTime() + hours * HOUR_MS);
      await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
      standIn.answer(pathOf('perplexity'), perplexityAnswer(url));
      const run = await runOnce(runnerOf('hosted'), (await runsOf(query!.id)).at(-1)!.id, now);
      return [run.status, run.finds, run.error, await creditBalance(db, workspaceId)];
    };
    expect([await runAt(0), await runAt(1)]).toEqual([['done', 0, 'Left unscored: 1', 10], ['done', 0, null, 9]]);
    expect(claude.received()).toHaveLength(before + 1);
    // Another workspace is asked for on its own, as its search differs.
    const other = await queued();
    standIn.answer(pathOf('perplexity'), perplexityAnswer(url));
    expect(await runOnce(runnerOf('hosted'), other.runId, other.now)).toMatchObject({ status: 'done', finds: 1 });
  });

  it.each([
    ['turns down the key', { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid key' } } }],
    ['has no such model for the account', { status: 404, body: { type: 'error', error: { type: 'not_found_error', message: 'model: claude-haiku-5-5' } } }]
  ])('fails a run when Claude %s of everyone it is for, so its span is searched again', async (_what, answer) => {
    const saved = nextNow();
    const workspaceId = await newWorkspace(saved);
    await saveOwnKey(workspaceId);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search(), saved);
    await db.update(searchQueries).set({ backfilledAt: saved }).where(eq(searchQueries.searchId, searchId));
    const [query] = await queriesOf(searchId);
    const due = query!.nextRunAt;
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
    const [run] = await runsOf(query!.id);
    const url = `https://www.reddit.com/r/pools/comments/${randomUUID()}/`;
    standIn.answer(pathOf('perplexity'), perplexityAnswer(url));
    claude.answer(MESSAGES_PATH, answer);
    await expect(runOnce(runnerOf('hosted'), run!.id, due)).rejects.toThrow('Claude turned down the key or the picked model of every workspace the run is for');
    expect(await findsOf(workspaceId)).toEqual([]);
    expect((await db.select().from(queries).where(eq(queries.id, query!.id)))[0]!.coveredUntil).toEqual(saved);
    standIn.answer(pathOf('perplexity'), perplexityAnswer(url));
    expect(await runOnce(runnerOf('hosted'), run!.id, due)).toMatchObject({ status: 'done', finds: 1 });
  });

  it('skips a run of a workspace left without a Claude key, holding none of its credits and calling no provider', async () => {
    const { now, workspaceId, runId } = await queued();
    const { anthropic: _anthropic, ...others } = appKeys;
    const before = standIn.received().length;
    expect(await runOnce({ ...runnerOf('hosted'), keys: { ...keysOf('hosted'), appKeys: others } }, runId, now)).toMatchObject({ status: 'skipped' });
    expect(await creditBalance(db, workspaceId)).toBe(10);
    expect(standIn.received()).toHaveLength(before);
  });

  it('refuses to save a search when there is no Claude key to score its finds with', async () => {
    const { anthropic: _anthropic, ...others } = appKeys;
    await expect(saveSearch(db, captureLogs().logger, { ...keysOf('hosted'), appKeys: others }, await newWorkspace(), search(), nextNow())).rejects.toThrow(/no key is there for Anthropic \(Claude\)$/);
  });
});

describe('searches that find nothing', () => {
  const link = () => `https://www.reddit.com/r/pools/comments/${randomWord()}`;
  /** A search past its first runs in a workspace with credits, with its queries on Perplexity and the first time they are due. */
  const running = async (overrides: Partial<NewSearch> = {}, now = nextNow()) => {
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 1_000);
    const searchId = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search(overrides), now);
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.searchId, searchId));
    return { workspaceId, searchId, ids: (await queriesOf(searchId)).map(query => query.id), due: nextSlot(now, overrides.frequency ?? '1h') };
  };
  const plus = (at: Date, hours: number) => new Date(at.getTime() + hours * HOUR_MS);
  /** The runs of these queries that wait to be made. */
  const waiting = (ids: readonly string[]) => db.select().from(queryRuns).where(and(inArray(queryRuns.queryId, [...ids]), eq(queryRuns.status, 'started'))).orderBy(asc(queryRuns.id));
  /** Makes the runs of these queries that are due, a minute after they are queued, each answering with the next of these posts, and returns how many there were. */
  const round = async (ids: readonly string[], at: Date, ...posts: string[][]) => {
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), at);
    const runs = await waiting(ids);
    for (const [index, run] of runs.entries()) {
      standIn.answer(pathOf('perplexity'), perplexityAnswer(...(posts[index] ?? [])));
      await runOnce(runnerOf('hosted'), run.id, new Date(at.getTime() + 60_000));
    }
    return runs.length;
  };
  /** Makes a round at each of these hours after `at`, with these posts found at some, and returns the hours at which any run was made. */
  const hoursRun = async (ids: readonly string[], at: Date, hours: readonly number[], found: Record<number, string[][]> = {}) => {
    const run: number[] = [];
    for (const hour of hours) if ((await round(ids, plus(at, hour), ...(found[hour] ?? []))) > 0) run.push(hour);
    return run;
  };
  const upTo = (last: number, from = 0) => Array.from({ length: last - from + 1 }, (_, index) => from + index);
  const emptyRuns = async (searchId: string) => (await db.select({ empty: searches.emptyRuns }).from(searches).where(eq(searches.id, searchId)))[0]!.empty;
  /** Gives the stand-in Hacker News one post that matches the phrase, and makes the free run that finds it. */
  const findOnHackerNews = async (searchId: string, phrase: string, at: Date) => {
    const query = (await freeQueriesOf(searchId)).find(each => each.provider === 'hackernews')!;
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), at);
    const [run] = await waiting([query.id]);
    standIn.answer(HN_PATH, hackerNewsAnswer([story(String(Date.now()), new Date(at.getTime() - 60_000), `Ask HN: ${phrase}`)]));
    standIn.answer(HN_PATH, hackerNewsAnswer([]));
    expect(await runOnce(runnerOf('hosted'), run!.id, at)).toMatchObject({ status: 'done', finds: 1 });
  };

  it('waits twice as long after every empty run, searching the whole wait, and goes back to the chosen frequency at a find', async () => {
    const { workspaceId, ids, due } = await running();
    const post = link();
    // The post found again at 7 is nothing new, so the wait doubles from the chosen frequency.
    expect(await hoursRun(ids, due, upTo(12), { 6: [[post]], 7: [[post]] })).toEqual([0, 2, 6, 7, 9]);
    expect((await runsOf(ids[0]!))[2]!.since).toEqual(new Date(plus(due, 2 - 48).getTime() + 60_000));
    expect((await findsOf(workspaceId)).map(find => find.url)).toEqual([post]);
  });

  it('counts a find the search does not show, for its low score, as nothing found', async () => {
    const { workspaceId, ids, due } = await running({ minScore: 81 });
    expect(await hoursRun(ids, due, upTo(2), { 0: [[link()]] })).toEqual([0, 2]);
    expect(await findsOf(workspaceId)).toHaveLength(1);
  });

  it('slows all of a search’s queries together, once every one of a time came back empty', async () => {
    const { ids, due } = await running({ phrases: [newPhrase(), newPhrase(), newPhrase()] });
    expect(await hoursRun(ids, due, upTo(4), { 0: [[link()], [], []], 1: [[], [], [link()]] })).toEqual([0, 1, 2, 4]);
    for (const id of ids) expect(await runsOf(id)).toHaveLength(4);
  });

  /** Fails a run for good. */
  const failRun = async (runId: string, now: Date) => {
    standIn.answer(pathOf('perplexity'), { status: 500, body: {} });
    await expect(runQuery(db, runnerOf('hosted'), { runId }, { job: jobOf(now, RUN_ATTEMPTS), logger: captureLogs().logger, now, signal: new AbortController().signal })).rejects.toThrow();
  };
  const emptyRun = async (runId: string, now: Date) => {
    standIn.answer(pathOf('perplexity'), perplexityAnswer());
    await runOnce(runnerOf('hosted'), runId, now);
  };

  it('does not take a failed run, or one still going, for an empty one', async () => {
    const { searchId, ids, due } = await running({ phrases: [newPhrase(), newPhrase()] });
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
    const [failing, empty] = await waiting(ids);
    await failRun(failing!.id, due);
    await emptyRun(empty!.id, due);
    expect(await emptyRuns(searchId)).toBeNull();
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), plus(due, 1));
    const [going, other] = await waiting(ids);
    await emptyRun(other!.id, plus(due, 1));
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), plus(due, 2));
    const later = (await waiting(ids)).filter(run => run.id !== going!.id);
    expect(later).toHaveLength(1);
    await emptyRun(later[0]!.id, plus(due, 2));
    expect(await emptyRuns(searchId)).toBeNull();
  });

  it('tries a failed run again at the chosen frequency when its search had slowed down', async () => {
    const { searchId, ids, due } = await running();
    await round(ids, due);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), plus(due, 2));
    await failRun((await waiting(ids))[0]!.id, plus(due, 2));
    expect(await hoursRun(ids, due, upTo(7, 3))).toEqual([3, 7]);
    expect(await emptyRuns(searchId)).toBe(3);
  });

  it('does not slow a search whose finds Claude would not score', async () => {
    const { ids, due } = await running();
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    await round(ids, due, [link()]);
    expect((await runsOf(ids[0]!))[0]).toMatchObject({ status: 'done', error: 'Left unscored: 1' });
    expect(await hoursRun(ids, due, upTo(2, 1))).toEqual([1]);
  });

  it('does not slow a search with several phrases when the finds of one went unscored and the rest came back empty', async () => {
    const { searchId, ids, due } = await running({ phrases: [newPhrase(), newPhrase()] });
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    await round(ids, due, [link()], []);
    expect(await emptyRuns(searchId)).toBeNull();
    await round(ids, plus(due, 1));
    expect(await emptyRuns(searchId)).toBe(1);
  });

  it('takes a post for a find only of the searches that show it, of those that share its run', async () => {
    const phrases = [newPhrase()];
    const { searchId, ids, due } = await running({ phrases });
    const picky = await running({ phrases, minScore: 81 }, new Date(due.getTime() - 60_000));
    await round(ids, due, [link()]);
    expect([await emptyRuns(searchId), await emptyRuns(picky.searchId)]).toEqual([null, 1]);
  });

  it('goes back to the chosen frequency as soon as a free source finds something', async () => {
    const phrase = newPhrase();
    const { searchId, ids, due } = await running({ phrases: [phrase], frequency: '1h' });
    expect(await hoursRun(ids, due, upTo(3))).toEqual([0, 2]);
    const between = new Date(plus(due, 3).getTime() + 30 * 60_000);
    await findOnHackerNews(searchId, phrase, between);
    expect(await emptyRuns(searchId)).toBeNull();
    expect(await hoursRun(ids, due, upTo(6, 4))).toEqual([4, 6]);
  });

  it('runs a query as often as the fastest search on it, and at the slow one’s times once that one is paused', async () => {
    const phrases = [newPhrase()];
    const slow = await running({ phrases });
    const { ids, due } = slow;
    expect(await hoursRun(ids, due, upTo(2))).toEqual([0, 2]);
    // Another workspace's search joins the query, which runs again within the hour.
    const fast = await running({ phrases }, new Date(plus(due, 2).getTime() + 120_000));
    expect(fast.ids).toEqual(ids);
    expect(await hoursRun(ids, due, [3])).toEqual([3]);
    // The run counts as empty for the fast search alone, since the slow one was not due.
    expect([await emptyRuns(slow.searchId), await emptyRuns(fast.searchId)]).toEqual([2, 1]);
    await pauseSearch(db, captureLogs().logger, fast.workspaceId, fast.searchId, { paused: true, now: due });
    expect(await hoursRun(ids, due, upTo(7, 4))).toEqual([6]);
    expect([await emptyRuns(slow.searchId), await emptyRuns(fast.searchId)]).toEqual([3, 1]);
  });

  it('does not let a search that cannot take the runs keep the others on its query from slowing down', async () => {
    const phrases = [newPhrase()];
    const { ids, due } = await running({ phrases });
    const broke = await running({ phrases }, new Date(due.getTime() - 60_000));
    await db.delete(creditEntries).where(eq(creditEntries.workspaceId, broke.workspaceId));
    expect(await hoursRun(ids, due, upTo(2))).toEqual([0, 2]);
    expect(await emptyRuns(broke.searchId)).toBeNull();
  });

  it('runs a query that had no key at the chosen frequency once it has one, though its search slowed down meanwhile', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace(now);
    for (const provider of ['perplexity', 'brave'] as const) await saveOwnKey(workspaceId, provider);
    const routes: NewSearch['routes'] = [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'brave', sites: ['reddit'] }];
    const searchId = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search({ routes }), now);
    await db.update(searchQueries).set({ backfilledAt: now }).where(eq(searchQueries.searchId, searchId));
    const saved = await queriesOf(searchId);
    const idsOf = (provider: string) => saved.filter(query => query.provider === provider).map(query => query.id);
    const due = nextSlot(now, '1h');
    await removeProviderKey(db, captureLogs().logger, workspaceId, 'brave');
    await round(idsOf('perplexity'), due);
    expect(await emptyRuns(searchId)).toBe(1);
    await saveOwnKey(workspaceId, 'brave');
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), plus(due, 1));
    expect([await waiting(idsOf('perplexity')), await waiting(idsOf('brave'))].map(runs => runs.length)).toEqual([0, 1]);
  });

  it('takes a find for news to every search of the workspace that asked the same', async () => {
    const phrases = [newPhrase()];
    const { workspaceId, searchId, ids, due } = await running({ phrases });
    const twin = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search({ phrases }), new Date(due.getTime() - 60_000));
    await db.update(searchQueries).set({ backfilledAt: due }).where(eq(searchQueries.searchId, twin));
    await round(ids, due, [link()]);
    expect([await emptyRuns(searchId), await emptyRuns(twin)]).toEqual([null, null]);
    await round(ids, plus(due, 1));
    expect([await emptyRuns(searchId), await emptyRuns(twin)]).toEqual([1, 1]);
  });

  it('goes by each search’s own lowest score when searches of one workspace asked the same', async () => {
    const phrases = [newPhrase()];
    const { workspaceId, searchId, ids, due } = await running({ phrases });
    const picky = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, search({ phrases, minScore: 81 }), new Date(due.getTime() - 60_000));
    await db.update(searchQueries).set({ backfilledAt: due }).where(eq(searchQueries.searchId, picky));
    await round(ids, due, [link()]);
    expect([await emptyRuns(searchId), await emptyRuns(picky)]).toEqual([null, 1]);
  });

  it('starts again at the chosen frequency when the search is saved or resumed', async () => {
    const wanted = search();
    const { workspaceId, searchId, ids, due } = await running(wanted);
    await round(ids, due);
    await updateSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, searchId, { ...wanted, name: 'Renamed' }, new Date(due.getTime() + 120_000));
    expect(await hoursRun(ids, due, [1])).toEqual([1]);
    await pauseSearch(db, captureLogs().logger, workspaceId, searchId, { paused: true, now: plus(due, 1) });
    expect(await emptyRuns(searchId)).toBe(1);
    await pauseSearch(db, captureLogs().logger, workspaceId, searchId, { paused: false, now: new Date(plus(due, 1).getTime() + 120_000) });
    expect(await hoursRun(ids, due, [2])).toEqual([2]);
  });

  it('leaves the time of the search’s emails as its user chose it', async () => {
    const phrase = newPhrase();
    const { searchId, ids, due } = await running({ phrases: [phrase], email: { frequency: '1h' } });
    const emailsAt = async () => (await db.select({ at: searches.emailNextAt }).from(searches).where(eq(searches.id, searchId)))[0]!.at;
    expect(await emailsAt()).toEqual(due);
    await hoursRun(ids, due, upTo(2));
    await findOnHackerNews(searchId, phrase, plus(due, 3));
    expect(await emailsAt()).toEqual(due);
  });

  it('slows a search once when its last two runs end at the same moment', async () => {
    const { searchId, ids, due } = await running({ phrases: [newPhrase(), newPhrase()] });
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
    const runs = await waiting(ids);
    expect(runs).toHaveLength(2);
    await Promise.all(runs.map(run => emptyRun(run.id, due)));
    expect(await emptyRuns(searchId)).toBe(1);
  });

  it('does not slow a search for a run made before it was saved or resumed', async () => {
    const wanted = search();
    const { workspaceId, searchId, ids, due } = await running(wanted);
    const { logger } = captureLogs();
    const changes = [
      (at: Date) => updateSearch(db, logger, keysOf('hosted'), workspaceId, searchId, { ...wanted, name: 'Renamed' }, at),
      async (at: Date) => {
        await pauseSearch(db, logger, workspaceId, searchId, { paused: true, now: at });
        await pauseSearch(db, logger, workspaceId, searchId, { paused: false, now: at });
      }
    ];
    for (const [hour, change] of changes.entries()) {
      await dispatchRuns(db, logger, keysOf('hosted'), plus(due, hour));
      const [run] = await waiting(ids);
      await change(new Date(plus(due, hour).getTime() + 60_000));
      await emptyRun(run!.id, new Date(plus(due, hour).getTime() + 120_000));
      expect(await emptyRuns(searchId)).toBeNull();
    }
    // The next empty run slows it as before.
    expect(await hoursRun(ids, due, upTo(4, 2))).toEqual([2, 4]);
  });

  it.each(['brings a find', 'leaves a find unscored'])('keeps to a save when a job that began before it %s after it', async late => {
    const wanted = search({ phrases: [newPhrase(), newPhrase()] });
    const { workspaceId, searchId, ids, due } = await running(wanted);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), due);
    const [first, second] = await waiting(ids);
    await updateSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, searchId, wanted, new Date(due.getTime() + 60_000));
    if (late === 'leaves a find unscored') claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    standIn.answer(pathOf('perplexity'), perplexityAnswer(link()));
    await runOnce(runnerOf('hosted'), first!.id, new Date(due.getTime() - 10_000));
    await emptyRun(second!.id, new Date(due.getTime() + 120_000));
    expect(await emptyRuns(searchId)).toBeNull();
  });
});

describe('searches whose phrases rotate', () => {
  const plus = (at: Date, hours: number) => new Date(at.getTime() + hours * HOUR_MS);
  const rotating = async (overrides: Partial<NewSearch> = {}, credits = 1_000) => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    if (credits > 0) await grant(workspaceId, credits);
    const wanted = search({ phrases: [newPhrase(), newPhrase(), newPhrase()], rotates: true, ...overrides });
    const searchId = await saveSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, wanted, now);
    return { now, workspaceId, searchId, wanted, phrases: wanted.phrases };
  };
  /** The runs of a search's paid queries that wait to be made, with what each asks. */
  const waiting = async (searchId: string) => {
    const asked = await queriesOf(searchId);
    const runs = await db.select().from(queryRuns).where(and(inArray(queryRuns.queryId, asked.map(query => query.id)), eq(queryRuns.status, 'started')));
    return runs.map(run => ({ run, query: asked.find(query => query.id === run.queryId)! }));
  };
  /** Fails a run for good. */
  const failRun = async (runId: string, provider: SearchProviderId, now: Date) => {
    standIn.answer(pathOf(provider), { status: 500, body: {} });
    await expect(runQuery(db, runnerOf('hosted'), { runId }, { job: jobOf(now, RUN_ATTEMPTS), logger: captureLogs().logger, now, signal: new AbortController().signal })).rejects.toThrow();
  };
  /** Dispatches at a time, makes every paid run of the search it queued, failing those of some engines, and returns the phrases and engines they asked. */
  const round = async (searchId: string, at: Date, urls: readonly string[] = [], failing: readonly SearchProviderId[] = []) => {
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), at);
    const queued = await waiting(searchId);
    for (const { run, query } of queued) {
      const provider = query.provider as SearchProviderId;
      if (failing.includes(provider)) {
        await failRun(run.id, provider, at);
        continue;
      }
      standIn.answer(pathOf(provider), provider === 'brave' ? { body: { type: 'search', web: { results: [] } } } : perplexityAnswer(...urls));
      expect(await runOnce(runnerOf('hosted'), run.id, at)).toMatchObject({ status: 'done' });
    }
    return queued.map(({ query }) => `${query.provider} ${query.text}`).sort();
  };
  const link = () => `https://www.reddit.com/r/pools/comments/${randomWord()}`;

  it('searches the next phrase at each run and starts over at the end, each from where it left off', async () => {
    const { now, workspaceId, searchId, phrases } = await rotating();
    const first = nextSlot(now, '1h');
    const asked = [await round(searchId, now, [link()])];
    for (const hour of [0, 1, 2]) asked.push(await round(searchId, plus(first, hour), [link()]));
    expect(asked).toEqual([0, 1, 2, 0].map(index => [`perplexity ${phrases[index]}`]));
    // The first turn of each looks back over the search's look-back, and the next goes on from there, each with two days before for posts listed late.
    const runs = await runsOf((await queriesOf(searchId)).find(query => query.text === phrases[0])!.id);
    expect(runs.map(run => [run.since, run.until])).toEqual([[plus(now, -24 - 48), now], [plus(now, -48), plus(first, 2)]]);
    expect(await creditBalance(db, workspaceId)).toBe(1_000 - 4);
  });

  it('asks every engine for the same phrase, once at each time, and the free sources for all of them', async () => {
    const { now, searchId, phrases } = await rotating({ routes: [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'brave', sites: ['reddit'] }] });
    expect(await round(searchId, now, [link()])).toEqual([`brave ${phrases[0]}`, `perplexity ${phrases[0]}`]);
    expect(await round(searchId, new Date(now.getTime() + 60_000))).toEqual([]);
    const free = (await freeQueriesOf(searchId)).filter(query => query.provider === 'hackernews');
    expect(free.map(query => query.text).sort()).toEqual([...phrases].sort());
    for (const query of free) expect(await runsOf(query.id)).toHaveLength(1);
  });

  it('shares no paid query with a search that asks the same, so it is charged for its own turns alone', async () => {
    const { now, workspaceId, searchId, phrases } = await rotating();
    const other = await newWorkspace();
    await grant(other, 1_000);
    const every = await saveSearch(db, captureLogs().logger, keysOf('hosted'), other, search({ phrases }), now);
    const [mine, theirs] = [await queriesOf(searchId), await queriesOf(every)];
    expect(mine.filter(query => theirs.some(({ id }) => id === query.id))).toEqual([]);
    await round(searchId, now);
    for (const { run } of await waiting(every)) {
      standIn.answer(pathOf('perplexity'), perplexityAnswer());
      await runOnce(runnerOf('hosted'), run.id, now);
    }
    expect([await creditBalance(db, workspaceId), await creditBalance(db, other)]).toEqual([999, 997]);
  });

  it('makes the first run as soon as the search can take it, not at its next time', async () => {
    const { now, workspaceId, searchId, phrases } = await rotating({}, 0);
    expect(await round(searchId, now)).toEqual([]);
    await grant(workspaceId, 10);
    const minute = (count: number) => new Date(now.getTime() + count * 60_000);
    expect(await round(searchId, minute(1), [link()])).toEqual([`perplexity ${phrases[0]}`]);
    expect(await round(searchId, minute(2))).toEqual([]);
  });

  it('leaves the first turn of a paused search alone, and makes it as soon as the search is resumed', async () => {
    const { now, workspaceId, searchId, phrases } = await rotating({ frequency: '7d' });
    const minute = (count: number) => new Date(now.getTime() + count * 60_000);
    await pauseSearch(db, captureLogs().logger, workspaceId, searchId, { paused: true, now });
    const { logger, lines } = captureLogs();
    await dispatchRuns(db, logger, keysOf('hosted'), minute(1));
    const asked = (await queriesOf(searchId)).map(query => query.id);
    expect(lines().filter(line => asked.includes(String(line.queryId)))).toEqual([]);
    await pauseSearch(db, captureLogs().logger, workspaceId, searchId, { paused: false, now: minute(2) });
    expect(await round(searchId, minute(2), [link()])).toEqual([`perplexity ${phrases[0]}`]);
  });

  it('runs a free source it shares with another search while it is paused before its first turn', async () => {
    const { now, workspaceId, searchId, phrases } = await rotating();
    await pauseSearch(db, captureLogs().logger, workspaceId, searchId, { paused: true, now });
    const other = await newWorkspace();
    await grant(other, 10);
    await saveSearch(db, captureLogs().logger, keysOf('hosted'), other, search({ phrases }), now);
    const at = nextSlot(now, '15m');
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), at);
    const shared = (await freeQueriesOf(searchId)).filter(query => query.provider === 'hackernews');
    expect(await Promise.all(shared.map(async query => (await runsOf(query.id)).filter(run => run.searchId === null).length))).toEqual([1, 1, 1]);
  });

  it('keeps the turn when a run searched nothing', async () => {
    const { now, workspaceId, searchId, phrases } = await rotating();
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const [skipped] = await waiting(searchId);
    await db.delete(creditEntries).where(eq(creditEntries.workspaceId, workspaceId));
    expect(await runOnce(runnerOf('hosted'), skipped!.run.id, now)).toMatchObject({ status: 'skipped' });
    await grant(workspaceId, 10);
    expect(await round(searchId, nextSlot(now, '1h'), [link()])).toEqual([`perplexity ${phrases[0]}`]);
  });

  it('tries a phrase whose run failed once more before the next, on that engine alone', async () => {
    const { now, searchId, phrases } = await rotating({ routes: [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'brave', sites: ['reddit'] }] });
    const first = nextSlot(now, '1h');
    const asked: string[][] = [];
    for (const at of [now, first, plus(first, 1)]) asked.push(await round(searchId, at, [link()], ['brave']));
    expect(asked).toEqual([[0, 0], [0, 1], [1, 2]].map(([brave, perplexity]) => [`brave ${phrases[brave!]}`, `perplexity ${phrases[perplexity!]}`]));
  });

  it('tries a failed phrase once more at each of its turns, however many of its turns failed before', async () => {
    const { now, searchId, phrases } = await rotating({ phrases: [newPhrase(), newPhrase()] });
    const first = nextSlot(now, '1h');
    const asked: string[][] = [];
    for (const [index, ends] of ['fails', 'fails', 'fails', 'finds', 'fails', 'fails', 'fails', 'fails', 'fails'].entries()) asked.push(await round(searchId, index === 0 ? now : plus(first, index - 1), [link()], ends === 'fails' ? ['perplexity'] : []));
    expect(asked).toEqual([0, 0, 1, 1, 0, 0, 1, 1, 0].map(index => [`perplexity ${phrases[index]}`]));
  });

  it('rotates phrases written with capitals and extra spaces', async () => {
    const { now, searchId } = await rotating({ phrases: ['Need a  POOL one', 'Pool   Builder two'].map(phrase => `${phrase} ${randomWord()}`) });
    const first = nextSlot(now, '1h');
    const asked = [...(await round(searchId, now, [link()])), ...(await round(searchId, first, [link()])), ...(await round(searchId, plus(first, 1), [link()]))];
    expect(asked).toEqual([expect.stringContaining('need a pool one'), expect.stringContaining('pool builder two'), expect.stringContaining('need a pool one')]);
  });

  it('never waits longer than lets each phrase come round within 30 days', async () => {
    const { now, searchId, phrases } = await rotating({ frequency: '7d' });
    expect(await round(searchId, now)).toEqual([`perplexity ${phrases[0]}`]);
    expect(await round(searchId, nextSlot(now, '7d'))).toEqual([`perplexity ${phrases[1]}`]);
  });

  it('waits longer when a turn finds nothing, without passing over a phrase', async () => {
    const { now, searchId, phrases } = await rotating();
    const slot = new Date(nextSlot(now, '1h').getTime() - HOUR_MS);
    const ran: [number, string[]][] = [];
    for (let hour = 0; hour <= 14; hour += 1) {
      const asked = await round(searchId, hour === 0 ? now : plus(slot, hour));
      if (asked.length > 0) ran.push([hour, asked]);
    }
    expect(ran).toEqual([[0, [`perplexity ${phrases[0]}`]], [2, [`perplexity ${phrases[1]}`]], [6, [`perplexity ${phrases[2]}`]], [14, [`perplexity ${phrases[0]}`]]]);
  });

  it('goes on with the rotation when phrases are added, and each goes on where it was when rotation is turned off', async () => {
    const { now, workspaceId, searchId, wanted, phrases } = await rotating();
    const first = nextSlot(now, '1h');
    await round(searchId, now, [link()]);
    const added = newPhrase();
    const update = (input: Partial<NewSearch>, at: Date) => updateSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, searchId, { ...wanted, ...input }, at);
    await update({ phrases: [added, ...phrases] }, new Date(now.getTime() + 60_000));
    expect(await round(searchId, new Date(now.getTime() + 120_000))).toEqual([]);
    expect(await round(searchId, first, [link()])).toEqual([`perplexity ${added}`]);
    expect(await round(searchId, plus(first, 1), [link()])).toEqual([`perplexity ${phrases[1]}`]);
    await update({ rotates: false }, new Date(plus(first, 1).getTime() + 60_000));
    expect(await round(searchId, new Date(plus(first, 1).getTime() + 120_000))).toEqual(phrases.map(phrase => `perplexity ${phrase}`).sort());
  });

  it('goes on with the next phrase after an edit that changes every query', async () => {
    const { now, workspaceId, searchId, wanted, phrases } = await rotating();
    const first = nextSlot(now, '1h');
    await round(searchId, now, [link()]);
    await round(searchId, first, [link()]);
    await updateSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, searchId, { ...wanted, exclusions: ['hiring'] }, plus(first, 1));
    expect(await round(searchId, plus(first, 1), [link()])).toEqual([`perplexity ${phrases[2]}`]);
    expect(await round(searchId, plus(first, 2), [link()])).toEqual([`perplexity ${phrases[0]}`]);
  });

  it('starts from where a phrase left off when rotation is turned on, if that is before the look-back', async () => {
    const { now, workspaceId, searchId, wanted, phrases } = await rotating({ rotates: false, lookBack: '1h' });
    const later = plus(now, 5);
    await updateSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, searchId, { ...wanted, rotates: true }, later);
    expect(await round(searchId, later)).toEqual([`perplexity ${phrases[0]}`]);
    const [run] = await runsOf((await queriesOf(searchId)).find(query => query.text === phrases[0])!.id);
    expect(run!.since).toEqual(plus(now, -48));
  });

  it('goes on from where each phrase left off on the workspace’s own keys once it has the lifetime plan', async () => {
    const { now, workspaceId, searchId, phrases } = await rotating();
    await round(searchId, now, [link()]);
    await saveOwnKey(workspaceId);
    const moved = plus(now, 1);
    await db.transaction(async tx => {
      await tx.update(workspaces).set({ lifetimeAt: moved }).where(eq(workspaces.id, workspaceId));
      await moveSearches(tx, captureLogs().logger, workspaceId, true, moved);
    });
    const covered = Object.fromEntries((await queriesOf(searchId)).map(query => [query.text, query.coveredUntil]));
    const unsearched = new Date(now.getTime() - DAY_MS);
    expect(covered).toEqual({ [phrases[0]!]: now, [phrases[1]!]: unsearched, [phrases[2]!]: unsearched });
    expect(await round(searchId, moved, [link()])).toEqual([`perplexity ${phrases[1]}`]);
  });

  it('refuses more phrases than can each be searched within 30 days', async () => {
    const save = (count: number) => saveSearch(db, captureLogs().logger, keysOf('hosted'), randomUUID(), search({ rotates: true, frequency: '7d', phrases: Array.from({ length: count }, newPhrase) }), nextNow());
    await expect(save(4)).rejects.toThrow(/rotates more phrases than can each be searched within 30 days/);
  });

  it('refuses an edit that leaves more phrases than can each be searched within 30 days, and keeps the search as it was', async () => {
    const { now, workspaceId, searchId, wanted } = await rotating({ phrases: Array.from({ length: 4 }, newPhrase) });
    const saved = async () => ({ search: await searchesOf(db, captureLogs().logger, workspaceId), queries: (await queriesOf(searchId)).map(query => query.id).sort() });
    const before = await saved();
    const edit = (frequency: '1d' | '7d') => updateSearch(db, captureLogs().logger, keysOf('hosted'), workspaceId, searchId, { ...wanted, frequency }, plus(now, 1));
    await expect(edit('7d')).rejects.toThrow(/rotates more phrases than can each be searched within 30 days/);
    expect(await saved()).toEqual(before);
    expect(await edit('1d')).toBe(true);
  });
});

describe('a run tried again', () => {
  it('counts what Claude refused in an attempt that failed, so a run whose every find went unscored charges nothing', async () => {
    const { now, workspaceId, runId } = await queued();
    const answer = perplexityAnswer(...Array.from({ length: SCORES_AT_A_TIME + 2 }, () => `https://www.reddit.com/r/pools/comments/${randomUUID()}/`));
    const refusal = claudeAnswer('', { stop_reason: 'refusal' });
    standIn.answer(pathOf('perplexity'), answer);
    let asked = 0;
    claude.respond(MESSAGES_PATH, () => ((asked += 1) > SCORES_AT_A_TIME ? claudeDown : refusal));
    await expect(runOnce(runnerOf('hosted'), runId, now)).rejects.toThrow('Claude answered 529');
    const before = claude.received().length;
    claude.respond(MESSAGES_PATH, () => refusal);
    standIn.answer(pathOf('perplexity'), answer);
    expect(await runOnce(runnerOf('hosted'), runId, now)).toMatchObject({ status: 'done', finds: 0, error: `Left unscored: ${SCORES_AT_A_TIME + 2}` });
    answerScores(claude);
    expect(claude.received()).toHaveLength(before + 2);
    expect(await creditBalance(db, workspaceId)).toBe(10);
  });
});

describe('runs on Apify', () => {
  it('charges an Apify run by the site of each call', async () => {
    const now = nextNow();
    const workspaceId = await newWorkspace();
    await grant(workspaceId, 20);
    const searchId = await saveSearch(db, captureLogs().logger, runnerOf('hosted').keys, workspaceId, search({ routes: [{ provider: 'apify', sites: ['indeed', 'reddit'] }] }), now);
    const [query] = await queriesOf(searchId);
    await dispatchRuns(db, captureLogs().logger, keysOf('hosted'), now);
    const [run] = await runsOf(query!.id);
    for (const actor of ['valig~indeed-jobs-scraper', 'clearpath~reddit-search-scraper']) standIn.answer(`${pathOf('apify')}${actor}/run-sync-get-dataset-items`, { status: 201, body: [] });
    expect(await runOnce(runnerOf('hosted'), run!.id, now)).toMatchObject({ status: 'done' });
    expect(await creditBalance(db, workspaceId)).toBe(20 - 3 - 11);
    expect(await usedBy(searchId)).toMatchObject([{ calls: 2, credits: 14 }]);
  });
});
