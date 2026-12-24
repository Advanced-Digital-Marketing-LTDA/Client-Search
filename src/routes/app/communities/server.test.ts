import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { markDone } from '#lib/server/actions.js';
import { createUser, type User } from '#lib/server/auth/users.js';
import { joinCommunities } from '#lib/server/communities.js';
import { creditBalance } from '#lib/server/billing/credits.js';
import { saveBusiness } from '#lib/server/business.js';
import { single } from '#lib/server/db/rows.js';
import { actions as marks, clientDays, clientReports, clients, clientTasks, communities, communityPosts, creditEntries, findScores, memberships, workspaceFinds, workspaces } from '#lib/server/db/schema.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { addPost } from '#lib/server/testing/communities.js';
import { newWorkspaceFind } from '#lib/server/testing/finds.js';
import { LIMITS } from '#lib/server/limits.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '#lib/server/testing/claude-stand-in.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '#lib/server/testing/search-stand-in.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';
import { actions as postActions, load as loadPosts } from './[id]/+page.server.js';

let app: WebApp;
let outside: SearchStandIn;
beforeAll(async () => {
  outside = await startSearchStandIn();
  app = await startWebApp({ ANTHROPIC_API_KEY: 'claude-app' }, { claude: outside.origin, search: outside.endpoints });
});
afterAll(async () => {
  await app.close();
  await outside.close();
});

const db = () => app.connection.db;
const quiet = () => captureLogs().logger;
const NOT_OWNER = { error: { status: 403, message: 'Only the workspace’s owner can see and change its communities.' } };
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';

async function newOwner() {
  const user = await createUser(db(), quiet(), { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  return { user, workspaceId: single(await db().select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id))).id };
}
/** Gives a workspace a find in the community its link is in, as a run does. */
async function addFind({ workspaceId, url }: { workspaceId: string; url: string }) {
  const { id } = await newWorkspaceFind(db(), workspaceId);
  const place = { url, site: 'web' };
  const communityIn = await joinCommunities(db(), quiet(), [{ ...place, workspaceIds: [workspaceId] }]);
  await db().update(workspaceFinds).set({ communityId: communityIn(workspaceId, place) }).where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, id)));
  return id;
}
const reply = ({ workspaceId, findId, at }: { workspaceId: string; findId: string; at: string }) => markDone({ db: db(), logger: quiet(), now: new Date(at) }, { workspaceId, findId }, { type: 'comment', clientId: null, ownUrl: null });

async function ask(handler: unknown, user: User | undefined, form?: Record<string, string>, id?: string): Promise<Outcome> {
  const event = await webEvent(app.connection, '/app/communities', { method: form ? 'POST' : 'GET', token: user && (await tokenFor(app.connection, user)), form });
  Object.assign(event, { params: { id } });
  return outcomeOf(() => (handler as (event: never) => unknown)(event as never));
}
type Listed = { id: string; name: string; ratio: number };
const listedTo = async (user: User) => ((await ask(load, user)) as { data: { communities: Listed[] } }).data.communities;

describe('the communities of a workspace', () => {
  it('are those its finds come from, with the replies in each, the last replied in first', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    expect(await listedTo(user)).toEqual([]);
    const [first, second] = [await addFind({ workspaceId, url: 'https://www.reddit.com/r/Pools/comments/1' }), await addFind({ workspaceId, url: 'https://www.reddit.com/r/pools/comments/2' })];
    const onX = await addFind({ workspaceId, url: 'https://x.com/ana/status/1' });
    await addFind({ workspaceId, url: 'https://www.upwork.com/jobs/1' });
    await addFind({ workspaceId, url: 'https://news.ycombinator.com/item?id=1' });
    // The same subreddit of another workspace has its own replies.
    await reply({ ...other, findId: await addFind({ ...other, url: 'https://www.reddit.com/r/pools/comments/3' }), at: '2026-12-04T12:00:00Z' });
    // So has a post both workspaces found.
    const community = single(await listedTo(other.user)).id;
    await db().insert(workspaceFinds).values({ workspaceId: other.workspaceId, findId: first, communityId: community });
    await db().insert(findScores).values({ workspaceId: other.workspaceId, findId: first, type: 'request', intent: 90, summary: 'Wants a pool.', scoredAt: new Date() });
    await reply({ ...other, findId: first, at: '2026-12-05T12:00:00Z' });
    // Even a find of another workspace that points at a community of this one adds nothing to it.
    const astray = await addFind({ ...other, url: 'https://www.reddit.com/r/spas/comments/4' });
    await db().update(workspaceFinds).set({ communityId: single((await listedTo(user)).filter(({ name }) => name === 'r/pools')).id }).where(and(eq(workspaceFinds.workspaceId, other.workspaceId), eq(workspaceFinds.findId, astray)));
    await reply({ ...other, findId: astray, at: '2026-12-06T12:00:00Z' });
    expect(await listedTo(user)).toMatchObject([{ name: 'Hacker News' }, { name: 'X' }, { name: 'r/pools' }].map(each => ({ ...each, replies: 0, lastReplyAt: null })));
    await reply({ workspaceId, findId: first, at: '2026-12-01T12:00:00Z' });
    await reply({ workspaceId, findId: second, at: '2026-12-02T12:00:00Z' });
    await reply({ workspaceId, findId: onX, at: '2026-12-03T12:00:00Z' });
    expect(await listedTo(user)).toEqual([
      { id: expect.any(String), name: 'X', url: 'https://x.com/', rulesUrl: 'https://help.x.com/en/rules-and-policies/x-rules', ratio: 5, topic: null, refreshedAt: null, ordinary: 0, replies: 1, lastReplyAt: new Date('2026-12-03T12:00:00Z') },
      { id: expect.any(String), name: 'r/pools', url: 'https://www.reddit.com/r/pools/', rulesUrl: 'https://www.reddit.com/r/pools/about/rules/', ratio: 9, topic: null, refreshedAt: null, ordinary: 0, replies: 2, lastReplyAt: new Date('2026-12-02T12:00:00Z') },
      { id: expect.any(String), name: 'Hacker News', url: 'https://news.ycombinator.com/', rulesUrl: 'https://news.ycombinator.com/newsguidelines.html', ratio: 5, topic: null, refreshedAt: null, ordinary: 0, replies: 0, lastReplyAt: null }
    ]);
  });

  it('list the newest first where no reply was made, and stay as their user set them once their finds are gone', async () => {
    const { user, workspaceId } = await newOwner();
    for (const { url, key, day } of [{ url: 'https://news.ycombinator.com/item?id=1', key: 'news.ycombinator.com', day: 2 }, { url: 'https://x.com/ana/status/1', key: 'x.com', day: 3 }, { url: 'https://www.quora.com/q', key: 'quora.com', day: 1 }]) {
      await addFind({ workspaceId, url });
      await db().update(communities).set({ createdAt: new Date(Date.UTC(2026, 11, day)) }).where(and(eq(communities.workspaceId, workspaceId), eq(communities.key, key)));
    }
    const [onX, ...rest] = (await listedTo(user)) as [Listed, ...Listed[]];
    expect([onX, ...rest].map(({ name }) => name)).toEqual(['X', 'Hacker News', 'Quora']);
    await ask(actions.ratio, user, { community: onX.id, ratio: '12' });
    await db().delete(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId));
    expect(await listedTo(user)).toEqual([{ ...onX, ratio: 12 }, ...rest]);
    await addFind({ workspaceId, url: 'https://x.com/ana/status/2' });
    expect((await listedTo(user)).at(0)).toMatchObject({ id: onX.id, ratio: 12 });
  });

  it('take the number of ordinary interactions their user picks, and keep it when more finds come', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    await addFind({ workspaceId, url: 'https://www.reddit.com/r/pools/comments/1' });
    const [{ id: community }] = (await listedTo(user)) as [Listed];
    const save = (as: User | undefined, ratio: string, id = community) => ask(actions.ratio, as, { community: id, ratio });
    for (const ratio of ['1', ' 50 ', '12']) {
      expect(await save(user, ratio)).toEqual({ data: { changed: community } });
      expect(single(await listedTo(user)).ratio).toBe(Number(ratio));
    }
    for (const ratio of ['0', '51', '-1', '1.5', '', 'nine']) expect(await save(user, ratio)).toEqual({ failure: { status: 400, data: { errors: { ratio: 'Use a whole number from 1 to 50.' }, values: { community, ratio } } } });
    const gone = { failure: { status: 404, data: { errors: { form: 'That community is not there any more.' }, values: {} } } };
    expect(await save(user, '3', randomUUID())).toEqual(gone);
    expect(await save(other.user, '3')).toEqual(gone);
    expect(await save(user, '3', 'x')).toMatchObject({ failure: { status: 400, data: { errors: { community: 'Pick a community from the list.' } } } });
    await addFind({ workspaceId, url: 'https://www.reddit.com/r/pools/comments/2' });
    expect(await listedTo(user)).toMatchObject([{ id: community, ratio: 12 }]);
    await expect(save(undefined, '3')).rejects.toThrow(SIGNED_OUT);
  });

  it('are for the workspace’s owner only', async () => {
    const [{ workspaceId }, member] = [await newOwner(), await newOwner()];
    await addFind({ workspaceId, url: 'https://x.com/ana/status/1' });
    await db().update(memberships).set({ workspaceId, role: 'member' }).where(eq(memberships.userId, member.user.id));
    const [{ id }] = (await db().select({ id: communities.id }).from(communities).where(eq(communities.workspaceId, workspaceId))) as [{ id: string }];
    expect(await ask(load, member.user)).toEqual(NOT_OWNER);
    expect(await ask(actions.ratio, member.user, { community: id, ratio: '3' })).toEqual(NOT_OWNER);
    await expect(ask(load, undefined)).rejects.toThrow(SIGNED_OUT);
  });
});

describe('stealth mode', () => {
  it('is off until the workspace’s owner turns it on, and keeps since when', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    const isOn = async (as: User) => ((await ask(load, as)) as { data: { stealth: boolean } }).data.stealth;
    const since = async () => single(await db().select({ at: workspaces.stealthSince }).from(workspaces).where(eq(workspaces.id, workspaceId))).at;
    expect(await isOn(user)).toBe(false);
    expect(await ask(actions.on, user, {})).toEqual({ data: { stealth: true } });
    expect([await isOn(user), await isOn(other.user)]).toEqual([true, false]);
    const first = await since();
    await ask(actions.on, user, {});
    expect(await since()).toEqual(first);
    expect(await ask(actions.off, user, {})).toEqual({ data: { stealth: false } });
    expect(await isOn(user)).toBe(false);
    await expect(ask(actions.on, undefined, {})).rejects.toThrow(SIGNED_OUT);
  });
});

describe('the ordinary posts of a community', () => {
  const PERPLEXITY = '/perplexity/search';
  const found = (...ids: string[]) => outside.answer(PERPLEXITY, { body: { results: ids.map(id => ({ title: `Post ${id}`, url: `https://www.reddit.com/r/pools/comments/${id}/`, snippet: 'Why is it green?', date: null })) } });
  const picked = (...posts: number[]) => outside.answer(MESSAGES_PATH, claudeAnswer({ posts: posts.map(post => ({ post, summary: 'Asks why it is green.' })) }));
  interface Page {
    community: { ordinary: number };
    toAnswer: { id: string; title: string }[];
    waiting: number;
    answered: { id: string; title: string; type: string; ownUrl: string | null }[];
    credits: number;
    topic: string;
  }
  /** An owner with credits and the community r/pools. */
  async function newCommunity(credits = 3) {
    const owner = await newOwner();
    await addFind({ ...owner, url: 'https://www.reddit.com/r/pools/comments/0' });
    if (credits > 0) await db().insert(creditEntries).values({ workspaceId: owner.workspaceId, amount: credits, reason: 'test grant' });
    return { ...owner, id: single(await listedTo(owner.user)).id };
  }
  /** A community and who asks for it. */
  interface Place {
    user: User | undefined;
    id: string;
  }
  const pageOf = async ({ user, id }: Place) => ((await ask(loadPosts, user, undefined, id)) as { data: Page }).data;
  const look = ({ user, id }: Place, topic = 'pool care') => ask(postActions.refresh, user, { topic }, id);
  interface Refusal {
    status: number;
    message: string;
    values?: Record<string, string>;
    field?: string;
  }
  const refused = ({ status, message, values = {}, field = 'form' }: Refusal) => ({ failure: { status, data: { errors: { [field]: message }, values } } });
  const GONE = refused({ status: 404, message: 'That post is not on your list any more.' });

  it('are looked for on what the user can talk about, answered by hand and counted', async () => {
    const { user, workspaceId, id } = await newCommunity();
    expect(await pageOf({ user, id })).toMatchObject({ toAnswer: [], waiting: 0, answered: [], credits: 1, topic: '' });
    await saveBusiness(db(), quiet(), workspaceId, { industry: 'Pools', services: 'Gunite pools', rates: null, area: null, portfolio: [] }, new Date());
    expect((await pageOf({ user, id })).topic).toBe('Pools');
    found('a', 'b', 'c');
    picked(1, 2, 3);
    expect(await look({ user, id }, ' pool care ')).toEqual({ data: { added: 3 } });
    expect(claudeRequest(single(outside.received().slice(-1)))).toMatchObject({ context: { topic: 'pool care', business: { industry: 'Pools', services: 'Gunite pools', area: null } } });
    expect(await creditBalance(db(), workspaceId)).toBe(2);
    const before = await pageOf({ user, id });
    expect(before).toMatchObject({ topic: 'pool care', waiting: 3 });
    const idOf = (title: string) => single(before.toAnswer.filter(post => post.title === title)).id;
    const done = ({ post, link = '' }: { post: string; link?: string }) => ask(postActions.done, user, { post, type: 'comment', link }, id);
    expect(await done({ post: idOf('Post a'), link: 'https://www.reddit.com/r/pools/comments/a/mine' })).toEqual({ data: { did: 'done' } });
    expect(await ask(postActions.dismiss, user, { post: idOf('Post b') }, id)).toEqual({ data: { did: 'dismiss' } });
    expect(await pageOf({ user, id })).toMatchObject({ community: { ordinary: 1 }, waiting: 1, toAnswer: [{ title: 'Post c' }], answered: [{ title: 'Post a', type: 'comment', ownUrl: 'https://www.reddit.com/r/pools/comments/a/mine' }] });
    expect(await ask(postActions.undo, user, { post: idOf('Post a') }, id)).toEqual({ data: { did: 'undo' } });
    expect(await pageOf({ user, id })).toMatchObject({ community: { ordinary: 0 }, waiting: 2, answered: [] });
    expect(await ask(postActions.undo, user, { post: idOf('Post a') }, id)).toEqual(refused({ status: 404, message: 'That post is not marked done any more.' }));
    // One taken off the list cannot be done, nor taken off again once it is gone.
    expect(await done({ post: idOf('Post b') })).toEqual({ failure: { status: 404, data: { errors: { form: 'That post is not on your list any more.' }, values: {} } } });
    expect(await ask(postActions.dismiss, user, { post: randomUUID() }, id)).toEqual(GONE);
  });

  it('are answered for a client, the one whose tasks were there last to start with, and stay as they are once its report is final', async () => {
    const [{ user, workspaceId, id }, other] = [await newCommunity(), await newOwner()];
    const client = { name: 'Acme', tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: false, email: false, nextAt: new Date('2460-01-01T00:00:00Z') };
    const [acme, theirs] = (await db().insert(clients).values([{ ...client, workspaceId }, { ...client, workspaceId: other.workspaceId, name: 'Theirs' }]).returning({ id: clients.id })).map(row => row.id) as [string, string];
    const choices = async () => {
      const { clients: listed, forClient } = (await pageOf({ user, id })) as Page & { clients: unknown[]; forClient: string | null };
      return { listed, forClient };
    };
    expect(await choices()).toEqual({ listed: [{ id: acme, name: 'Acme' }], forClient: null });
    await db().insert(clientDays).values({ clientId: acme, day: '2026-12-01', wanted: 1, picked: 1 });
    await db().insert(clientTasks).values({ workspaceId, findId: await addFind({ workspaceId, url: 'https://www.reddit.com/r/pools/comments/7' }), clientId: acme, day: '2026-12-01' });
    expect((await choices()).forClient).toBe(acme);
    const post = await addPost(db(), { workspaceId, communityId: id }, 'z');
    const done = (forWhom: string) => ask(postActions.done, user, { post, type: 'comment', client: forWhom, link: '' }, id);
    expect(await done(theirs)).toEqual(refused({ status: 409, message: 'That client is not there any more. Reload the page and pick another.', values: { post, type: 'comment', link: '' }, field: 'client' }));
    expect(await done('')).toEqual({ data: { did: 'done' } });
    expect((await pageOf({ user, id })).answered).toMatchObject([{ client: null, final: false }]);
    expect(await done(acme)).toEqual({ data: { did: 'done' } });
    expect((await pageOf({ user, id })).answered).toMatchObject([{ client: 'Acme', final: false }]);
    const { month } = single(await db().select({ month: sql<string>`date_trunc('month', ${marks.day})::date` }).from(marks).where(eq(marks.postId, post)));
    await db().insert(clientReports).values({ clientId: acme, clientName: 'Acme', month });
    expect((await pageOf({ user, id })).answered).toMatchObject([{ client: 'Acme', final: true }]);
    expect(await ask(postActions.undo, user, { post }, id)).toEqual(refused({ status: 409, message: 'This is in a report that is final, so it stays as it is.' }));
  });

  it('refuse what the form may not hold', async () => {
    const { user, id } = await newCommunity();
    const before = outside.received().length;
    expect(await look({ user, id }, ' ')).toEqual(refused({ status: 400, message: 'Say what you can talk about there.', values: { topic: ' ' }, field: 'topic' }));
    expect(await look({ user, id }, 'a'.repeat(101))).toMatchObject({ failure: { status: 400, data: { errors: { topic: 'Use 100 characters or fewer.' } } } });
    expect(outside.received()).toHaveLength(before);
    const post = randomUUID();
    expect(await ask(postActions.done, user, { post, type: 'bid', link: 'pools' }, id)).toMatchObject({ failure: { status: 400, data: { errors: { type: 'Pick what you did.', link: expect.stringContaining('Use the full link') }, values: { post, type: 'bid', link: 'pools' } } } });
    for (const action of [postActions.done, postActions.undo, postActions.dismiss]) expect(await ask(action, user, { post: 'x', type: 'comment' }, id)).toMatchObject({ failure: { status: 400, data: { errors: { post: 'Pick a post from the list.' } } } });
  });

  it('say why none were looked for, and take no credits for it', async () => {
    const topic = 'pool care';
    const { user, workspaceId, id } = await newCommunity(1);
    outside.answer(PERPLEXITY, { status: 500, body: 'down' });
    expect(await look({ user, id })).toEqual(refused({ status: 503, message: 'Perplexity could not run the search. Try again in a minute. No credits were taken.', values: { topic } }));
    found('a');
    outside.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await look({ user, id })).toEqual(refused({ status: 422, message: 'Claude could not pick posts from what this search found. Reword what you can talk about and try again. No credits were taken.', values: { topic } }));
    found('a');
    outside.answer(MESSAGES_PATH, { status: 529, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'No.' } } });
    expect(await look({ user, id })).toEqual(refused({ status: 503, message: 'Claude is busy or down. Try again in a minute. No credits were taken.', values: { topic } }));
    expect(await creditBalance(db(), workspaceId)).toBe(1);
    await db().update(communities).set({ refreshingAt: new Date() }).where(eq(communities.id, id));
    expect(await look({ user, id })).toEqual(refused({ status: 409, message: 'A search for posts here is still running. Reload the page in a minute.', values: { topic } }));
    const poor = await newCommunity(0);
    expect(await look(poor)).toEqual(refused({ status: 409, message: 'You have too few credits left for this search.', values: { topic } }));
    // On the lifetime plan the keys are the user's own, and none is saved.
    await db().update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, poor.workspaceId));
    expect(await look(poor)).toEqual(refused({ status: 409, message: 'Save the key of a search service that covers the whole web in Provider keys first, such as Perplexity or Brave.', values: { topic } }));
    expect(await pageOf(poor)).toMatchObject({ credits: 0 });
  });

  it('tell when a search took so long that its posts were not kept', async () => {
    const { user, id } = await newCommunity(1);
    outside.answer(PERPLEXITY, { body: { results: [] }, delayMs: 500 });
    const before = outside.received().length;
    const asked = look({ user, id });
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + 1), { timeout: 5_000, interval: 5 });
    await db().update(communities).set({ refreshingAt: null }).where(eq(communities.id, id));
    expect(await asked).toEqual(refused({ status: 503, message: 'This search took too long, so its posts were not kept. Try again. No credits were taken.', values: { topic: 'pool care' } }));
  });

  it('are looked for a limited number of times an hour', async () => {
    const { user, id } = await newCommunity(0);
    for (let at = 0; at < LIMITS.ordinaryPosts.max; at += 1) expect(await look({ user, id })).toMatchObject({ failure: { status: 409 } });
    expect(await look({ user, id })).toMatchObject({ failure: { status: 429, data: { values: { topic: 'pool care' } } } });
  });

  it('stop being looked for when the user leaves, and take no credits for it', async () => {
    const { user, workspaceId, id } = await newCommunity(1);
    const leaving = new AbortController();
    outside.answer(PERPLEXITY, { body: { results: [] }, delayMs: 2_000 });
    const event = await webEvent(app.connection, '/app', { method: 'POST', token: await tokenFor(app.connection, user), form: { topic: 'pool care' } });
    Object.assign(event, { params: { id }, request: new Request(event.request, { signal: leaving.signal }) });
    const before = outside.received().length;
    const asked = outcomeOf(() => (postActions.refresh as (event: never) => unknown)(event as never));
    asked.catch(() => undefined);
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + 1), { timeout: 5_000, interval: 5 });
    expect(await creditBalance(db(), workspaceId)).toBe(0);
    leaving.abort();
    await asked.catch(() => undefined);
    expect(await creditBalance(db(), workspaceId)).toBe(1);
  });

  it('are for the workspace’s owner only', async () => {
    const [owner, other, member] = [await newCommunity(), await newCommunity(), await newOwner()];
    const post = single(await db().insert(communityPosts).values({ workspaceId: owner.workspaceId, communityId: owner.id, url: 'https://www.reddit.com/r/pools/comments/z', urlHash: 'z', title: 'Post z', summary: 'Asks.' }).returning({ id: communityPosts.id }));
    const form = { post: post.id, type: 'comment', link: '' };
    const NOT_FOUND = { error: { status: 404, message: 'Not Found' } };
    expect(await ask(loadPosts, other.user, undefined, owner.id)).toEqual(NOT_FOUND);
    expect(await ask(loadPosts, owner.user, undefined, 'x')).toEqual(NOT_FOUND);
    expect(await look({ ...owner, user: other.user })).toEqual(refused({ status: 404, message: 'That community is not there any more.', values: { topic: 'pool care' } }));
    expect(await ask(postActions.done, other.user, form, owner.id)).toEqual(GONE);
    expect(await ask(postActions.dismiss, other.user, form, owner.id)).toEqual(GONE);
    expect(await ask(postActions.done, owner.user, form, owner.id)).toEqual({ data: { did: 'done' } });
    expect(await ask(postActions.undo, other.user, form, owner.id)).toMatchObject({ failure: { status: 404 } });
    expect((await pageOf(owner)).answered).toMatchObject([{ title: 'Post z' }]);
    await db().update(memberships).set({ workspaceId: owner.workspaceId, role: 'member' }).where(eq(memberships.userId, member.user.id));
    for (const handler of [actions.on, actions.off, postActions.refresh, postActions.done, postActions.undo, postActions.dismiss]) {
      expect(await ask(handler, member.user, { ...form, topic: 'x' }, owner.id)).toEqual(NOT_OWNER);
      await expect(ask(handler, undefined, { ...form, topic: 'x' }, owner.id)).rejects.toThrow(SIGNED_OUT);
    }
    expect(await ask(loadPosts, member.user, undefined, owner.id)).toEqual(NOT_OWNER);
    await expect(ask(loadPosts, undefined, undefined, owner.id)).rejects.toThrow(SIGNED_OUT);
  });
});
