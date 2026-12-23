import { and, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { markDone } from './actions.js';
import { ClaudeUnavailable } from './ai/claude.js';
import { creditBalance } from './billing/credits.js';
import { communityWith, joinCommunities, lockOf, setRatio, setStealth } from './communities.js';
import type { Queryable } from './db/client.js';
import { communities, communityPosts, creditEntries, usageDays, workspaceFinds, finds } from './db/schema.js';
import { jobHandlers } from './jobs/kinds.js';
import { dismissPost, POSTS_REASON, postsOf, postsService, REFRESH_LOST_MS, refreshPosts, type RefreshContext } from './ordinary.js';
import { saveProviderKey, type KeySettings } from './providers/keys.js';
import type { ProviderId } from './providers/registry.js';
import { findLink } from './runner/plan.js';
import { SEARCH_ENDPOINTS } from './search/adapter.js';
import { SearchStopped } from './search/run.js';
import { SOURCE_ENDPOINTS } from './sources/source.js';
import { NO_EMAILS } from './testing/alerts.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from './testing/claude-stand-in.js';
import { appConnection } from './testing/database.js';
import { newFind, newWorkspace } from './testing/finds.js';
import { unseen } from './testing/jobs.js';
import { captureLogs } from './testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from './testing/search-stand-in.js';

const { db, pool } = appConnection();
let outside: SearchStandIn;
beforeAll(async () => {
  outside = await startSearchStandIn();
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
const sealKey = Buffer.alloc(32, 7);
const hosted: KeySettings = { mode: 'hosted', appKeys: { perplexity: { apiKey: 'pplx' }, anthropic: { apiKey: 'claude' } }, sealKey };
const contextOf = (overrides: Partial<RefreshContext> = {}, logs = captureLogs()): RefreshContext => ({ db, logger: logs.logger, keys: hosted, claude: outside.origin, search: outside.endpoints, timeoutMs: 5_000, signal: new AbortController().signal, clock: () => NOW, ...overrides });

/** Perplexity's answer with these posts of r/pools. */
const found = (...ids: string[]) => ({ body: { results: ids.map(id => ({ title: `Post ${id}`, url: `https://www.reddit.com/r/pools/comments/${id}/?utm_source=x`, snippet: `Why, ask 512-555-0147? ${id}`, date: '2985-12-20' })) } });
const pick = (...posts: number[]) => claudeAnswer({ posts: posts.map(post => ({ post, summary: `Asks ${post}.` })) });

async function join(tx: Queryable, workspaceId: string, url = 'https://www.reddit.com/r/pools/comments/0') {
  return (await joinCommunities(tx, quiet(), [{ url, site: 'web', workspaceIds: [workspaceId] }]))(workspaceId, { url, site: 'web' })!;
}
async function newCommunity(credits = 5) {
  const { id: workspaceId } = await newWorkspace(db);
  if (credits > 0) await db.insert(creditEntries).values({ workspaceId, amount: credits, reason: 'test grant' });
  return { workspaceId, communityId: await join(db, workspaceId) };
}
const refresh = (context: RefreshContext, { workspaceId, communityId }: { workspaceId: string; communityId: string }, topic = 'pool care') => refreshPosts(context, workspaceId, communityId, topic);
const rowOf = async (communityId: string) => (await db.select().from(communities).where(eq(communities.id, communityId)))[0]!;
const titles = async (workspaceId: string, communityId: string) => (await postsOf(db, quiet(), workspaceId, communityId)).toAnswer.map(({ title }) => title);
const comment = { type: 'comment', clientId: null, ownUrl: null } as const;

describe('refreshPosts', () => {
  it('adds the posts Claude picks, for the credits of one search, and never one the workspace has', async () => {
    const { workspaceId, communityId } = await newCommunity();
    const buyer = await newFind(db);
    const link = findLink(`https://www.reddit.com/r/pools/comments/${buyer.id}/`);
    await db.update(finds).set(link).where(eq(finds.id, buyer.id));
    await db.insert(workspaceFinds).values({ workspaceId, findId: buyer.id });
    outside.answer(PERPLEXITY, found('a', buyer.id, 'b', 'c'));
    outside.answer(MESSAGES_PATH, pick(3, 1, 1, 4, 0));
    const logs = captureLogs();
    expect(await refresh(contextOf({}, logs), { workspaceId, communityId })).toEqual({ added: 2 });
    const asked = claudeRequest(outside.received().at(-1)!);
    expect(asked).toMatchObject({ model: 'claude-haiku-5-5', context: { community: 'r/pools', topic: 'pool care', business: null }, input: { posts: [{ number: 1, title: 'Post a', text: 'Why, ask [phone]? a' }, { number: 2, title: 'Post b' }, { number: 3, title: 'Post c' }] } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, skipped: 3, msg: 'Picks of ordinary posts skipped: they name no post, or one picked before' }));
    expect(logs.raw()).not.toMatch(/Post a|Asks 1/);
    const { toAnswer, waiting } = await postsOf(db, quiet(), workspaceId, communityId);
    expect(waiting).toBe(2);
    expect(toAnswer).toHaveLength(2);
    expect(toAnswer).toContainEqual({ id: expect.any(String), url: 'https://www.reddit.com/r/pools/comments/a/', title: 'Post a', summary: 'Asks 1.', publishedAt: new Date('2985-12-20T00:00:00Z'), foundAt: NOW });
    expect(await creditBalance(db, workspaceId)).toBe(4);
    expect(await db.select({ amount: creditEntries.amount, reason: creditEntries.reason }).from(creditEntries).where(and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.reason, POSTS_REASON)))).toEqual([{ amount: -1, reason: POSTS_REASON }]);
    expect(await rowOf(communityId)).toMatchObject({ topic: 'pool care', refreshingAt: null, refreshedAt: NOW });

    // Neither one on the list nor one taken off it comes back, and with nothing new Claude is not asked.
    await dismissPost(db, quiet(), workspaceId, toAnswer.find(({ title }) => title === 'Post a')!.id, NOW);
    const before = outside.received().length;
    outside.answer(PERPLEXITY, found('a', 'c'));
    expect(await refresh(contextOf(), { workspaceId, communityId })).toEqual({ added: 0 });
    expect(outside.received()).toHaveLength(before + 1);
    outside.answer(PERPLEXITY, found());
    expect(await refresh(contextOf(), { workspaceId, communityId })).toEqual({ added: 0 });
    expect(await titles(workspaceId, communityId)).toEqual(['Post c']);
    expect(await creditBalance(db, workspaceId)).toBe(2);
    expect(await db.select({ day: usageDays.day, provider: usageDays.provider, calls: usageDays.calls, credits: usageDays.credits }).from(usageDays).where(eq(usageDays.workspaceId, workspaceId))).toEqual([{ day: '2985-12-22', provider: 'perplexity', calls: 3, credits: 3 }]);
  });

  it('gives the credits back when the search service or Claude fails, and can be asked again at once', async () => {
    const own = await newCommunity(1);
    const expectNothingTaken = async () => {
      expect(await creditBalance(db, own.workspaceId)).toBe(1);
      expect(await rowOf(own.communityId)).toMatchObject({ refreshingAt: null, refreshedAt: null });
      expect(await titles(own.workspaceId, own.communityId)).toEqual([]);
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
    expect(await creditBalance(db, own.workspaceId)).toBe(0);
    const before = outside.received().length;
    expect(await refresh(contextOf(), own)).toBe('no-credits');
    expect(outside.received()).toHaveLength(before);
    expect(await rowOf(own.communityId)).toMatchObject({ refreshingAt: null });
  });

  it('runs once at a time for a community, until one is so old that its server must have stopped', async () => {
    const own = await newCommunity();
    outside.answer(PERPLEXITY, found('slow'));
    outside.answer(MESSAGES_PATH, { ...pick(1), delayMs: 800 });
    const before = outside.received().length;
    const logs = captureLogs();
    const first = refresh(contextOf({}, logs), own);
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + 2), { timeout: 5_000, interval: 5 });
    expect(await creditBalance(db, own.workspaceId)).toBe(4);
    expect(await refresh(contextOf({ clock: () => after(REFRESH_LOST_MS - 1) }), own)).toBe('busy');
    outside.answer(PERPLEXITY, found('next'));
    outside.answer(MESSAGES_PATH, pick(1));
    expect(await refresh(contextOf({ clock: () => after(REFRESH_LOST_MS) }), own)).toEqual({ added: 1 });
    // The first one finds that it was taken over, and leaves what the later one did.
    expect(await first).toEqual({ added: 0 });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Ordinary posts not kept: their community was deleted, or a later search took over' }));
    expect(await titles(own.workspaceId, own.communityId)).toEqual(['Post next']);
    expect(await rowOf(own.communityId)).toMatchObject({ refreshingAt: null, refreshedAt: after(REFRESH_LOST_MS) });
  });

  it('asks nothing for a community of another workspace or without the keys it needs', async () => {
    const [own, other] = [await newCommunity(), await newCommunity()];
    const before = outside.received().length;
    expect(await refresh(contextOf(), { ...own, communityId: other.communityId })).toBe('missing');
    expect(await refresh(contextOf({ keys: { ...hosted, appKeys: { anthropic: { apiKey: 'claude' }, xai: { apiKey: 'xai' } } } }), own)).toBe('no-search-key');
    expect(await refresh(contextOf({ keys: { ...hosted, appKeys: { perplexity: { apiKey: 'pplx' } } } }), own)).toBe('no-claude-key');
    expect(outside.received()).toHaveLength(before);
    expect(await creditBalance(db, own.workspaceId)).toBe(5);
    expect(await rowOf(other.communityId)).toMatchObject({ topic: null, refreshingAt: null });
  });

  it('takes no credits on the workspace’s own keys', async () => {
    const own = await newCommunity(0);
    const keys: KeySettings = { mode: 'self-hosted', appKeys: {}, sealKey };
    for (const provider of ['perplexity', 'anthropic'] as const) await saveProviderKey(db, quiet(), sealKey, own.workspaceId, provider, { apiKey: `own-${provider}` }, NOW);
    outside.answer(PERPLEXITY, found('own'));
    outside.answer(MESSAGES_PATH, pick(1));
    expect(await refresh(contextOf({ keys }), own)).toEqual({ added: 1 });
    expect(outside.received().slice(-2).map(({ headers }) => headers.authorization)).toEqual(['Bearer own-perplexity', 'Bearer own-anthropic']);
    expect(await db.$count(creditEntries, eq(creditEntries.workspaceId, own.workspaceId))).toBe(0);
  });

  it('gives back what a stopped server held, through the worker’s job, and leaves a search that may still run', async () => {
    const started = new Date('1985-03-01T00:00:00.000Z');
    await unseen(db, async tx => {
      const { id: workspaceId } = await newWorkspace(tx as typeof db);
      const communityId = await join(tx, workspaceId);
      await tx.insert(creditEntries).values([{ workspaceId, amount: 5, reason: 'test grant' }, { workspaceId, amount: -1, reason: 'ordinary posts hold', createdAt: started }, { workspaceId, amount: -1, reason: POSTS_REASON, createdAt: started }]);
      await tx.update(communities).set({ refreshingAt: started }).where(eq(communities.id, communityId));
      const runner = { keys: hosted, claude: outside.origin, search: SEARCH_ENDPOINTS, sources: SOURCE_ENDPOINTS, mastodonInstances: [] };
      const run = (now: Date) => jobHandlers(tx as typeof db, runner as never, NO_EMAILS, null)['lost-replies']!({}, { logger: quiet(), now } as never);
      const state = async () => [await creditBalance(tx, workspaceId), (await tx.select({ at: communities.refreshingAt }).from(communities).where(eq(communities.id, communityId)))[0]!.at];
      await run(new Date(started.getTime() + REFRESH_LOST_MS - 1));
      expect(await state()).toEqual([3, started]);
      await run(new Date(started.getTime() + REFRESH_LOST_MS));
      expect(await state()).toEqual([4, null]);
    });
  });
});

describe('postsService', () => {
  it('is one that takes the fewest credits of those with a key, never one that looks only for people who hire', async () => {
    const { id } = await newWorkspace(db);
    const on = async (...providers: ProviderId[]) => postsService(db, quiet(), { ...hosted, appKeys: Object.fromEntries(providers.map(provider => [provider, { apiKey: 'key' }])) }, id);
    expect(await on('exa', 'brave', 'perplexity')).toEqual({ provider: 'perplexity', source: 'app', credits: 1 });
    expect(await on('exa', 'brave')).toEqual({ provider: 'brave', source: 'app', credits: 2 });
    expect(await on('gemini')).toEqual({ provider: 'gemini', source: 'app', credits: 3 });
    expect(await on('xai', 'anthropic')).toBeNull();
  });
});

describe('the lock of a find in stealth mode', () => {
  /** Adds an ordinary post to the community. */
  async function addPost({ workspaceId, communityId }: { workspaceId: string; communityId: string }, name: string) {
    const [post] = await db.insert(communityPosts).values({ workspaceId, communityId, url: `https://www.reddit.com/r/pools/comments/${name}`, urlHash: name, title: name, summary: 'Asks.' }).returning({ id: communityPosts.id });
    return post!.id;
  }
  async function addFind(workspaceId: string, communityId: string | null) {
    const { id } = await newFind(db);
    await db.insert(workspaceFinds).values({ workspaceId, findId: id, communityId });
    return id;
  }

  it('holds only finds of a community, not marked done, while stealth mode is on', async () => {
    const own = await newCommunity(0);
    const [find, elsewhere] = [await addFind(own.workspaceId, own.communityId), await addFind(own.workspaceId, null)];
    const lock = (id: string, of = own.workspaceId) => lockOf(db, quiet(), of, id);
    expect(await lock(find)).toBeNull();
    await setStealth(db, quiet(), own.workspaceId, true, NOW);
    expect(await lock(find)).toEqual({ id: own.communityId, name: 'r/pools', ratio: 9, ordinary: 0 });
    expect(await lock(elsewhere)).toBeNull();
    expect(await lock(find, (await newCommunity(0)).workspaceId)).toBeNull();
    await markDone(db, quiet(), own.workspaceId, { findId: find }, comment, NOW);
    expect(await lock(find)).toBeNull();
    const next = await addFind(own.workspaceId, own.communityId);
    expect(await lock(next)).not.toBeNull();
    await setStealth(db, quiet(), own.workspaceId, false, NOW);
    expect(await lock(next)).toBeNull();
  });

  it('opens exactly when the ordinary interactions since the last sales reply reach the ratio, whatever order things are done in', async () => {
    const steps = fc.array(fc.constantFrom('ordinary', 'ordinary', 'elsewhere', 'sale'), { maxLength: 9 });
    await fc.assert(
      fc.asyncProperty(steps, fc.integer({ min: 1, max: 4 }), async (done, ratio) => {
        const own = await newCommunity(0);
        const other = { workspaceId: own.workspaceId, communityId: await join(db, own.workspaceId, 'https://x.com/ana/status/1') };
        await setRatio(db, quiet(), own.workspaceId, own.communityId, ratio);
        await setStealth(db, quiet(), own.workspaceId, true, NOW);
        const waiting = await addFind(own.workspaceId, own.communityId);
        let since = 0;
        for (const [at, step] of done.entries()) {
          const target = step === 'sale' ? { findId: await addFind(own.workspaceId, own.communityId) } : { postId: await addPost(step === 'ordinary' ? own : other, `p${at}`) };
          await markDone(db, quiet(), own.workspaceId, target, comment, after(at));
          since = step === 'sale' ? 0 : step === 'ordinary' ? since + 1 : since;
        }
        expect(await communityWith(db, quiet(), own.workspaceId, own.communityId)).toMatchObject({ ordinary: since, replies: done.filter(step => step === 'sale').length });
        expect((await lockOf(db, quiet(), own.workspaceId, waiting))?.ordinary).toBe(since >= ratio ? undefined : since);
      }),
      { numRuns: 25 }
    );
  });

  it('counts no post twice, and none taken off the list', async () => {
    const own = await newCommunity(0);
    const [first, second] = [await addPost(own, 'first'), await addPost(own, 'second')];
    const mark = (postId: string, workspaceId = own.workspaceId) => markDone(db, quiet(), workspaceId, { postId }, comment, NOW);
    const ordinary = async () => (await communityWith(db, quiet(), own.workspaceId, own.communityId))!.ordinary;
    expect([await mark(first), await mark(first)]).toEqual(['done', 'done']);
    expect(await ordinary()).toBe(1);
    expect(await dismissPost(db, quiet(), own.workspaceId, first, NOW)).toBe(false);
    expect(await dismissPost(db, quiet(), (await newCommunity(0)).workspaceId, second, NOW)).toBe(false);
    expect(await dismissPost(db, quiet(), own.workspaceId, second, NOW)).toBe(true);
    expect(await mark(second)).toBe('missing');
    expect(await mark(first, (await newCommunity(0)).workspaceId)).toBe('missing');
    expect(await ordinary()).toBe(1);
  });
});
