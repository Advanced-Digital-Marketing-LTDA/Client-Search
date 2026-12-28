import { and, eq, sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { creditBalance, OPENINGS_HOLD } from '../billing/credits.js';
import { single } from '../db/rows.js';
import { creditEntries, jobs, mapSearches, openings, usageDays, workspaces } from '../db/schema.js';
import { jobHandlers } from '../jobs/kinds.js';
import type { ResultsContext } from '../map/results.js';
import { deleteMapSearch, OPENINGS_JOB, OPENINGS_REASON, runAgain, type OwnSearch } from '../map/searches.js';
import type { KeySettings } from '../providers/keys.js';
import { NO_EMAILS } from '../testing/alerts.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '../testing/claude-stand-in.js';
import { appConnection } from '../testing/database.js';
import { newWorkspace } from '../testing/finds.js';
import { captureLogs } from '../testing/log-capture.js';
import { answerJobs, jobAd, jobsAnswer, JOBS_PATH } from '../testing/prismcrawl.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { stoppingClock } from '../testing/stopping-clock.js';
import { runOpeningsSearch } from './runs.js';
import { addOpeningsSearch, creditsFor } from './searches.js';

const { db, pool } = appConnection('clientsearch-test-openings');
let outside: SearchStandIn;
beforeAll(async () => {
  outside = await startSearchStandIn();
});
afterAll(async () => {
  await outside.close();
  await pool.end();
});

/** The employers each search shows, ten on a page. One whose name starts with "Staff" fills a position on contract. */
let onGoogle: (search: string) => string[] = () => [];
const adAt = (company: string) => jobAd({ company });
beforeEach(() => {
  onGoogle = () => [];
  answerJobs(outside, ({ query, next_page_token: from = '0' }) => {
    const [all, start] = [onGoogle(query), Number(from)];
    return jobsAnswer(all.slice(start, start + 10).map(adAt), all.length > start + 10 ? String(start + 10) : '');
  });
  outside.respond(MESSAGES_PATH, request => {
    const { ads } = claudeRequest(request).input as { ads: { number: number; company: string }[] };
    return claudeAnswer({ ads: ads.map(({ number, company }) => ({ number, hires: company.startsWith('Staff') ? ['contractor'] : ['freelancer'], rightWork: true, rightBusiness: true, remote: true, business: 'dental clinic', pay: null, daysAgo: company.startsWith('Undated') ? null : 3, summary: 'Wants a website.' })) });
  });
});

const NOW = new Date('2983-12-22T15:00:00.000Z');
const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
const hosted: KeySettings = { mode: 'hosted', appKeys: { prismcrawl: { apiKey: 'crawl' }, anthropic: { apiKey: 'sk-ant' } }, sealKey: Buffer.alloc(32, 7) };
const contextOf = (overrides: Partial<ResultsContext> = {}): ResultsContext => ({ db, logger: captureLogs().logger, keys: hosted, endpoint: outside.endpoints.openings, claude: outside.origin, signal: new AbortController().signal, patience: { timeoutMs: 2_000, retryWaitMs: 1, readingMs: 10_000 }, clock: () => NOW, ...overrides });
const wanted = { kind: 'web design', businessTypes: ['dental clinic'], country: 'us', words: ['freelance web designer jobs'] };

async function funded(credits = 1_000) {
  const { id } = await newWorkspace(db);
  await db.insert(creditEntries).values({ workspaceId: id, amount: credits, reason: 'test grant' });
  return id;
}
async function begun(workspaceId: string, words = wanted.words) {
  const added = await addOpeningsSearch(contextOf(), workspaceId, { ...wanted, words });
  if (typeof added === 'string') throw new Error(`Not begun: ${added}`);
  return { workspaceId, source: 'jobs' as const, searchId: added.id };
}
const searchOf = async ({ searchId }: OwnSearch) => single(await db.select().from(mapSearches).where(eq(mapSearches.id, searchId)));
const taken = async ({ searchId }: OwnSearch) => single(await db.delete(jobs).where(and(eq(jobs.kind, OPENINGS_JOB), sql`${jobs.payload}->>'searchId' = ${searchId}`)).returning()).payload;
const run = async (own: OwnSearch, context = contextOf()) => runOpeningsSearch(context, await taken(own));
const listed = (workspaceId: string) => db.select().from(openings).where(eq(openings.workspaceId, workspaceId)).orderBy(openings.company);
const employers = async (workspaceId: string) => (await listed(workspaceId)).map(({ company }) => company);
const spent = async (workspaceId: string) => 1_000 - (await creditBalance(db, workspaceId));
const checked = () => outside.received().filter(({ path }) => path === MESSAGES_PATH).map(request => (claudeRequest(request).input as { ads: { company: string }[] }).ads.map(({ company }) => company));

afterEach(async () => {
  await db.delete(openings).where(eq(openings.seenAt, NOW));
});

describe('a search for job openings', () => {
  it('puts the openings on the list with what Claude says of each, and charges for the pages it read', async () => {
    onGoogle = () => ['Bright Dental', 'Staff Dental'];
    const workspaceId = await funded();
    const own = await begun(workspaceId);
    const reasons = (reason: string) => db.select({ amount: creditEntries.amount }).from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, reason)));
    expect(await reasons(OPENINGS_HOLD)).toEqual([{ amount: -3 }]);
    await run(own);
    expect(await listed(workspaceId)).toMatchObject([{ searchId: own.searchId, title: 'Freelance web designer', company: 'Bright Dental', location: 'Austin, TX', url: 'https://www.linkedin.com/jobs/view/1', board: 'LinkedIn', hires: ['freelancer'], business: 'dental clinic', pay: null, summary: 'Wants a website.', postedAt: later(-3), status: 'new', createdAt: NOW, seenAt: NOW }]);
    expect(await searchOf(own)).toMatchObject({ source: 'jobs', place: 'United States', businessTypes: ['dental clinic'], words: wanted.words, most: 30, outcome: 'done', added: 1, calls: 1, taken: 1, runId: null });
    expect(await reasons(OPENINGS_HOLD)).toEqual([]);
    expect(await reasons(OPENINGS_REASON)).toEqual([{ amount: -1 }]);
    expect(await db.select().from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toMatchObject([{ provider: 'openings', calls: 1, credits: 1 }]);
    expect(claudeRequest(outside.received().findLast(({ path }) => path === MESSAGES_PATH)!).context).toEqual({ service: 'web design', businessTypes: ['dental clinic'], country: 'United States' });
  });

  it('looks in the country of a search made with a town, not in the town', async () => {
    onGoogle = () => ['Bright Dental'];
    const added = await addOpeningsSearch(contextOf(), await funded(), { ...wanted, country: 'br' });
    if (typeof added === 'string') throw new Error(`Not begun: ${added}`);
    const { id, workspaceId } = single(await db.update(mapSearches).set({ place: 'Recife, PE' }).where(eq(mapSearches.id, added.id)).returning());
    await run({ workspaceId, source: 'jobs', searchId: id });
    const [asked, claude] = outside.received().slice(-2);
    expect(JSON.parse(asked!.body)).toEqual({ query: 'freelance web designer jobs', country: 'br', device: 'desktop', zero_trace: true });
    expect(claudeRequest(claude!).context).toEqual({ service: 'web design', businessTypes: ['dental clinic'], country: 'Brazil' });
  });

  it('lists every opening once and takes a credit for each page, never more than it held', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.nat(35), { minLength: 1, maxLength: 3 }), async sizes => {
        const words = sizes.map((_, at) => `search ${at}`);
        onGoogle = search => Array.from({ length: sizes[words.indexOf(search)]! }, (_, at) => `Clinic ${at}`);
        const workspaceId = await funded();
        await run(await begun(workspaceId, words));
        expect(await employers(workspaceId)).toEqual(Array.from({ length: Math.min(30, Math.max(...sizes)) }, (_, at) => `Clinic ${at}`).toSorted());
        const pages = sizes.reduce((sum, size) => sum + Math.min(3, Math.max(1, Math.ceil(size / 10))), 0);
        expect(await spent(workspaceId)).toBe(pages);
        expect(pages).toBeLessThanOrEqual(creditsFor({ words }));
      }),
      { numRuns: 10 }
    );
  });

  it('has Claude check only ads the workspace does not have, and notes that the others were seen again', async () => {
    onGoogle = () => ['Bright Dental'];
    const [workspaceId, other] = [await funded(), await funded()];
    const own = await begun(workspaceId);
    await run(own);
    await run(await begun(other));
    await db.update(openings).set({ status: 'hidden' }).where(eq(openings.workspaceId, workspaceId));
    onGoogle = () => ['Bright Dental', 'New Dental'];
    await runAgain(contextOf(), own);
    await run(own, contextOf({ clock: () => later(1) }));
    expect(checked().at(-1)).toEqual(['New Dental']);
    expect(await listed(workspaceId)).toMatchObject([{ company: 'Bright Dental', status: 'hidden', createdAt: NOW, seenAt: later(1) }, { company: 'New Dental', status: 'new', createdAt: later(1) }]);
    expect(await listed(other)).toMatchObject([{ company: 'Bright Dental', status: 'new', seenAt: NOW }]);
    expect(await searchOf(own)).toMatchObject({ added: 1 });
  });

  it('keeps the openings of the searches that were read, and takes credits for those alone', async () => {
    const workspaceId = await funded();
    const own = await begun(workspaceId, ['bad', 'good']);
    answerJobs(outside, ({ query }) => (query === 'bad' ? { status: 400, body: {} } : jobsAnswer([jobAd()])));
    await run(own);
    expect(await searchOf(own)).toMatchObject({ outcome: 'partial', added: 1, taken: 1 });
    expect(await spent(workspaceId)).toBe(1);
  });

  it.each([
    ['PrismCrawl refuses the key', { path: JOBS_PATH, status: 401 }, { outcome: 'key-refused', calls: 0 }, 'PrismCrawl answered 401'],
    ['PrismCrawl cannot make the search', { path: JOBS_PATH, status: 400 }, { outcome: 'no-place', calls: 0 }, 'PrismCrawl cannot make this search'],
    ['Claude refuses the key', { path: MESSAGES_PATH, status: 401 }, { outcome: 'key-refused', calls: 1 }, 'Claude answered 401'],
    ['Claude turns the request down', { path: MESSAGES_PATH, status: 400 }, { outcome: 'failed', calls: 1 }, 'Claude answered 400']
  ] as const)('keeps nothing and takes no credits when %s', async (_, { path, status }, ended, message) => {
    onGoogle = () => ['Bright Dental'];
    const workspaceId = await funded();
    const own = await begun(workspaceId);
    outside.respond(path, () => ({ status, body: { type: 'error', error: { type: 'authentication_error', message: 'x' } } }));
    await expect(run(own)).rejects.toThrow(message);
    expect(await searchOf(own)).toMatchObject({ ...ended, added: 0, taken: 0, runId: null });
    expect(await listed(workspaceId)).toEqual([]);
    expect(await spent(workspaceId)).toBe(0);
  });

  it('keeps its openings when it is deleted, and none it finds after that', async () => {
    onGoogle = () => ['Bright Dental'];
    const workspaceId = await funded();
    const own = await begun(workspaceId);
    await run(own);
    await deleteMapSearch(contextOf(), own);
    expect(await listed(workspaceId)).toMatchObject([{ company: 'Bright Dental', searchId: null }]);
    const gone = await begun(workspaceId);
    answerJobs(outside, () => ({ ...jobsAnswer([jobAd({ company: 'Late Dental' })]), after: deleteMapSearch(contextOf(), gone).then(() => undefined) }));
    await run(gone);
    expect(await employers(workspaceId)).toEqual(['Bright Dental']);
    expect(await spent(workspaceId)).toBe(1);
  });

  it('needs the credits of every page it may read', async () => {
    const words = ['one', 'two'];
    expect(creditsFor({ words })).toBe(6);
    expect(await addOpeningsSearch(contextOf(), await funded(5), { ...wanted, words })).toBe('no-credits');
    const enough = await funded(6);
    await begun(enough, words);
    expect(await creditBalance(db, enough)).toBe(0);
  });

  it('gives no date to an opening whose ad shows none', async () => {
    onGoogle = () => ['Undated Dental'];
    const workspaceId = await funded();
    await run(await begun(workspaceId));
    expect(await listed(workspaceId)).toMatchObject([{ company: 'Undated Dental', postedAt: null }]);
  });

  it('keeps an opening once when another search finds it while Claude checks it', async () => {
    onGoogle = () => ['Bright Dental'];
    const workspaceId = await funded();
    const [slow, quick] = [await begun(workspaceId), await begun(workspaceId)];
    const checks = Promise.withResolvers<void>();
    let calls = 0;
    const opening = claudeAnswer({ ads: [{ number: 1, hires: ['agency'], rightWork: true, rightBusiness: true, remote: true, business: null, pay: null, daysAgo: null, summary: 'Wants a website.' }] });
    outside.respond(MESSAGES_PATH, () => {
      if ((calls += 1) > 1) return opening;
      void run(quick).then(checks.resolve, checks.reject);
      return { ...opening, after: checks.promise };
    });
    await run(slow);
    expect(await employers(workspaceId)).toEqual(['Bright Dental']);
    expect([await searchOf(slow), await searchOf(quick)]).toMatchObject([{ outcome: 'done', added: 0 }, { outcome: 'done', added: 1 }]);
  });

  it('keeps nothing and takes no credits whichever step of it fails', async () => {
    onGoogle = () => ['Bright Dental'];
    const whole = stoppingClock(NOW, 0);
    await run(await begun(await funded()), contextOf({ clock: whole.clock }));
    expect(whole.reads()).toBeGreaterThan(3);
    for (let step = 1; step <= whole.reads(); step += 1) {
      const workspaceId = await funded();
      const own = await begun(workspaceId);
      await expect(run(own, contextOf({ clock: stoppingClock(NOW, step).clock })), `step ${step}`).rejects.toThrow('The clock stopped');
      expect(await searchOf(own), `step ${step}`).toMatchObject({ outcome: 'failed', added: 0, taken: 0, runId: null });
      expect(await listed(workspaceId)).toEqual([]);
      expect(await spent(workspaceId)).toBe(0);
    }
  });

  it('is run by the worker', async () => {
    onGoogle = () => ['Bright Dental'];
    const workspaceId = await funded();
    const own = await begun(workspaceId);
    await jobHandlers(db, { keys: hosted, endpoints: outside.endpoints, claude: outside.origin } as never, NO_EMAILS, null)[OPENINGS_JOB]!(await taken(own), { job: {} as never, logger: captureLogs().logger, now: NOW, signal: new AbortController().signal });
    expect(await employers(workspaceId)).toEqual(['Bright Dental']);
    // Seen today, which no other test sweeps.
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  });
});
