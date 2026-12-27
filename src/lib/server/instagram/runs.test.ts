import { randomUUID } from 'node:crypto';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MapOutcome } from '../../map.js';
import { creditBalance, INSTAGRAM_HOLD } from '../billing/credits.js';
import { single } from '../db/rows.js';
import { businesses, creditEntries, jobs, mapSearches, providerKeys, usageDays, workspaceBusinesses, workspaces } from '../db/schema.js';
import { jobHandlers } from '../jobs/kinds.js';
import { deleteMapSearch, endRun, INSTAGRAM_JOB, INSTAGRAM_REASON, LOST_MS, runAgain, type OwnSearch } from '../map/searches.js';
import { saveProviderKey, type KeySettings } from '../providers/keys.js';
import { NO_EMAILS } from '../testing/alerts.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '../testing/claude-stand-in.js';
import { appConnection } from '../testing/database.js';
import { newWorkspace } from '../testing/finds.js';
import { whileHeld } from '../testing/locks.js';
import { captureLogs } from '../testing/log-capture.js';
import { answerAsPrismCrawl, resultsAnswer, RESULTS_PATH, type AskedResults } from '../testing/prismcrawl.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import type { ResultsContext } from '../map/results.js';
import { runInstagramSearch } from './runs.js';
import { addInstagramSearch, creditsFor } from './searches.js';

const { db, pool } = appConnection('clientsearch-test-instagram');
let outside: SearchStandIn;
beforeAll(async () => {
  outside = await startSearchStandIn();
});
afterAll(async () => {
  await outside.close();
  await pool.end();
});

/** A profile as Google shows it, whose text says whether it is of the kind looked for. */
const profile = (handle: string, { name = `Shop ${handle}`, says = 'print shop' } = {}) => ({ url: `https://www.instagram.com/${handle}/`, title: name === '' ? `(@${handle}) • Instagram photos and videos` : `${name} (@${handle}) • Instagram photos and videos`, snippet: says });
/** The accounts of a word's pages, ten on each. */
let onGoogle: (word: string) => ReturnType<typeof profile>[] = () => [];
const wordIn = ({ query }: AskedResults) => /^site:instagram\.com (.+) Austin, TX$/.exec(query)![1]!;
beforeEach(() => {
  onGoogle = () => [];
  answerAsPrismCrawl(outside, asked => {
    const all = onGoogle(wordIn(asked));
    return resultsAnswer(all.slice(asked.start, asked.start + 10), all.length > asked.start + 10);
  });
  outside.respond(MESSAGES_PATH, request => {
    const { companies } = claudeRequest(request).input as { companies: { number: number; text: string }[] };
    return claudeAnswer({ companies: companies.map(({ number, text }) => ({ number, rightKind: text.includes('print shop'), place: 'unsaid', city: text.includes('downtown') ? 'Austin' : null })) });
  });
});

const NOW = new Date('2981-12-22T15:00:00.000Z');
const sealKey = Buffer.alloc(32, 7);
const hosted: KeySettings = { mode: 'hosted', appKeys: { prismcrawl: { apiKey: 'crawl' }, anthropic: { apiKey: 'sk-ant' } }, sealKey };
const contextOf = (overrides: Partial<ResultsContext> = {}, logs = captureLogs()): ResultsContext => ({ db, logger: logs.logger, keys: hosted, endpoint: outside.endpoints.prismcrawl, claude: outside.origin, signal: new AbortController().signal, patience: { timeoutMs: 2_000, retryWaitMs: 1, readingMs: 10_000 }, clock: () => NOW, ...overrides });
const wanted = { kind: 'print shop', place: 'Austin, TX', country: 'us', words: ['dtf'] };

async function funded(credits = 1_000) {
  const { id } = await newWorkspace(db);
  await db.insert(creditEntries).values({ workspaceId: id, amount: credits, reason: 'test grant' });
  return id;
}
async function begun(workspaceId: string, fields: Partial<typeof wanted> = {}) {
  const added = await addInstagramSearch(contextOf(), workspaceId, { ...wanted, ...fields });
  if (typeof added === 'string') throw new Error(`Not begun: ${added}`);
  return { workspaceId, source: 'instagram' as const, searchId: added.id };
}
const searchOf = async ({ searchId }: OwnSearch) => single(await db.select().from(mapSearches).where(eq(mapSearches.id, searchId)));
/** Takes the job queued for a search off the queue, and returns what it holds. */
const taken = async ({ searchId }: OwnSearch) => single(await db.delete(jobs).where(and(eq(jobs.kind, INSTAGRAM_JOB), sql`${jobs.payload}->>'searchId' = ${searchId}`)).returning()).payload;
const run = async (own: OwnSearch, context = contextOf()) => runInstagramSearch(context, await taken(own));
const companies = (workspaceId: string) => db.select({ handle: businesses.sourceId, name: businesses.name, phone: businesses.phone, email: businesses.email, city: businesses.city }).from(workspaceBusinesses).innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId)).where(and(eq(workspaceBusinesses.workspaceId, workspaceId), eq(businesses.source, 'instagram'))).orderBy(businesses.sourceId);
const handles = async (workspaceId: string) => (await companies(workspaceId)).map(({ handle }) => handle);
const entries = ({ workspaceId, reason }: { workspaceId: string; reason: string }) => db.select({ amount: creditEntries.amount }).from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, reason)));
const spent = async (workspaceId: string) => 1_000 - (await creditBalance(db, workspaceId));
const handle = () => `s${randomUUID().replaceAll('-', '').slice(0, 20)}`;

describe('a search of Instagram', () => {
  it('puts the companies of the kind on the list with what Google shows of each, and charges for the pages it read', async () => {
    const [kong, plain, fan] = [`a${handle()}`, `b${handle()}`, handle()];
    onGoogle = word => (word === 'dtf' ? [profile(kong), profile(fan, { says: 'fan page' })] : [profile(kong, { name: 'Kong', says: 'print shop downtown, +1 512-555-0147, hi@kong.example' }), profile(plain, { name: '' })]);
    const workspaceId = await funded();
    const own = await begun(workspaceId);
    expect(await entries({ workspaceId, reason: INSTAGRAM_HOLD })).toEqual([{ amount: -6 }]);
    await run(own);
    expect(await companies(workspaceId)).toEqual([
      { handle: kong, name: 'Kong', phone: '+1 512-555-0147', email: 'hi@kong.example', city: 'Austin' },
      { handle: plain, name: plain, phone: null, email: null, city: null }
    ]);
    expect(await searchOf(own)).toMatchObject({ source: 'instagram', words: ['dtf'], country: 'us', most: 60, outcome: 'done', added: 2, calls: 2, taken: 2, runId: null, holdId: null, ranAt: NOW });
    expect(await entries({ workspaceId, reason: INSTAGRAM_HOLD })).toEqual([]);
    expect(await entries({ workspaceId, reason: INSTAGRAM_REASON })).toEqual([{ amount: -2 }]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toMatchObject([{ provider: 'prismcrawl', calls: 2, credits: 2, postsFetched: 0, day: '2981-12-22' }]);
    expect(outside.received().filter(({ path }) => path === RESULTS_PATH).map(({ headers, body }) => [headers['x-api-key'], (JSON.parse(body) as AskedResults).gl])).toEqual([['crawl', 'us'], ['crawl', 'us']]);
  });

  it('lists every account Google shows for any word once, and never takes more credits than it held', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.nat(45), { minLength: 1, maxLength: 4 }), fc.nat(10), async (sizes, shared) => {
        const both = Array.from({ length: shared }, handle);
        const pages = new Map(sizes.map((size, at) => [`word ${at}`, [...both, ...Array.from({ length: size }, handle)]]));
        onGoogle = word => pages.get(word)!.map(each => profile(each));
        const workspaceId = await funded();
        const [kind, ...words] = pages.keys();
        const own = await begun(workspaceId, { kind, words });
        await run(own);
        const shown = [...pages.values()].flatMap(all => all.slice(0, 30));
        expect(await handles(workspaceId)).toEqual([...new Set(shown)].toSorted());
        const reads = [...pages.values()].reduce((sum, all) => sum + Math.min(3, Math.max(1, Math.ceil(all.length / 10))), 0);
        expect(await spent(workspaceId)).toBe(reads);
        expect(reads).toBeLessThanOrEqual(creditsFor({ kind: kind!, words }));
      }),
      { numRuns: 12 }
    );
  });

  it('has Claude check only the companies the workspace does not have, and leaves where it stands with those it has', async () => {
    const [known, fresh] = [`a${handle()}`, `b${handle()}`];
    onGoogle = () => [profile(known)];
    const [workspaceId, other] = [await funded(), await funded()];
    const own = await begun(workspaceId, { words: [] });
    await run(own);
    await db.update(workspaceBusinesses).set({ status: 'hidden' }).where(eq(workspaceBusinesses.workspaceId, workspaceId));
    onGoogle = () => [profile(known), profile(fresh)];
    expect(await runAgain(contextOf(), own)).toEqual({ kind: 'print shop', place: 'Austin, TX' });
    await run(own);
    const asked = () => (claudeRequest(outside.received().findLast(({ path }) => path === MESSAGES_PATH)!).input as { companies: unknown[] }).companies.length;
    expect(asked()).toBe(1);
    expect(await searchOf(own)).toMatchObject({ added: 1, calls: 1 });
    expect(await db.select({ status: workspaceBusinesses.status }).from(workspaceBusinesses).where(eq(workspaceBusinesses.workspaceId, workspaceId)).orderBy(workspaceBusinesses.status)).toEqual([{ status: 'new' }, { status: 'hidden' }]);
    await run(await begun(other, { words: [] }));
    expect(asked()).toBe(2);
    expect(await handles(other)).toEqual([known, fresh]);
  });

  it('keeps what an account showed before when a later search shows less, and takes what is new', async () => {
    const shop = handle();
    const search = async (shown: ReturnType<typeof profile>) => {
      onGoogle = () => [shown];
      const workspaceId = await funded();
      await run(await begun(workspaceId, { words: [] }));
      return companies(workspaceId);
    };
    const full = { handle: shop, name: 'Kong', phone: '+1 512-555-0147', email: 'hi@kong.example', city: 'Austin' };
    expect(await search(profile(shop, { name: 'Kong', says: 'print shop downtown, +1 512-555-0147, hi@kong.example' }))).toEqual([full]);
    expect(await search(profile(shop, { name: '' }))).toEqual([full]);
    expect(await search(profile(shop, { name: 'Kong Prints', says: 'print shop +1 512-555-0199 new@kong.example' }))).toEqual([{ ...full, name: 'Kong Prints', phone: '+1 512-555-0199', email: 'new@kong.example' }]);
  });

  it('ends without a call to Claude when Google shows nothing', async () => {
    const workspaceId = await funded();
    const own = await begun(workspaceId, { words: [] });
    const before = outside.received().filter(({ path }) => path === MESSAGES_PATH).length;
    await run(own);
    expect(outside.received().filter(({ path }) => path === MESSAGES_PATH)).toHaveLength(before);
    expect(await searchOf(own)).toMatchObject({ outcome: 'done', added: 0, calls: 1, taken: 1 });
  });
});

describe('a search of Instagram that breaks off', () => {
  /** Expects a run to have kept no company and taken no credits, with `calls` on the usage page, those of a Google search that was read. */
  const expectNothingKept = async (own: OwnSearch, outcome: MapOutcome, calls: number) => {
    expect(await searchOf(own)).toMatchObject({ outcome, added: 0, calls, taken: 0, runId: null });
    expect(await db.select({ provider: usageDays.provider, calls: usageDays.calls, credits: usageDays.credits }).from(usageDays).where(eq(usageDays.workspaceId, own.workspaceId))).toEqual(calls === 0 ? [] : [{ provider: 'prismcrawl', calls, credits: 0 }]);
    expect(await spent(own.workspaceId)).toBe(0);
    expect(await handles(own.workspaceId)).toEqual([]);
  };

  it('keeps nothing and takes no credits, but counts the page read before, when PrismCrawl refuses the key', async () => {
    const own = await begun(await funded(), { words: [] });
    answerAsPrismCrawl(outside, ({ start }) => (start === 0 ? resultsAnswer([profile(handle())], true) : { status: 402, body: {} }));
    await expect(run(own)).rejects.toThrow('PrismCrawl answered 402');
    await expectNothingKept(own, 'key-refused', 1);
  });

  it('keeps nothing and takes no credits when PrismCrawl gives no page', async () => {
    const own = await begun(await funded());
    answerAsPrismCrawl(outside, () => ({ status: 503, body: {} }));
    await expect(run(own)).rejects.toThrow('PrismCrawl answered 503');
    await expectNothingKept(own, 'failed', 0);
  });

  it.each([
    ['is not answered', 1, { status: 503, body: {} }],
    ['has no link to Instagram', 2, resultsAnswer([{ url: 'https://google.com/goto?url=CAES', title: 'Kong', snippet: '' }])]
  ])('keeps the companies of the words that were read, takes credits for those alone, and says that some were not, when a page %s', async (_, calls, failure) => {
    const [shop, workspaceId] = [handle(), await funded()];
    const own = await begun(workspaceId);
    answerAsPrismCrawl(outside, asked => (wordIn(asked) === 'dtf' ? failure : resultsAnswer([profile(shop)])));
    await run(own);
    expect(await searchOf(own)).toMatchObject({ outcome: 'partial', added: 1, calls, taken: 1, runId: null, holdId: null });
    expect(await handles(workspaceId)).toEqual([shop]);
    expect(await spent(workspaceId)).toBe(1);
  });

  it('names what broke off, the search and its source, in the log', async () => {
    const own = await begun(await funded());
    const logs = captureLogs();
    answerAsPrismCrawl(outside, () => ({ status: 503, body: {} }));
    await expect(run(own, contextOf({}, logs))).rejects.toThrow('PrismCrawl answered 503');
    expect(logs.lines().filter(({ level }) => level === 50)).toMatchObject([{ msg: 'Business search failed', source: 'instagram', searchId: own.searchId, err: { message: 'PrismCrawl answered 503' } }]);
  });

  it.each([
    [401, 'key-refused'],
    [404, 'key-refused'],
    [400, 'failed']
  ] as const)('keeps nothing and takes no credits, but counts the pages read, when Claude answers %i', async (status, outcome) => {
    onGoogle = () => [profile(handle())];
    const workspaceId = await funded();
    const own = await begun(workspaceId);
    outside.respond(MESSAGES_PATH, () => ({ status, body: { type: 'error', error: { type: status === 404 ? 'not_found_error' : 'x', message: 'x' } } }));
    await expect(run(own)).rejects.toThrow();
    await expectNothingKept(own, outcome, 2);
  });

  it('does nothing once its search is deleted, and keeps nothing it finds after that', async () => {
    onGoogle = () => [profile(handle())];
    const workspaceId = await funded();
    const [early, late] = [await begun(workspaceId), await begun(workspaceId)];
    const payload = await taken(early);
    await deleteMapSearch(contextOf(), early);
    const before = outside.received().length;
    await runInstagramSearch(contextOf(), payload);
    expect(outside.received()).toHaveLength(before);
    const deleted = Promise.withResolvers<void>();
    let calls = 0;
    answerAsPrismCrawl(outside, () => {
      if ((calls += 1) === 1) void deleteMapSearch(contextOf(), late).then(() => deleted.resolve(), deleted.reject);
      return { ...resultsAnswer([profile(handle())]), after: deleted.promise };
    });
    await run(late);
    expect(await handles(workspaceId)).toEqual([]);
    expect(await spent(workspaceId)).toBe(0);
  });

  it('keeps nothing and takes no credits whichever step of it fails', async () => {
    onGoogle = () => [profile(handle())];
    // Each step of a run reads the time, so a clock that stops at one breaks the run there.
    const failingAt = (step: number) => {
      let reads = 0;
      const clock = () => {
        if ((reads += 1) === step) throw new Error('The clock stopped');
        return NOW;
      };
      return { context: contextOf({ clock }), reads: () => reads };
    };
    const whole = failingAt(0);
    await run(await begun(await funded()), whole.context);
    expect(whole.reads()).toBeGreaterThan(1);
    const counted: number[] = [];
    for (let step = 1; step <= whole.reads(); step += 1) {
      const workspaceId = await funded();
      const own = await begun(workspaceId);
      await expect(run(own, failingAt(step).context), `step ${step}`).rejects.toThrow('The clock stopped');
      counted.push((await searchOf(own)).calls);
      await expectNothingKept(own, 'failed', counted.at(-1)!);
    }
    // No page is counted before Google is read, and each is from then on.
    expect([...new Set(counted)]).toEqual([0, 2]);
  });

  it('adds nothing to the next run when it comes late', async () => {
    onGoogle = () => [profile(handle())];
    const workspaceId = await funded();
    const own = await begun(workspaceId, { words: [] });
    const payload = (await taken(own)) as { searchId: string; runId: string };
    const next = async () => {
      await endRun({ db, logger: captureLogs().logger, now: NOW }, payload, 'lost');
      await runAgain(contextOf(), own);
      return searchOf(own);
    };
    const begunNext = Promise.withResolvers<Awaited<ReturnType<typeof next>>>();
    answerAsPrismCrawl(outside, () => {
      void next().then(begunNext.resolve, begunNext.reject);
      return { ...resultsAnswer([profile(handle())]), after: begunNext.promise.then(() => undefined) };
    });
    await runInstagramSearch(contextOf(), payload);
    expect(await searchOf(own)).toEqual(await begunNext.promise);
    expect(await entries({ workspaceId, reason: INSTAGRAM_HOLD })).toEqual([{ amount: -3 }]);
    expect(await handles(workspaceId)).toEqual([]);
  });

  it.each([
    ['is deleted', (own: SQL | undefined) => db.delete(providerKeys).where(own)],
    ['can no longer be read', (own: SQL | undefined) => db.update(providerKeys).set({ sealed: Buffer.from('x') }).where(own)]
  ])('says to look at the keys when Claude’s %s while Google is read', async (_, lose) => {
    const { id: workspaceId } = await newWorkspace(db);
    await db.update(workspaces).set({ lifetimeAt: NOW }).where(eq(workspaces.id, workspaceId));
    for (const provider of ['prismcrawl', 'anthropic'] as const) await saveProviderKey(db, captureLogs().logger, sealKey, workspaceId, provider, { apiKey: 'own' }, NOW);
    const own = await begun(workspaceId, { words: [] });
    answerAsPrismCrawl(outside, () => ({ ...resultsAnswer([profile(handle())]), after: Promise.resolve(lose(and(eq(providerKeys.workspaceId, workspaceId), eq(providerKeys.provider, 'anthropic')))).then(() => undefined) }));
    await expect(run(own)).rejects.toThrow();
    expect(await searchOf(own)).toMatchObject({ outcome: 'key-refused', added: 0, runId: null });
    expect(await handles(workspaceId)).toEqual([]);
  });

  it('makes no call and gives its credits back when the keys it began on are the user’s own now', async () => {
    const workspaceId = await funded();
    const own = await begun(workspaceId);
    await db.update(workspaces).set({ lifetimeAt: NOW }).where(eq(workspaces.id, workspaceId));
    for (const provider of ['prismcrawl', 'anthropic'] as const) await saveProviderKey(db, captureLogs().logger, sealKey, workspaceId, provider, { apiKey: 'own' }, NOW);
    const before = outside.received().length;
    await run(own);
    expect(outside.received()).toHaveLength(before);
    expect(await searchOf(own)).toMatchObject({ outcome: 'key-refused', taken: 0 });
    expect(await spent(workspaceId)).toBe(0);
  });

  it('runs on the keys of a lifetime workspace without credits, needs both, and stops when one is gone', async () => {
    const shop = handle();
    onGoogle = () => [profile(shop)];
    const { id: workspaceId } = await newWorkspace(db);
    await db.update(workspaces).set({ lifetimeAt: NOW }).where(eq(workspaces.id, workspaceId));
    const save = (provider: 'prismcrawl' | 'anthropic') => saveProviderKey(db, captureLogs().logger, sealKey, workspaceId, provider, { apiKey: 'own' }, NOW);
    await save('prismcrawl');
    expect(await addInstagramSearch(contextOf(), workspaceId, wanted)).toBe('no-key');
    await save('anthropic');
    const own = await begun(workspaceId);
    await run(own);
    const [searched, checked] = [RESULTS_PATH, MESSAGES_PATH].map(path => outside.received().findLast(request => request.path === path)!.headers);
    expect([searched!['x-api-key'], checked!.authorization]).toEqual(['own', 'Bearer own']);
    expect(await searchOf(own)).toMatchObject({ outcome: 'done', added: 1, taken: 0 });
    expect(await creditBalance(db, workspaceId)).toBe(0);
    await runAgain(contextOf(), own);
    await db.update(workspaces).set({ lifetimeAt: null }).where(eq(workspaces.id, workspaceId));
    await run(own);
    expect(await searchOf(own)).toMatchObject({ outcome: 'key-refused' });
  });
});

describe('beginning a search of Instagram', () => {
  it('needs the credits of every page it may read, and looks for each word once', async () => {
    expect(creditsFor(wanted)).toBe(6);
    const [poor, enough] = [await funded(5), await funded(6)];
    expect(await addInstagramSearch(contextOf(), poor, wanted)).toBe('no-credits');
    const own = await begun(enough, { words: ['Print  Shop', 'dtf'] });
    expect(await creditBalance(db, enough)).toBe(0);
    expect((await searchOf(own)).words).toEqual(['dtf']);
  });

  it('begins one run, and holds its credits once, when it is asked for twice at the same time', async () => {
    const workspaceId = await funded();
    const own = await begun(workspaceId);
    await run(own);
    const left = await creditBalance(db, workspaceId);
    const waiting = appConnection('clientsearch-instagram-waiter');
    try {
      const second = await whileHeld(db, { first: tx => runAgain(contextOf({ db: tx as typeof db }), own), waiter: 'clientsearch-instagram-waiter', table: workspaces, later: () => runAgain(contextOf({ db: waiting.db }), own) });
      expect(second).toBe('busy');
      expect(await creditBalance(db, workspaceId)).toBe(left - 6);
      await taken(own);
    } finally {
      await waiting.pool.end();
    }
  });
});

describe('the worker’s Instagram jobs', () => {
  const work = (kind: string, payload: unknown, now: Date) => jobHandlers(db, { keys: hosted, endpoints: outside.endpoints, claude: outside.origin } as never, NO_EMAILS, null)[kind]!(payload, { job: {} as never, logger: captureLogs().logger, now, signal: new AbortController().signal });

  it('ask again, a moment later, for a page PrismCrawl did not answer with', async () => {
    const own = await begun(await funded(), { words: [] });
    const asked: number[] = [];
    answerAsPrismCrawl(outside, () => (asked.push(performance.now()) === 1 ? { status: 503, body: {} } : resultsAnswer([profile(handle())])));
    await work(INSTAGRAM_JOB, await taken(own), NOW);
    expect(await searchOf(own)).toMatchObject({ outcome: 'done', added: 1, calls: 1 });
    expect(asked).toHaveLength(2);
    expect(asked[1]! - asked[0]!).toBeGreaterThan(1_000);
  });

  it('run a search, and end one whose server stopped, giving its credits back', async () => {
    onGoogle = () => [profile(handle())];
    const workspaceId = await funded();
    const own = await begun(workspaceId, { words: [] });
    await work(INSTAGRAM_JOB, await taken(own), NOW);
    expect(await searchOf(own)).toMatchObject({ outcome: 'done', added: 1 });
    // Before any run of another test file, since this ends every one that is late.
    const then = new Date('1989-01-01T00:00:00.000Z');
    const [waiting, lost] = [await begun(workspaceId), await begun(workspaceId)];
    await taken(lost);
    for (const each of [waiting, lost]) await db.update(mapSearches).set({ progressedAt: new Date(then.getTime() - LOST_MS) }).where(eq(mapSearches.id, each.searchId));
    await work('lost-map-searches', {}, then);
    expect(await searchOf(lost)).toMatchObject({ outcome: 'lost', runId: null });
    expect((await searchOf(waiting)).runId).not.toBeNull();
    expect(await entries({ workspaceId, reason: INSTAGRAM_HOLD })).toEqual([{ amount: -6 }]);
    await deleteMapSearch(contextOf(), waiting);
  });
});
