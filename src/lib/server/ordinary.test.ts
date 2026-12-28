import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { markDone, undoDone } from './actions.js';
import { ClaudeDeclined, ClaudeKeyRefused, ClaudeUnavailable } from './ai/claude.js';
import { creditBalance } from './billing/credits.js';
import { communityWith, guarded, lockOf, locksOf, ordinaryFirst, ordinaryNeeded, setRatio, setStealth } from './communities.js';
import { clientDays, clients, clientTasks, communities, communityPosts, creditEntries, expiredFinds, usageDays, workspaceFinds, workspaces, finds } from './db/schema.js';
import { mostPerCall } from '../search/estimate.js';
import { jobHandlers } from './jobs/kinds.js';
import { clientIn, dismissPost, dropLostRefreshes, findTaskPosts, lookForm, LOOK_AGAIN_MS, LOOK_CALLS, ordinaryTasks, POSTS_REASON, POSTS_SHOWN, POSTS_TO_CHOOSE, postsOf, postsService, REFRESH_LOST_MS, refreshPosts, TASK_POSTS_JOB, type RefreshContext, waitingElsewhere } from './ordinary.js';
import { saveProviderKey, type KeySettings } from './providers/keys.js';
import type { ProviderId } from './providers/registry.js';
import { CREDITS, findLink } from './runner/plan.js';
import { SEARCH_ENDPOINTS, type SearchProviderId } from './search/adapter.js';
import { looksForAny, SearchStopped } from './search/run.js';
import { SOURCE_ENDPOINTS } from './sources/source.js';
import { NO_EMAILS } from './testing/alerts.js';
import { saveModels } from './ai/models.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from './testing/claude-stand-in.js';
import { addPost, joinAt } from './testing/communities.js';
import { appConnection } from './testing/database.js';
import { newFind, newWorkspace, newWorkspaceFind } from './testing/finds.js';
import { unseen } from './testing/jobs.js';
import { sessionsWaitingForLock, whileHeld } from './testing/locks.js';
import { captureLogs } from './testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from './testing/search-stand-in.js';
import { OPENERS } from './talk.js';

const { db, pool } = appConnection();
let outside: SearchStandIn;
beforeAll(async () => {
  outside = await startSearchStandIn();
  // Each search makes a few calls: those a test queues no answer for find nothing.
  outside.respond(PERPLEXITY, () => found());
  outside.respond(BRAVE, () => ({ body: { type: 'search', web: { results: [] } } }));
});
afterAll(async () => {
  await outside.close();
  await pool.end();
});

// So far ahead that no other test's worker takes a search running here for a lost one.
const NOW = new Date('2985-12-22T15:00:00.000Z');
const after = (ms: number) => new Date(NOW.getTime() + ms);
const quiet = () => captureLogs().logger;
const PERPLEXITY = '/perplexity/search';
const BRAVE = '/brave/res/v1/web/search';
const sealKey = Buffer.alloc(32, 7);
const hosted: KeySettings = { mode: 'hosted', appKeys: { perplexity: { apiKey: 'pplx' }, anthropic: { apiKey: 'claude' } }, sealKey };
const contextOf = (overrides: Partial<RefreshContext> = {}, logs = captureLogs()): RefreshContext => ({ db, logger: logs.logger, keys: hosted, claude: outside.origin, search: outside.endpoints, timeoutMs: 5_000, signal: new AbortController().signal, clock: () => NOW, ...overrides });

/** Perplexity's answer with these posts of r/pools. */
const found = (...ids: string[]) => ({ body: { results: ids.map(id => ({ title: `Post ${id}`, url: `https://www.reddit.com/r/pools/comments/${id}/?utm_source=x`, snippet: `Why, ask 512-555-0147? ${id}`, date: '2985-12-20' })) } });
const pick = (...posts: number[]) => claudeAnswer({ posts: posts.map(post => ({ post, summary: `Asks ${post}.` })) });

interface Own {
  workspaceId: string;
  communityId: string;
}
/** The credits one search takes on Perplexity. */
const LOOK = LOOK_CALLS * CREDITS.perplexity.perCall;
/** For how many searches a workspace has credits. */
const looksLeft = async (workspaceId: string) => (await creditBalance(db, workspaceId)) / LOOK;
/** A workspace with r/pools and the credits for this many searches. */
async function newCommunity(looks = 5): Promise<Own> {
  const { id: workspaceId } = await newWorkspace(db);
  if (looks > 0) await db.insert(creditEntries).values({ workspaceId, amount: looks * LOOK, reason: 'test grant' });
  return { workspaceId, communityId: await joinAt(db, workspaceId) };
}
const refresh = (context: RefreshContext, { workspaceId, communityId }: Own, keyword: string | null = null) => refreshPosts(context, { workspaceId, communityId, keyword });
const reasons = async (workspaceId: string) => (await db.select({ reason: creditEntries.reason }).from(creditEntries).where(eq(creditEntries.workspaceId, workspaceId)).orderBy(creditEntries.reason)).map(({ reason }) => reason);
const usageOf = (workspaceId: string) => db.select({ day: usageDays.day, provider: usageDays.provider, calls: usageDays.calls, credits: usageDays.credits }).from(usageDays).where(eq(usageDays.workspaceId, workspaceId));
const rowOf = async (communityId: string) => (await db.select().from(communities).where(eq(communities.id, communityId)))[0]!;
const titles = async ({ workspaceId, communityId }: Own) => (await postsOf(db, quiet(), workspaceId, communityId)).toAnswer.map(({ title }) => title);
const comment = { type: 'comment', clientId: null, ownUrl: null } as const;

describe('refreshPosts', () => {
  it('adds the posts Claude picks, for the credits of its calls, and never one the workspace has', async () => {
    const { workspaceId, communityId } = await newCommunity();
    const buyer = await newFind(db);
    const link = findLink(`https://www.reddit.com/r/pools/comments/${buyer.id}/`);
    await db.update(finds).set(link).where(eq(finds.id, buyer.id));
    await db.insert(workspaceFinds).values({ workspaceId, findId: buyer.id });
    // Another workspace's find is none of this one's.
    const theirs = await newFind(db);
    await db.update(finds).set(findLink('https://www.reddit.com/r/pools/comments/c/')).where(eq(finds.id, theirs.id));
    await db.insert(workspaceFinds).values({ workspaceId: (await newWorkspace(db)).id, findId: theirs.id });
    outside.answer(PERPLEXITY, found('a', buyer.id));
    outside.answer(PERPLEXITY, found('b', 'a'));
    outside.answer(PERPLEXITY, found('c'));
    outside.answer(MESSAGES_PATH, pick(3, 1, 1, 4, 0));
    const logs = captureLogs();
    expect(await refresh(contextOf({}, logs), { workspaceId, communityId })).toEqual({ added: 2 });
    const queries = outside.received().slice(-1 - LOOK_CALLS, -1).map(({ body }) => (JSON.parse(body) as { query: string }).query);
    expect(new Set(queries).size).toBe(LOOK_CALLS);
    for (const query of queries) expect(OPENERS.map(opener => `pools ${opener}`)).toContain(query);
    const asked = claudeRequest(outside.received().at(-1)!);
    expect(asked.context).toEqual({ community: 'r/pools', topic: null });
    expect(asked).toMatchObject({ model: 'claude-haiku-5-5', input: { posts: [{ number: 1, title: 'Post a', text: 'Why, ask [phone]? a' }, { number: 2, title: 'Post b' }, { number: 3, title: 'Post c' }] } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, skipped: 3, msg: 'Picks of ordinary posts skipped: they name no post or one picked before, or their summary is empty or too long' }));
    expect(logs.raw()).not.toMatch(/Post a|Asks 1/);
    const { toAnswer, waiting } = await postsOf(db, quiet(), workspaceId, communityId);
    expect(waiting).toBe(2);
    expect(toAnswer).toHaveLength(2);
    expect(toAnswer).toContainEqual({ id: expect.any(String), url: 'https://www.reddit.com/r/pools/comments/a/', title: 'Post a', summary: 'Asks 1.', publishedAt: new Date('2985-12-20T00:00:00Z'), foundAt: NOW });
    expect(await looksLeft(workspaceId)).toBe(4);
    expect(await db.select({ amount: creditEntries.amount, reason: creditEntries.reason }).from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, POSTS_REASON)))).toEqual([{ amount: -LOOK, reason: POSTS_REASON }]);
    expect(await rowOf(communityId)).toMatchObject({ refreshingAt: null, refreshedAt: NOW });

    // Neither one on the list nor one taken off it comes back, and with nothing new Claude is not asked.
    await dismissPost({ db, logger: quiet(), now: NOW }, { workspaceId, postId: toAnswer.find(({ title }) => title === 'Post a')!.id });
    const before = outside.received().length;
    outside.answer(PERPLEXITY, found('a', 'c'));
    expect(await refresh(contextOf(), { workspaceId, communityId })).toEqual({ added: 0 });
    expect(outside.received()).toHaveLength(before + LOOK_CALLS);
    expect(await refresh(contextOf(), { workspaceId, communityId })).toEqual({ added: 0 });
    expect(await titles({ workspaceId, communityId })).toEqual(['Post c']);
    expect(await looksLeft(workspaceId)).toBe(2);
    expect(await usageOf(workspaceId)).toEqual([{ day: '2985-12-22', provider: 'perplexity', calls: 3 * LOOK_CALLS, credits: 3 * LOOK }]);
  });

  it('adds a random choice of what Claude picks from all it found, each time, however many posts wait already', async () => {
    const ids = Array.from({ length: 24 }, (_, at) => `p${at}`);
    const own = await newCommunity(4);
    const chosen = async (picks: number[]) => {
      const had = await titles(own);
      outside.answer(PERPLEXITY, found(...ids));
      outside.answer(MESSAGES_PATH, pick(...picks));
      const { added } = (await refresh(contextOf(), own)) as { added: number };
      expect(claudeRequest(outside.received().at(-1)!)).toMatchObject({ input: { posts: { length: ids.length - had.length } } });
      const now = await titles(own);
      expect(now).toHaveLength(had.length + added);
      return now;
    };
    const first = await chosen(ids.map((_, at) => at + 1));
    expect(first).toHaveLength(POSTS_TO_CHOOSE);
    expect([...first].sort()).not.toEqual(ids.slice(0, POSTS_TO_CHOOSE).map(id => `Post ${id}`).sort());
    // Claude's picks are cut, not what it is asked about: its last ones count too.
    expect(await chosen([5, 6])).toHaveLength(POSTS_TO_CHOOSE + 2);
  });

  it('looks for other talk each time', async () => {
    const own = await newCommunity(12);
    const before = outside.received().length;
    for (let at = 0; at < 12; at += 1) expect(await refresh(contextOf(), own)).toEqual({ added: 0 });
    expect(new Set(outside.received().slice(before).map(({ body }) => (JSON.parse(body) as { query: string }).query)).size).toBeGreaterThan(LOOK_CALLS);
  });

  it('looks for a keyword when one is given, for the same credits, and has Claude pick by it', async () => {
    const own = await newCommunity(1);
    outside.answer(PERPLEXITY, found('a', 'b'));
    outside.answer(MESSAGES_PATH, pick(2));
    expect(await refresh(contextOf(), own, 'pool pumps')).toEqual({ added: 1 });
    const sent = outside.received().slice(-1 - LOOK_CALLS);
    const queries = sent.slice(0, -1).map(({ body }) => (JSON.parse(body) as { query: string }).query);
    expect(queries).toHaveLength(LOOK_CALLS);
    expect(queries).toContain('pools pool pumps');
    for (const query of queries) expect(['pools pool pumps', ...OPENERS.map(opener => `pools pool pumps ${opener}`)]).toContain(query);
    expect(claudeRequest(sent.at(-1)!).context).toEqual({ community: 'r/pools', topic: 'pool pumps' });
    expect(await titles(own)).toEqual(['Post b']);
    expect(await looksLeft(own.workspaceId)).toBe(0);
  });

  it('gives the credits back when the search service or Claude fails, and can be asked again at once', async () => {
    const own = await newCommunity(1);
    const expectNothingTaken = async () => {
      expect(await looksLeft(own.workspaceId)).toBe(1);
      expect(await rowOf(own.communityId)).toMatchObject({ refreshingAt: null, refreshedAt: null });
      expect(await titles(own)).toEqual([]);
    };
    outside.answer(PERPLEXITY, { status: 500, body: 'down' });
    await expect(refresh(contextOf(), own)).rejects.toThrow(SearchStopped);
    await expectNothingTaken();
    outside.answer(PERPLEXITY, found('a'));
    outside.answer(MESSAGES_PATH, { ...claudeAnswer({}), body: { ...(claudeAnswer({}).body as object), stop_reason: 'refusal' } });
    expect(await refresh(contextOf(), own)).toBe('declined');
    await expectNothingTaken();
    outside.answer(PERPLEXITY, found('a'));
    outside.answer(MESSAGES_PATH, { ...pick(1), delayMs: 2_000 });
    await expect(refresh(contextOf({ timeoutMs: 50 }), own)).rejects.toThrow(ClaudeUnavailable);
    await expectNothingTaken();
    outside.answer(PERPLEXITY, found('a'));
    outside.answer(MESSAGES_PATH, pick(1));
    expect(await refresh(contextOf(), own)).toEqual({ added: 1 });
    expect(await looksLeft(own.workspaceId)).toBe(0);
    const before = outside.received().length;
    expect(await refresh(contextOf(), own)).toBe('no-credits');
    expect(outside.received()).toHaveLength(before);
    expect(await rowOf(own.communityId)).toMatchObject({ refreshingAt: null });
  });

  it('runs once at a time for a community, until one is so old that its server must have stopped', async () => {
    const own = await newCommunity(1);
    outside.answer(PERPLEXITY, found('slow'));
    outside.answer(MESSAGES_PATH, { ...pick(1), delayMs: 800 });
    const before = outside.received().length;
    const logs = captureLogs();
    const first = refresh(contextOf({}, logs), own);
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + LOOK_CALLS + 1), { timeout: 5_000, interval: 5 });
    expect(await looksLeft(own.workspaceId)).toBe(0);
    expect(await refresh(contextOf({ clock: () => after(REFRESH_LOST_MS - 1) }), own)).toBe('busy');
    outside.answer(PERPLEXITY, found('next'));
    outside.answer(MESSAGES_PATH, pick(1));
    // The credit the lost one held pays for the next.
    const takeover = captureLogs();
    expect(await refresh(contextOf({ clock: () => after(REFRESH_LOST_MS) }, takeover), own)).toEqual({ added: 1 });
    expect(takeover.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'A search for ordinary posts was lost with its server; its credits are given back', ...own }));
    // The first one finds that it was taken over, and leaves what the later one did.
    expect(await first).toBe('lost');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Ordinary posts not kept: the search took so long that it counted as lost' }));
    expect(await titles(own)).toEqual(['Post next']);
    // The calls of the first were made too, though it took no credits.
    expect(await usageOf(own.workspaceId)).toEqual([{ day: '2985-12-22', provider: 'perplexity', calls: 2 * LOOK_CALLS, credits: LOOK }]);
    expect(await rowOf(own.communityId)).toMatchObject({ refreshingAt: null, refreshedAt: after(REFRESH_LOST_MS) });
    expect(await reasons(own.workspaceId)).toEqual(['ordinary posts', 'test grant']);
  });

  it('is not stopped by a late failure of a search it took over from', async () => {
    const own = await newCommunity();
    const before = outside.received().length;
    const caller = new AbortController();
    outside.answer(PERPLEXITY, { ...found('slow'), delayMs: 3_000 });
    const first = refresh(contextOf({ signal: caller.signal }), own);
    first.catch(() => undefined);
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + 1), { timeout: 5_000, interval: 5 });
    outside.answer(PERPLEXITY, found('next'));
    outside.answer(MESSAGES_PATH, { ...pick(1), delayMs: 800 });
    const second = refresh(contextOf({ clock: () => after(REFRESH_LOST_MS) }), own);
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + LOOK_CALLS + 2), { timeout: 5_000, interval: 5 });
    caller.abort(new Error('the user left'));
    await expect(first).rejects.toThrow();
    expect(await rowOf(own.communityId)).toMatchObject({ refreshingAt: after(REFRESH_LOST_MS) });
    expect(await second).toEqual({ added: 1 });
    expect(await reasons(own.workspaceId)).toEqual(['ordinary posts', 'test grant']);
  });

  it('never spends one credit on two communities searched at once', async () => {
    const own = await newCommunity(1);
    const elsewhere = await joinAt(db, own.workspaceId, 'https://www.reddit.com/r/plaster/comments/0');
    outside.answer(PERPLEXITY, found());
    const racing = appConnection('posts-race');
    try {
      let asked!: Promise<unknown[]>;
      await db.transaction(async tx => {
        await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, own.workspaceId)).for('update');
        asked = Promise.all([own.communityId, elsewhere].map(communityId => refresh(contextOf({ db: racing.db }), { ...own, communityId })));
        await expect.poll(() => sessionsWaitingForLock(db, 'posts-race', workspaces), { timeout: 5_000 }).toBe(2);
      });
      const answers = await asked;
      expect(answers).toContainEqual({ added: 0 });
      expect(answers).toContain('no-credits');
      expect(await looksLeft(own.workspaceId)).toBe(0);
    } finally {
      await racing.pool.end();
    }
  });

  it('takes the credits a call to its service takes, and none when fewer are left', async () => {
    const own = await newCommunity(0);
    const each = LOOK_CALLS * CREDITS.brave.perCall;
    await db.insert(creditEntries).values({ workspaceId: own.workspaceId, amount: 2 * each - 1, reason: 'test grant' });
    const keys = { ...hosted, appKeys: { brave: { apiKey: 'brave' }, anthropic: { apiKey: 'claude' } } };
    expect(await refresh(contextOf({ keys }), own)).toEqual({ added: 0 });
    expect(await creditBalance(db, own.workspaceId)).toBe(each - 1);
    expect(await refresh(contextOf({ keys }), own)).toBe('no-credits');
    expect(await creditBalance(db, own.workspaceId)).toBe(each - 1);
  });

  it('skips a pick whose summary cannot be kept, and gives the credits back when none of the picks can', async () => {
    const own = await newCommunity(2);
    const summarized = (...summaries: string[]) => claudeAnswer({ posts: summaries.map((summary, at) => ({ post: at + 1, summary })) });
    outside.answer(PERPLEXITY, found('a', 'b', 'c', 'd'));
    outside.answer(MESSAGES_PATH, summarized('x'.repeat(400), 'x'.repeat(401), '  ', ' Asks. '));
    const logs = captureLogs();
    expect(await refresh(contextOf({}, logs), own)).toEqual({ added: 2 });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, skipped: 2 }));
    expect((await postsOf(db, quiet(), own.workspaceId, own.communityId)).toAnswer.map(({ summary }) => summary).sort()).toEqual(['Asks.', 'x'.repeat(400)]);
    outside.answer(PERPLEXITY, found('e'));
    outside.answer(MESSAGES_PATH, pick(2, 0));
    expect(await refresh(contextOf(), own)).toBe('declined');
    expect(await looksLeft(own.workspaceId)).toBe(1);
    // None picked is an answer too: no post fits.
    outside.answer(PERPLEXITY, found('e'));
    outside.answer(MESSAGES_PATH, pick());
    expect(await refresh(contextOf(), own)).toEqual({ added: 0 });
    expect(await looksLeft(own.workspaceId)).toBe(0);
  });

  it('keeps no contact details that a summary repeats', async () => {
    const own = await newCommunity(1);
    outside.answer(PERPLEXITY, found('a', 'b'));
    outside.answer(MESSAGES_PATH, claudeAnswer({ posts: [{ post: 1, summary: '@poolguy asks for answers at ana@pools.example.' }, { post: 2, summary: `Asks. ${'@a '.repeat(131)}` }] }));
    // The second one is too long once its usernames are marks.
    expect(await refresh(contextOf(), own)).toEqual({ added: 1 });
    expect((await postsOf(db, quiet(), own.workspaceId, own.communityId)).toAnswer).toMatchObject([{ title: 'Post a', summary: '[username] asks for answers at [email].' }]);
  });

  it('leaves out a post the retention sweep deleted, and does not ask Claude about it', async () => {
    const own = await newCommunity(1);
    const swept = randomUUID();
    await db.insert(expiredFinds).values({ urlHash: findLink(`https://www.reddit.com/r/pools/comments/${swept}/`).urlHash, expiredAt: NOW });
    outside.answer(PERPLEXITY, found(swept));
    const before = outside.received().length;
    expect(await refresh(contextOf(), own)).toEqual({ added: 0 });
    expect(outside.received()).toHaveLength(before + LOOK_CALLS);
  });

  it('keeps no posts of a lost search once another was refused for too few credits', async () => {
    const own = await newCommunity(1);
    const before = outside.received().length;
    const held = Promise.withResolvers<void>();
    outside.answer(PERPLEXITY, { ...found('slow'), after: held.promise });
    outside.answer(MESSAGES_PATH, pick(1));
    const first = refresh(contextOf(), own);
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + 1), { timeout: 5_000, interval: 5 });
    const brave = { ...hosted, appKeys: { brave: { apiKey: 'brave' }, anthropic: { apiKey: 'claude' } } };
    try {
      expect(await refresh(contextOf({ keys: brave, clock: () => after(REFRESH_LOST_MS) }), own)).toBe('no-credits');
    } finally {
      held.resolve();
    }
    expect(await first).toBe('lost');
    expect(await titles(own)).toEqual([]);
    expect(await looksLeft(own.workspaceId)).toBe(1);
  });

  it('tells a community deleted meanwhile from a search that took too long', async () => {
    const own = await newCommunity(1);
    const before = outside.received().length;
    const logs = captureLogs();
    outside.answer(PERPLEXITY, { ...found(), delayMs: 500 });
    const asked = refresh(contextOf({}, logs), own);
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + 1), { timeout: 5_000, interval: 5 });
    await db.delete(workspaces).where(eq(workspaces.id, own.workspaceId));
    expect(await asked).toBe('missing');
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Ordinary posts not kept: their community was deleted meanwhile', ...own }));
  });

  it('fails, logged at error, when the credits cannot be given back, which the worker then does', async () => {
    const own = await newCommunity(1);
    const lost = appConnection('posts-lost-database');
    const logs = captureLogs();
    const before = outside.received().length;
    outside.answer(PERPLEXITY, found('a'));
    outside.answer(MESSAGES_PATH, { ...claudeAnswer('', { stop_reason: 'refusal' }), delayMs: 500 });
    const asked = refresh(contextOf({ db: lost.db }, logs), own).catch((err: unknown) => err);
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + LOOK_CALLS + 1), { timeout: 5_000, interval: 5 });
    await lost.pool.end();
    expect(await asked).toMatchObject({ constructor: AggregateError, errors: [expect.any(ClaudeDeclined), expect.any(Error)] });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, workspaceId: own.workspaceId, chargeId: expect.any(String), err: expect.anything() }));
    expect(await looksLeft(own.workspaceId)).toBe(0);
  });

  it('asks nothing for a community of another workspace or without the keys it needs', async () => {
    const [own, other] = [await newCommunity(), await newCommunity()];
    const before = outside.received().length;
    expect(await refresh(contextOf(), { ...own, communityId: other.communityId })).toBe('missing');
    expect(await refresh(contextOf({ keys: { ...hosted, appKeys: { anthropic: { apiKey: 'claude' }, xai: { apiKey: 'xai' } } } }), own)).toBe('no-search-key');
    expect(await refresh(contextOf({ keys: { ...hosted, appKeys: { perplexity: { apiKey: 'pplx' } } } }), own)).toBe('no-claude-key');
    expect(outside.received()).toHaveLength(before);
    expect(await looksLeft(own.workspaceId)).toBe(5);
    expect(await rowOf(other.communityId)).toMatchObject({ refreshingAt: null });
  });

  it('takes no credits on the workspace’s own keys, and picks with the model picked for them', async () => {
    const own = await newCommunity(0);
    const keys: KeySettings = { mode: 'self-hosted', appKeys: {}, sealKey };
    for (const provider of ['perplexity', 'anthropic'] as const) await saveProviderKey(db, quiet(), sealKey, own.workspaceId, provider, { apiKey: `own-${provider}` }, NOW);
    await saveModels(db, quiet(), own.workspaceId, { reading: { model: 'claude-sonnet-5-6', effort: 'medium' }, writing: { model: 'claude-opus-5-6', effort: 'low' } });
    outside.answer(PERPLEXITY, found('own'));
    outside.answer(MESSAGES_PATH, pick(1));
    expect(await refresh(contextOf({ keys }), own)).toEqual({ added: 1 });
    expect(claudeRequest(outside.received().at(-1)!)).toMatchObject({ model: 'claude-sonnet-5-6', output_config: { effort: 'medium' } });
    expect(outside.received().slice(-2).map(({ headers }) => headers.authorization)).toEqual(['Bearer own-perplexity', 'Bearer own-anthropic']);
    expect(await db.$count(creditEntries, eq(creditEntries.workspaceId, own.workspaceId))).toBe(0);
  });

  it('gives back what a stopped server held, through the worker’s job, and leaves a search that may still run', async () => {
    const started = new Date('1985-03-01T00:00:00.000Z');
    await unseen(db, async tx => {
      const { id: workspaceId } = await newWorkspace(tx as typeof db);
      const communityId = await joinAt(tx, workspaceId);
      await tx.insert(creditEntries).values([{ workspaceId, amount: 5, reason: 'test grant' }, { workspaceId, amount: -1, reason: 'ordinary posts hold', createdAt: started }, { workspaceId, amount: -1, reason: POSTS_REASON, createdAt: started }]);
      await tx.update(communities).set({ refreshingAt: started }).where(eq(communities.id, communityId));
      const runner = { keys: hosted, claude: outside.origin, search: SEARCH_ENDPOINTS, sources: SOURCE_ENDPOINTS, mastodonInstances: [] };
      const run = (now: Date) => jobHandlers(tx as typeof db, runner as never, NO_EMAILS, null)['lost-post-searches']!({}, { logger: quiet(), now } as never);
      const state = async () => [await creditBalance(tx, workspaceId), (await tx.select({ at: communities.refreshingAt }).from(communities).where(eq(communities.id, communityId)))[0]!.at];
      await run(new Date(started.getTime() + REFRESH_LOST_MS - 1));
      expect(await state()).toEqual([3, started]);
      await run(new Date(started.getTime() + REFRESH_LOST_MS));
      expect(await state()).toEqual([4, null]);
    });
  });

  it('leaves a search that ends while the worker looks for lost ones its charge, without either blocking the other', async () => {
    // Before any date of another test, since what is as old as this one is given back for good.
    const started = new Date('1950-01-01T00:00:00.000Z');
    const own = await newCommunity();
    const [hold] = await db.insert(creditEntries).values({ workspaceId: own.workspaceId, amount: -LOOK, reason: 'ordinary posts hold', createdAt: started }).returning({ id: creditEntries.id });
    await db.update(communities).set({ refreshingAt: started }).where(eq(communities.id, own.communityId));
    const worker = appConnection('posts-sweep');
    try {
      await whileHeld(db, {
        first: tx => tx.update(communities).set({ refreshingAt: null }).where(eq(communities.id, own.communityId)),
        waiter: 'posts-sweep',
        table: communities,
        later: () => dropLostRefreshes(worker.db, quiet(), new Date(started.getTime() + REFRESH_LOST_MS)),
        then: tx => tx.update(creditEntries).set({ reason: POSTS_REASON }).where(eq(creditEntries.id, hold!.id))
      });
      expect(await looksLeft(own.workspaceId)).toBe(4);
    } finally {
      await worker.pool.end();
    }
  });
});

describe('lookForm', () => {
  const words = fc.array(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 1, maxLength: 8 }).map(all => all.join(' '));
  const spaces = fc.stringMatching(/^[ \t]{0,3}$/);

  it('takes words of up to 100 characters without the spaces around them, and none as no keyword', async () => {
    await fc.assert(
      fc.property(spaces, fc.oneof(fc.constant(''), fc.stringMatching(/^[a-z]{95,105}$/), fc.stringMatching(/^[a-z]{1,20}$/)), spaces, (before, word, after) => {
        const { success, data } = lookForm.safeParse({ keyword: `${before}${word}${after}` });
        expect(success).toBe(word.length <= 100);
        if (success) expect(data).toEqual({ keyword: word === '' ? null : word });
      })
    );
  });

  it('refuses any words with a contact detail among them, and what holds no word', async () => {
    const detail = fc.constantFrom('@joe_doe', 'u/joe_doe', 'joe@example.com', 'https://example.com/joe', '+1 512 555 0147');
    await fc.assert(
      fc.property(words, detail, words, (before, contact, after) => {
        for (const keyword of [contact, `${before} ${contact}`, `${contact} ${after}`]) expect(lookForm.safeParse({ keyword }).success).toBe(false);
      })
    );
    await fc.assert(
      fc.property(fc.stringMatching(/^[?!.,;\u200b-]{1,20}$/), keyword => {
        expect(lookForm.safeParse({ keyword }).success).toBe(false);
      })
    );
  });
});

describe('postsService', () => {
  it('is one that takes the fewest credits of those with a key, first those that search one group, never one that looks only for people who hire', async () => {
    const { id } = await newWorkspace(db);
    const on = async (...providers: ProviderId[]) => postsService(db, quiet(), { ...hosted, appKeys: Object.fromEntries(providers.map(provider => [provider, { apiKey: 'key' }])) }, id);
    expect(await on('exa', 'brave', 'perplexity')).toEqual({ provider: 'perplexity', source: 'app', credits: 1 * LOOK_CALLS });
    expect(await on('exa', 'brave')).toEqual({ provider: 'brave', source: 'app', credits: 5 * LOOK_CALLS });
    expect(await on('youcom', 'dataforseo', 'brave')).toMatchObject({ provider: 'brave' });
    expect(await on('xai', 'gemini', 'anthropic')).toBeNull();
  });

  it('takes the fewest credits any of the keys allows, whichever they are', async () => {
    const { id } = await newWorkspace(db);
    const services = Object.keys(CREDITS) as SearchProviderId[];
    await fc.assert(
      fc.asyncProperty(fc.subarray(services), async withKey => {
        const picked = await postsService(db, quiet(), { ...hosted, appKeys: Object.fromEntries(withKey.map(provider => [provider, { apiKey: 'key' }])) }, id);
        const fit = withKey.filter(looksForAny);
        expect(picked?.credits).toBe(fit.length === 0 ? undefined : LOOK_CALLS * Math.min(...fit.map(provider => mostPerCall(CREDITS[provider].perCall))));
        if (picked) expect(fit).toContain(picked.provider);
      })
    );
  });
});

async function addFind({ workspaceId, communityId }: { workspaceId: string; communityId: string | null }) {
  const { id } = await newWorkspaceFind(db, workspaceId);
  await db.update(workspaceFinds).set({ communityId }).where(eq(workspaceFinds.findId, id));
  return id;
}

const POOLS = { key: 'reddit.com/r/pools', name: 'r/pools' };

/** Where each of these places counts: the two groups together, each subreddit alone. */
const COUNTS = { pools: 'reddit.com/r/pools', spas: 'reddit.com/r/spas', group: 'linkedin.com', other: 'linkedin.com' };

/** The sales replies among these steps where `at` counts, and the ordinary interactions since the last of them. */
function countedAt(at: keyof typeof COUNTS, steps: { sale: boolean; where: keyof typeof COUNTS }[]) {
  const there = steps.filter(({ where }) => COUNTS[where] === COUNTS[at]);
  return { replies: there.filter(({ sale }) => sale).length, ordinary: there.length - 1 - there.findLastIndex(({ sale }) => sale) };
}

describe('the lock of a find in stealth mode', () => {
  it('holds only finds of a community, not marked done, while stealth mode is on', async () => {
    const own = await newCommunity(0);
    const [find, elsewhere] = [await addFind(own), await addFind({ ...own, communityId: null })];
    const lock = (id: string, { workspaceId } = own) => lockOf(db, quiet(), workspaceId, id);
    expect(await lock(find)).toBeNull();
    await setStealth({ db, logger: quiet(), now: NOW }, own.workspaceId, true);
    expect(await lock(find)).toEqual({ id: own.communityId, name: 'r/pools', platform: POOLS, ratio: 9, ordinary: 0 });
    expect(await lock(elsewhere)).toBeNull();
    expect(await lock(find, await newCommunity(0))).toBeNull();
    await markDone({ db, logger: quiet(), now: NOW }, { workspaceId: own.workspaceId, findId: find }, comment);
    expect(await lock(find)).toBeNull();
    const next = await addFind(own);
    expect(await lock(next)).not.toBeNull();
    await setStealth({ db, logger: quiet(), now: NOW }, own.workspaceId, false);
    expect(await lock(next)).toBeNull();
  });

  it('opens exactly when the ordinary interactions in its subreddit, or anywhere on another platform, since the last sales reply there reach the ratio, whatever order things are done in', async () => {
    const steps = fc.array(fc.record({ sale: fc.boolean(), where: fc.constantFrom<keyof typeof COUNTS>('pools', 'spas', 'group', 'other') }), { maxLength: 9 });
    await fc.assert(
      fc.asyncProperty(steps, fc.integer({ min: 1, max: 4 }), async (done, ratio) => {
        const own = await newCommunity(0);
        const places = { pools: own, spas: { ...own, communityId: await joinAt(db, own.workspaceId, 'https://www.reddit.com/r/spas') }, group: { ...own, communityId: await joinAt(db, own.workspaceId, 'https://www.linkedin.com/groups/1') }, other: { ...own, communityId: await joinAt(db, own.workspaceId, 'https://www.linkedin.com/groups/2') } };
        for (const platform of new Set(Object.values(COUNTS))) await setRatio(db, quiet(), { ...own, platform, ratio });
        await setStealth({ db, logger: quiet(), now: NOW }, own.workspaceId, true);
        const waiting = { pools: await addFind(places.pools), group: await addFind(places.group) };
        for (const [at, { sale, where }] of done.entries()) {
          const target = sale ? { findId: await addFind(places[where]) } : { postId: await addPost(db, places[where], `p${at}`) };
          await markDone({ db, logger: quiet(), now: after(at) }, { workspaceId: own.workspaceId, ...target }, comment);
        }
        for (const at of ['pools', 'group'] as const) {
          const counted = countedAt(at, done);
          expect(await communityWith(db, quiet(), own.workspaceId, places[at].communityId)).toMatchObject(counted);
          expect((await lockOf(db, quiet(), own.workspaceId, waiting[at]))?.ordinary).toBe(counted.ordinary >= ratio ? undefined : counted.ordinary);
        }
      }),
      { numRuns: 25 }
    );
  });

  it('takes the link away from exactly the finds it holds, and says how many ordinary interactions each platform has', async () => {
    const own = await newCommunity(0);
    const elsewhere = { workspaceId: own.workspaceId, communityId: await joinAt(db, own.workspaceId, 'https://x.com/ana/status/1') };
    for (const platform of ['reddit.com/r/pools', 'x.com']) await setRatio(db, quiet(), { ...own, platform, ratio: 1 });
    const ids = { pools: await addFind(own), x: await addFind(elsewhere), loose: await addFind({ ...own, communityId: null }) };
    const listed = Object.entries(ids).map(([title, id]) => ({ id, title, url: `https://example.com/${title}` }));
    const shown = async () => (await guarded(db, quiet(), own.workspaceId, listed)).map(({ title, url, place }) => [title, url, place && `${place.platform.name} ${place.ordinary}/${place.ratio}`]);
    const open = (title: string) => [title, `https://example.com/${title}`, null];
    expect(await shown()).toEqual([open('pools'), open('x'), open('loose')]);
    await setStealth({ db, logger: quiet(), now: NOW }, own.workspaceId, true);
    expect(await shown()).toEqual([['pools', null, 'r/pools 0/1'], ['x', null, 'X 0/1'], open('loose')]);
    await markDone({ db, logger: quiet(), now: NOW }, { workspaceId: own.workspaceId, postId: await addPost(db, own, 'one') }, comment);
    expect(await shown()).toEqual([['pools', 'https://example.com/pools', 'r/pools 1/1'], ['x', null, 'X 0/1'], open('loose')]);
    await markDone({ db, logger: quiet(), now: after(1) }, { workspaceId: own.workspaceId, findId: ids.pools }, comment);
    expect((await shown())[0]).toEqual(open('pools'));
  });

  it('counts no post twice, and none taken off the list', async () => {
    const own = await newCommunity(0);
    const [first, second] = [await addPost(db, own, 'first'), await addPost(db, own, 'second')];
    const mark = (postId: string, { workspaceId } = own) => markDone({ db, logger: quiet(), now: NOW }, { workspaceId, postId }, comment);
    const dismiss = (postId: string, { workspaceId } = own) => dismissPost({ db, logger: quiet(), now: NOW }, { workspaceId, postId });
    const ordinary = async () => (await communityWith(db, quiet(), own.workspaceId, own.communityId))!.ordinary;
    expect([await mark(first), await mark(first)]).toEqual(['done', 'done']);
    expect(await ordinary()).toBe(1);
    expect(await dismiss(first)).toBe(false);
    expect(await dismiss(second, await newCommunity(0))).toBe(false);
    expect(await dismiss(second)).toBe(true);
    expect(await mark(second)).toBe('missing');
    expect(await mark(first, await newCommunity(0))).toBe('missing');
    expect(await ordinary()).toBe(1);
  });

  it('does not take a post off the list that is being marked done', async () => {
    const own = await newCommunity(0);
    const post = await addPost(db, own, 'both');
    const second = appConnection('posts-dismiss');
    try {
      expect(await whileHeld(db, { waiter: 'posts-dismiss', first: tx => markDone({ db: tx, logger: quiet(), now: NOW }, { workspaceId: own.workspaceId, postId: post }, comment), table: communityPosts, later: () => dismissPost({ db: second.db, logger: quiet(), now: NOW }, { workspaceId: own.workspaceId, postId: post }) })).toBe(false);
      expect((await postsOf(db, quiet(), own.workspaceId, own.communityId)).answered).toMatchObject([{ id: post }]);
      expect(await db.$count(communityPosts, and(eq(communityPosts.id, post), isNull(communityPosts.dismissedAt)))).toBe(1);
    } finally {
      await second.pool.end();
    }
  });
});

describe('what goes before sales tasks in stealth mode', () => {
  /** Does what sales replies in a workspace take, each a second after the one before. */
  function repliesIn(workspaceId: string) {
    let time = 0;
    const done = (target: { postId: string } | { findId: string }) => markDone({ db, logger: quiet(), now: after((time += 1)) }, { workspaceId, ...target }, comment);
    const answer = async (communityId: string) => done({ postId: await addPost(db, { workspaceId, communityId }, `p${time}`) });
    /** Answers ordinary posts until a find is unlocked, replies to it, and returns how many that took. */
    async function clear(communityId: string, findId: string): Promise<number> {
      let count = 0;
      for (; await lockOf(db, quiet(), workspaceId, findId); count += 1) await answer(communityId);
      await done({ findId });
      return count;
    }
    return { answer, clear };
  }

  interface Task {
    platform: string;
    communityId: string;
    findId: string;
  }
  /** Joins a community, answers `done` posts there, and gives it so many finds, which are the tasks returned. */
  async function workIn({ workspaceId, platform, url }: { workspaceId: string; platform: string; url: string }, { done, finds: wanted }: { done: number; finds: number }, answer: (communityId: string) => Promise<unknown>): Promise<Task[]> {
    const communityId = await joinAt(db, workspaceId, url);
    for (let count = 0; count < done; count += 1) await answer(communityId);
    const tasks = [];
    for (let count = 0; count < wanted; count += 1) tasks.push({ platform, communityId, findId: await addFind({ workspaceId, communityId }) });
    return tasks;
  }

  it('is the rest of a set before the next reply, and what replies to all tasks take is found by making them', async () => {
    // Two groups on LinkedIn, which share what is done there, and two subreddits, which do not.
    const places = [['linkedin.com', 'https://www.linkedin.com/groups/1'], ['linkedin.com', 'https://www.linkedin.com/groups/2'], ['reddit.com/r/pools', 'https://www.reddit.com/r/pools'], ['reddit.com/r/spas', 'https://www.reddit.com/r/spas']] as const;
    const names = { 'linkedin.com': 'LinkedIn', 'reddit.com/r/pools': 'r/pools', 'reddit.com/r/spas': 'r/spas' };
    const work = fc.tuple(...places.map(() => fc.record({ done: fc.integer({ min: 0, max: 3 }), finds: fc.integer({ min: 0, max: 2 }) })));
    const ratio = fc.integer({ min: 1, max: 3 });
    await fc.assert(
      fc.asyncProperty(work, fc.record({ 'linkedin.com': ratio, 'reddit.com/r/pools': ratio, 'reddit.com/r/spas': ratio }), fc.boolean(), async (each, ratios, stealth) => {
        const { id: workspaceId } = await newWorkspace(db);
        await setStealth({ db, logger: quiet(), now: NOW }, workspaceId, stealth);
        const { answer, clear } = repliesIn(workspaceId);
        const tasks: Task[] = [];
        for (const [at, [platform, url]] of places.entries()) tasks.push(...(await workIn({ workspaceId, platform, url }, each[at]!, answer)));
        for (const [platform, wanted] of Object.entries(ratios)) await setRatio(db, quiet(), { workspaceId, platform, ratio: wanted });
        const all = tasks.map(({ findId }) => findId);
        const [first, needed] = [await ordinaryFirst(db, quiet(), workspaceId, all), await ordinaryNeeded(db, quiet(), workspaceId, all)];
        for (const [platform, name] of Object.entries(names)) {
          const there = tasks.filter(task => task.platform === platform);
          const taken = [];
          for (const { communityId, findId } of there) taken.push(await clear(communityId, findId));
          const [next = 0, total] = [taken[0], taken.reduce((sum, count) => sum + count, 0)];
          expect(first.filter(line => line.key === platform)).toEqual(next > 0 ? [{ key: platform, name, left: next }] : []);
          for (const { communityId } of there) expect(needed.get(communityId)).toBe(total > 0 ? total : undefined);
        }
        expect([...needed.keys()].every(id => tasks.some(({ communityId }) => communityId === id))).toBe(true);
      }),
      { numRuns: 15 }
    );
  });

  it('lists each platform with locked finds once, with its newest posts to answer for the next reply and no more, and where to do it', async () => {
    const reddit = await newCommunity(0);
    const at = async (url: string) => ({ ...reddit, communityId: await joinAt(db, reddit.workspaceId, url) });
    const [own, spas, tiles] = [await at('https://www.linkedin.com/groups/pools'), await at('https://www.linkedin.com/groups/spas'), await at('https://www.linkedin.com/groups/tiles')];
    const [pool, spa, tile] = [{ id: own.communityId, name: 'LinkedIn group pools' }, { id: spas.communityId, name: 'LinkedIn group spas' }, { id: tiles.communityId, name: 'LinkedIn group tiles' }];
    const LINKEDIN = { key: 'linkedin.com', name: 'LinkedIn' };
    const setTo = (ratio: number) => setRatio(db, quiet(), { ...own, platform: 'linkedin.com', ratio });
    await setTo(3);
    await setStealth({ db, logger: quiet(), now: NOW }, own.workspaceId, true);
    const locked = [await addFind(own), await addFind(own), await addFind(tiles)];
    const [done] = [await addPost(db, own, 'done'), await addPost(db, own, 'old', { publishedAt: after(-3) }), await addPost(db, spas, 'new', { publishedAt: after(-1) }), await addPost(db, own, 'mid', { publishedAt: after(-2) })];
    await markDone({ db, logger: quiet(), now: NOW }, { workspaceId: own.workspaceId, postId: done! }, comment);
    const tasks = async () => ordinaryTasks(db, quiet(), own.workspaceId, (await locksOf(db, quiet(), own.workspaceId, locked)).values());
    const listed = (...posts: [string, string][]) => posts.map(([title, community]) => ({ id: expect.any(String), url: `https://www.reddit.com/r/pools/comments/${title}`, title, summary: 'Asks.', community }));
    expect(await tasks()).toEqual([{ ...LINKEDIN, ratio: 3, ordinary: 1, left: 2, posts: listed(['new', spa.name], ['mid', pool.name]), holding: [pool, spa], more: [] }]);
    await setTo(5);
    expect(await tasks()).toEqual([{ ...LINKEDIN, ratio: 5, ordinary: 1, left: 4, posts: listed(['new', spa.name], ['mid', pool.name], ['old', pool.name]), holding: [pool, spa], more: [tile] }]);
  });

  it('lists each subreddit with locked finds alone, with its own posts and none of another', async () => {
    const own = await newCommunity(0);
    const spas = { ...own, communityId: await joinAt(db, own.workspaceId, 'https://www.reddit.com/r/spas') };
    await setStealth({ db, logger: quiet(), now: NOW }, own.workspaceId, true);
    const locked = [await addFind(own), await addFind(spas)];
    await addPost(db, own, 'mine');
    const tasks = await ordinaryTasks(db, quiet(), own.workspaceId, (await locksOf(db, quiet(), own.workspaceId, locked)).values());
    const [pool, spa] = [{ id: own.communityId, name: 'r/pools' }, { id: spas.communityId, name: 'r/spas' }];
    const byName = tasks.sort((a, b) => a.name.localeCompare(b.name)).map(({ name, left, posts, holding, more }) => ({ name, left, posts: posts.map(({ title }) => title), holding, more }));
    expect(byName).toEqual([{ name: 'r/pools', left: 9, posts: ['mine'], holding: [pool], more: [] }, { name: 'r/spas', left: 9, posts: [], holding: [], more: [spa] }]);
  });

  it('lists no post that was marked done, nor one that is a find of the workspace too', async () => {
    const [own, other] = [await newCommunity(0), await newCommunity(0)];
    const findId = await addFind(other);
    const [link] = await db.select({ urlHash: finds.urlHash }).from(finds).where(eq(finds.id, findId));
    for (const each of [own, other]) await addPost(db, each, 'lead', link);
    const answered = await addPost(db, own, 'answered');
    await addPost(db, own, 'left');
    const listed = async (each: Own) => {
      const { toAnswer, waiting } = await postsOf(db, quiet(), each.workspaceId, each.communityId);
      expect(waiting).toBe(toAnswer.length);
      return toAnswer.map(({ title }) => title).sort();
    };
    expect(await listed(own)).toEqual(['answered', 'lead', 'left']);
    expect(await listed(other)).toEqual([]);
    await markDone({ db, logger: quiet(), now: NOW }, { workspaceId: own.workspaceId, postId: answered }, comment);
    expect(await listed(own)).toEqual(['lead', 'left']);
    await undoDone(db, quiet(), { workspaceId: own.workspaceId, postId: answered });
    expect(await listed(own)).toEqual(['answered', 'lead', 'left']);
  });

  it('gives an answered post that is a find too no link while that find is locked', async () => {
    const own = await newCommunity(0);
    const [locked, elsewhere] = [await addFind(own), await addFind(await newCommunity(0))];
    const hashOf = async (id: string) => (await db.select({ urlHash: finds.urlHash }).from(finds).where(eq(finds.id, id)))[0]!;
    const posts = [await addPost(db, own, 'lead', await hashOf(locked)), await addPost(db, own, 'theirs', await hashOf(elsewhere)), await addPost(db, own, 'plain')];
    for (const postId of posts) await markDone({ db, logger: quiet(), now: NOW }, { workspaceId: own.workspaceId, postId }, comment);
    const links = async () => Object.fromEntries((await postsOf(db, quiet(), own.workspaceId, own.communityId)).answered.map(({ title, url }) => [title, url]));
    const all = Object.fromEntries(['lead', 'theirs', 'plain'].map(name => [name, `https://www.reddit.com/r/pools/comments/${name}`]));
    expect(await links()).toEqual(all);
    await setStealth({ db, logger: quiet(), now: NOW }, own.workspaceId, true);
    expect(await links()).toEqual({ ...all, lead: null });
    await db.update(communities).set({ ratio: posts.length }).where(eq(communities.id, own.communityId));
    expect(await links()).toEqual(all);
  });

  it('is for the client whose sales tasks were in the community last', async () => {
    const own = await newCommunity(0);
    const other = await joinAt(db, own.workspaceId, 'https://x.com/ana/status/1');
    const added = await db.insert(clients).values(['Acme', 'Best'].map(name => ({ workspaceId: own.workspaceId, name, tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: false, email: false, nextAt: NOW }))).returning({ id: clients.id });
    const [acme, best] = added.map(({ id }) => id) as [string, string];
    const task = async (clientId: string, communityId: string, day: string) => {
      await db.insert(clientDays).values({ clientId, day, wanted: 1, picked: 1 });
      await db.insert(clientTasks).values({ workspaceId: own.workspaceId, findId: await addFind({ ...own, communityId }), clientId, day });
    };
    const forWhom = (workspaceId = own.workspaceId) => clientIn(db, quiet(), workspaceId, own.communityId);
    expect(await forWhom()).toBeNull();
    await task(best, own.communityId, '2985-12-20');
    await task(acme, own.communityId, '2985-12-21');
    await task(best, other, '2985-12-22');
    expect(await forWhom()).toBe(acme);
    expect(await forWhom((await newCommunity(0)).workspaceId)).toBeNull();
    await task(best, own.communityId, '2985-12-23');
    expect(await forWhom()).toBe(best);
  });
});

describe('findTaskPosts', () => {
  /** A community in stealth mode whose user looked for posts there, long enough ago. */
  async function ready() {
    const own = await newCommunity();
    await setStealth({ db, logger: quiet(), now: NOW }, own.workspaceId, true);
    await db.update(communities).set({ refreshedAt: after(-LOOK_AGAIN_MS) }).where(eq(communities.id, own.communityId));
    return own;
  }

  it('looks for posts in the community when too few wait for the day’s tasks, once a day', async () => {
    const own = await ready();
    await addPost(db, own, 'waiting');
    // One in another subreddit is of no use here.
    await addPost(db, { ...own, communityId: await joinAt(db, own.workspaceId, 'https://www.reddit.com/r/spas') }, 'elsewhere');
    outside.answer(PERPLEXITY, found('a', 'b'));
    outside.answer(MESSAGES_PATH, pick(1, 2));
    await findTaskPosts(contextOf(), { ...own, needed: 2 });
    const sent = outside.received().slice(-1 - LOOK_CALLS);
    for (const { body } of sent.slice(0, -1)) expect(OPENERS.map(opener => `pools ${opener}`)).toContain((JSON.parse(body) as { query: string }).query);
    expect(claudeRequest(sent.at(-1)!).context).toEqual({ community: 'r/pools', topic: null });
    expect((await titles(own)).sort()).toEqual(['Post a', 'Post b', 'waiting']);
    expect(await looksLeft(own.workspaceId)).toBe(4);
    const calls = outside.received().length;
    await findTaskPosts(contextOf({ clock: () => after(LOOK_AGAIN_MS - 1) }), { ...own, needed: 9 });
    expect(outside.received()).toHaveLength(calls);
    outside.answer(PERPLEXITY, found('c'));
    outside.answer(MESSAGES_PATH, pick(1));
    await findTaskPosts(contextOf({ clock: () => after(LOOK_AGAIN_MS) }), { ...own, needed: 9 });
    expect(await titles(own)).toContain('Post c');
  });

  it.each([
    ['enough posts wait there', async (own: { workspaceId: string; communityId: string }) => void (await addPost(db, own, 'one'), await addPost(db, own, 'two'))],
    ['stealth mode was turned off', async ({ workspaceId }: { workspaceId: string }) => setStealth({ db, logger: quiet(), now: NOW }, workspaceId, false)],
    ['the user never looked there', async ({ communityId }: { communityId: string }) => db.update(communities).set({ refreshedAt: null }).where(eq(communities.id, communityId))],
    ['it was searched less than a day ago', async ({ communityId }: { communityId: string }) => db.update(communities).set({ refreshedAt: after(1 - LOOK_AGAIN_MS) }).where(eq(communities.id, communityId))]
  ])('looks for none, and takes no credits, when %s', async (_why, change) => {
    const own = await ready();
    await change(own);
    const calls = outside.received().length;
    await findTaskPosts(contextOf(), { ...own, needed: 2 });
    expect(outside.received()).toHaveLength(calls);
    expect(await looksLeft(own.workspaceId)).toBe(5);
  });

  it('looks for none in a LinkedIn group when enough posts wait in another one', async () => {
    const own = await ready();
    const [group, other] = [await joinAt(db, own.workspaceId, 'https://www.linkedin.com/groups/1'), await joinAt(db, own.workspaceId, 'https://www.linkedin.com/groups/2')];
    await db.update(communities).set({ refreshedAt: after(-LOOK_AGAIN_MS) }).where(eq(communities.id, group));
    await addPost(db, { ...own, communityId: other }, 'one');
    const calls = outside.received().length;
    await findTaskPosts(contextOf(), { workspaceId: own.workspaceId, communityId: group, needed: 1 });
    expect(outside.received()).toHaveLength(calls);
  });

  it('is not tried again when the credits are gone, and the logs say why', async () => {
    const own = await ready();
    await db.delete(creditEntries).where(eq(creditEntries.workspaceId, own.workspaceId));
    const logs = captureLogs();
    const calls = outside.received().length;
    await findTaskPosts(contextOf({}, logs), { ...own, needed: 1 });
    expect(outside.received()).toHaveLength(calls);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, communityId: own.communityId, why: 'no-credits' }));
    expect((await rowOf(own.communityId)).refreshedAt).toEqual(after(-LOOK_AGAIN_MS));
  });

  it('is tried again when another search runs there, which may yet fail', async () => {
    const own = await ready();
    await db.update(communities).set({ refreshingAt: NOW }).where(eq(communities.id, own.communityId));
    await expect(findTaskPosts(contextOf(), { ...own, needed: 1 })).rejects.toThrow('got in the way');
    expect(await looksLeft(own.workspaceId)).toBe(5);
  });

  it('fails when a key is turned down, and gives its credits back', async () => {
    const own = await ready();
    const look = () => findTaskPosts(contextOf(), { ...own, needed: 1 });
    outside.answer(PERPLEXITY, { status: 401, body: 'no' });
    await expect(look()).rejects.toMatchObject({ keyRefused: true });
    expect(await looksLeft(own.workspaceId)).toBe(5);
    outside.answer(PERPLEXITY, found('a'));
    outside.answer(MESSAGES_PATH, { status: 401, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'authentication_error', message: 'No.' } } });
    await expect(look()).rejects.toThrow(ClaudeKeyRefused);
    expect(await looksLeft(own.workspaceId)).toBe(5);
  });

  it('is a job of the worker, which fails when the search does, so it is tried again', async () => {
    const own = await ready();
    // The job reads the real time, when this search was long ago.
    await db.update(communities).set({ refreshedAt: new Date('2026-01-01T00:00:00Z') }).where(eq(communities.id, own.communityId));
    const run = (payload: unknown) => jobHandlers(db, { keys: hosted, claude: outside.origin, endpoints: outside.endpoints } as never, null as never, null)[TASK_POSTS_JOB]!(payload, { job: null as never, logger: quiet(), now: NOW, signal: new AbortController().signal });
    outside.answer(PERPLEXITY, { status: 500, body: 'down' });
    await expect(run({ ...own, needed: 1 })).rejects.toThrow(SearchStopped);
    expect(await looksLeft(own.workspaceId)).toBe(5);
    // The job reads the real time, so its post has no date.
    outside.answer(PERPLEXITY, { body: { results: [{ title: 'Post a', url: 'https://www.reddit.com/r/pools/comments/a/', snippet: 'Why?', date: null }] } });
    outside.answer(MESSAGES_PATH, pick(1));
    await run({ ...own, needed: 1 });
    expect(await titles(own)).toEqual(['Post a']);
    await expect(run({ ...own, needed: 0 })).rejects.toThrow(ZodError);
  });
});

describe('waitingElsewhere', () => {
  it('counts the posts to answer in the other communities of the platform alone, the most first', async () => {
    const pools = await newCommunity(0);
    const at = async (url: string) => ({ ...pools, communityId: await joinAt(db, pools.workspaceId, url) });
    const [own, spas, tiles, empty, subreddit] = [await at('https://www.linkedin.com/groups/pools'), await at('https://www.linkedin.com/groups/spas'), await at('https://www.linkedin.com/groups/tiles'), await at('https://www.linkedin.com/groups/empty'), await at('https://www.reddit.com/r/spas')];
    for (const [place, name] of [[own, 'own'], [spas, 'one'], [tiles, 'two'], [tiles, 'three'], [pools, 'pools'], [subreddit, 'subreddit'], [await newCommunity(0), 'theirs']] as const) await addPost(db, place, name);
    const [done, gone] = [await addPost(db, spas, 'done'), await addPost(db, empty, 'gone')];
    await markDone({ db, logger: quiet(), now: NOW }, { workspaceId: own.workspaceId, postId: done }, comment);
    await dismissPost({ db, logger: quiet(), now: NOW }, { workspaceId: own.workspaceId, postId: gone });
    const elsewhere = (from: Own, platform: string) => waitingElsewhere(db, quiet(), { ...from, platform });
    expect(await elsewhere(own, 'linkedin.com')).toEqual([{ id: tiles.communityId, name: 'LinkedIn group tiles', waiting: 2 }, { id: spas.communityId, name: 'LinkedIn group spas', waiting: 1 }]);
    expect(await elsewhere(pools, 'reddit.com/r/pools')).toEqual([]);
  });
});

describe('postsOf', () => {
  it('lists the newest first by when they were written, or else found, no more than a page of them, and tells how many there are', async () => {
    const own = await newCommunity(0);
    const day = (at: number) => after(at * 86_400_000);
    const total = POSTS_SHOWN + 2;
    // Every other one has no date, so only the day it was found places it; the ids are random.
    const rows = Array.from({ length: total }, (_, at) => ({ ...own, url: `https://www.reddit.com/r/pools/comments/${at}`, urlHash: `${at}`, title: `${at}`, summary: 'Asks.', publishedAt: at % 2 ? null : day(at), createdAt: at % 2 ? day(at) : NOW }));
    const added = await db.insert(communityPosts).values(rows).returning({ id: communityPosts.id, title: communityPosts.title });
    const newest = Array.from({ length: total }, (_, at) => `${total - 1 - at}`);
    const before = await postsOf(db, quiet(), own.workspaceId, own.communityId);
    expect(before.waiting).toBe(total);
    expect(before.toAnswer.map(({ title }) => title)).toEqual(newest.slice(0, POSTS_SHOWN));
    for (const [at, title] of ['7', '3', '5'].entries()) await markDone({ db, logger: quiet(), now: day(at) }, { workspaceId: own.workspaceId, postId: added.find(post => post.title === title)!.id }, comment);
    const later = await postsOf(db, quiet(), own.workspaceId, own.communityId);
    expect(later.waiting).toBe(total - 3);
    expect(later.answered.map(({ title }) => title)).toEqual(['5', '3', '7']);
  });
});
