import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { markDone } from '#lib/server/actions.js';
import { createUser, type User } from '#lib/server/auth/users.js';
import { joinCommunities } from '#lib/server/communities.js';
import { creditBalance, holdWorkspace } from '#lib/server/billing/credits.js';
import { single } from '#lib/server/db/rows.js';
import { actions as marks, clientDays, clientReports, clients, clientTasks, communities, communityPosts, creditEntries, findScores, memberships, workspaceFinds, workspaces } from '#lib/server/db/schema.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { addPost, joinAt } from '#lib/server/testing/communities.js';
import type { Queryable } from '#lib/server/db/client.js';
import { whileHeld } from '#lib/server/testing/locks.js';
import { newWorkspaceFind } from '#lib/server/testing/finds.js';
import { LIMITS } from '#lib/server/limits.js';
import { LOOK_CALLS } from '#lib/server/ordinary.js';
import { CREDITS } from '#lib/server/runner/plan.js';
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
  // Each search makes a few calls: those a test queues no answer for find nothing.
  outside.respond('/perplexity/search', () => ({ body: { results: [] } }));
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
async function addFind({ workspaceId, url, site = 'web' }: { workspaceId: string; url: string; site?: string }) {
  const { id } = await newWorkspaceFind(db(), workspaceId);
  const place = { url, site };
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
type Listed = { key: string; name: string; ratio: number; communities: { id: string; name: string }[] };
const listedTo = async (user: User) => ((await ask(load, user)) as { data: { platforms: Listed[] } }).data.platforms;
/** The id of a workspace's only community. */
const onlyOf = async (user: User) => single(single(await listedTo(user)).communities).id;

describe('the communities of a workspace', () => {
  it('are those its finds come from, each subreddit alone and others by platform, with the replies there, the last replied on first', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    expect(await listedTo(user)).toEqual([]);
    const [first, second] = [await addFind({ workspaceId, url: 'https://www.reddit.com/r/Pools/comments/1' }), await addFind({ workspaceId, url: 'https://www.reddit.com/r/spas/comments/2' })];
    const onX = await addFind({ workspaceId, url: 'https://x.com/ana/status/1' });
    await addFind({ workspaceId, url: 'https://www.upwork.com/jobs/1' });
    await addFind({ workspaceId, url: 'https://news.ycombinator.com/item?id=1' });
    // The same subreddit of another workspace has its own replies.
    await reply({ ...other, findId: await addFind({ ...other, url: 'https://www.reddit.com/r/pools/comments/3' }), at: '2026-12-04T12:00:00Z' });
    // So has a post both workspaces found.
    const community = await onlyOf(other.user);
    await db().insert(workspaceFinds).values({ workspaceId: other.workspaceId, findId: first, communityId: community });
    await db().insert(findScores).values({ workspaceId: other.workspaceId, findId: first, type: 'request', intent: 90, summary: 'Wants a pool.', scoredAt: new Date() });
    await reply({ ...other, findId: first, at: '2026-12-05T12:00:00Z' });
    expect(await listedTo(user)).toMatchObject([{ name: 'Hacker News' }, { name: 'X' }, { name: 'r/spas' }, { name: 'r/pools' }].map(each => ({ ...each, replies: 0, lastReplyAt: null })));
    await reply({ workspaceId, findId: first, at: '2026-12-01T12:00:00Z' });
    await reply({ workspaceId, findId: second, at: '2026-12-02T12:00:00Z' });
    await reply({ workspaceId, findId: onX, at: '2026-12-03T12:00:00Z' });
    const place = (name: string, url: string, rulesUrl: string) => ({ id: expect.any(String) as string, name, url, rulesUrl });
    expect(await listedTo(user)).toEqual([
      { key: 'x.com', name: 'X', ratio: 5, ordinary: 0, replies: 1, lastReplyAt: new Date('2026-12-03T12:00:00Z'), communities: [place('X', 'https://x.com/', 'https://help.x.com/en/rules-and-policies/x-rules')] },
      { key: 'reddit.com/r/spas', name: 'r/spas', ratio: 9, ordinary: 0, replies: 1, lastReplyAt: new Date('2026-12-02T12:00:00Z'), communities: [place('r/spas', 'https://www.reddit.com/r/spas/', 'https://www.reddit.com/r/spas/about/rules/')] },
      { key: 'reddit.com/r/pools', name: 'r/pools', ratio: 9, ordinary: 0, replies: 1, lastReplyAt: new Date('2026-12-01T12:00:00Z'), communities: [place('r/pools', 'https://www.reddit.com/r/pools/', 'https://www.reddit.com/r/pools/about/rules/')] },
      { key: 'news.ycombinator.com', name: 'Hacker News', ratio: 5, ordinary: 0, replies: 0, lastReplyAt: null, communities: [place('Hacker News', 'https://news.ycombinator.com/', 'https://news.ycombinator.com/newsguidelines.html')] }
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
    await ask(actions.ratio, user, { platform: 'x.com', ratio: '12' });
    await db().delete(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId));
    expect(await listedTo(user)).toEqual([{ ...onX, ratio: 12 }, ...rest]);
    await addFind({ workspaceId, url: 'https://x.com/ana/status/2' });
    expect((await listedTo(user)).at(0)).toMatchObject({ communities: onX.communities, ratio: 12 });
  });

  it('take the number of ordinary interactions their user picks for a platform, also those that come later', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    for (const url of ['https://www.reddit.com/r/pools/comments/1', 'https://www.reddit.com/r/spas/comments/1', 'https://mastodon.example/@ana/1', 'https://x.com/ana/status/1']) await addFind({ workspaceId, url, site: 'mastodon' });
    const save = (as: User | undefined, ratio: string, platform = 'reddit.com/r/pools') => ask(actions.ratio, as, { platform, ratio });
    const ratios = async () => Object.fromEntries((await listedTo(user)).map(({ name, ratio }) => [name, ratio]));
    expect(await ratios()).toEqual({ 'r/pools': 9, 'r/spas': 9, Mastodon: 5, X: 5 });
    for (const ratio of ['1', ' 50 ', '12']) {
      expect(await save(user, ratio)).toEqual({ data: { changed: 'reddit.com/r/pools' } });
      expect(await ratios()).toEqual({ 'r/pools': Number(ratio), 'r/spas': 9, Mastodon: 5, X: 5 });
    }
    expect(await save(user, '7', 'mastodon')).toEqual({ data: { changed: 'mastodon' } });
    for (const ratio of ['0', '51', '-1', '1.5', '', 'nine']) expect(await save(user, ratio)).toEqual({ failure: { status: 400, data: { errors: { ratio: 'Use a whole number from 1 to 50.' }, values: { platform: 'reddit.com/r/pools', ratio } } } });
    const gone = { failure: { status: 404, data: { errors: { form: 'That community is not there any more.' }, values: {} } } };
    expect(await save(user, '3', 'quora.com')).toEqual(gone);
    expect(await save(other.user, '3')).toEqual(gone);
    for (const none of ['example.com', 'reddit.com', 'reddit.com/r/', 'reddit.com/r/u_ana', 'reddit.com/r/U_ana', 'reddit.com/r/Pools', 'linkedin.com/groups/1', '']) expect(await save(user, '3', none)).toMatchObject({ failure: { status: 400, data: { errors: { platform: 'Pick a community from the list.' } } } });
    for (const url of ['https://www.reddit.com/r/tiles/comments/2', 'https://other.example/@ana/1']) await addFind({ workspaceId, url, site: 'mastodon' });
    expect(await ratios()).toEqual({ 'r/pools': 12, 'r/spas': 9, 'r/tiles': 9, Mastodon: 7, X: 5 });
    expect(await db().select({ key: communities.key, ratio: communities.ratio }).from(communities).where(eq(communities.workspaceId, workspaceId)).orderBy(communities.key)).toEqual([['mastodon.example', 7], ['other.example', 7], ['reddit.com/r/pools', 12], ['reddit.com/r/spas', 9], ['reddit.com/r/tiles', 9], ['x.com', 5]].map(([key, ratio]) => ({ key, ratio })));
    await expect(save(undefined, '3')).rejects.toThrow(SIGNED_OUT);
  });

  it('go by the highest number on their platform while they hold different ones, and share one once their user saves it', async () => {
    const { user, workspaceId } = await newOwner();
    for (const [group, ratio] of [['1', 4], ['2', 11], ['3', 9]] as const) {
      await addFind({ workspaceId, url: `https://www.linkedin.com/groups/${group}` });
      await db().update(communities).set({ ratio }).where(and(eq(communities.workspaceId, workspaceId), eq(communities.key, `linkedin.com/groups/${group}`)));
    }
    expect(single(await listedTo(user)).ratio).toBe(11);
    await ask(actions.ratio, user, { platform: 'linkedin.com', ratio: '4' });
    expect(single(await listedTo(user)).ratio).toBe(4);
  });

  it('share the number saved while one of them is joining', async () => {
    const { user, workspaceId } = await newOwner();
    await addFind({ workspaceId, url: 'https://www.linkedin.com/groups/1' });
    const joining = async (tx: Queryable) => {
      await holdWorkspace(tx, workspaceId);
      await joinCommunities(tx, quiet(), [{ url: 'https://www.linkedin.com/groups/2', site: 'linkedin', workspaceIds: [workspaceId] }]);
    };
    expect(await whileHeld(db(), { first: joining, waiter: 'clientsearch-web', table: workspaces, later: () => ask(actions.ratio, user, { platform: 'linkedin.com', ratio: '3' }) })).toEqual({ data: { changed: 'linkedin.com' } });
    expect(single(await listedTo(user))).toMatchObject({ ratio: 3, communities: [{}, {}] });
  });

  it('are for the workspace’s owner only', async () => {
    const [{ workspaceId }, member] = [await newOwner(), await newOwner()];
    await addFind({ workspaceId, url: 'https://x.com/ana/status/1' });
    await db().update(memberships).set({ workspaceId, role: 'member' }).where(eq(memberships.userId, member.user.id));
    expect(await ask(load, member.user)).toEqual(NOT_OWNER);
    expect(await ask(actions.ratio, member.user, { platform: 'x.com', ratio: '3' })).toEqual(NOT_OWNER);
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
  /** The credits one search takes. */
  const LOOK = LOOK_CALLS * CREDITS.perplexity.perCall;
  const found = (...ids: string[]) => outside.answer(PERPLEXITY, { body: { results: ids.map(id => ({ title: `Post ${id}`, url: `https://www.reddit.com/r/pools/comments/${id}/`, snippet: 'Why is it green?', date: null })) } });
  const picked = (...posts: number[]) => outside.answer(MESSAGES_PATH, claudeAnswer({ posts: posts.map(post => ({ post, summary: 'Asks why it is green.' })) }));
  interface Page {
    community: { ordinary: number };
    toAnswer: { id: string; title: string }[];
    waiting: number;
    answered: { id: string; title: string; type: string; ownUrl: string | null }[];
    credits: number;
    most: number;
  }
  /** An owner with credits and the community r/pools. */
  async function newCommunity(credits = 2 * LOOK) {
    const owner = await newOwner();
    await addFind({ ...owner, url: 'https://www.reddit.com/r/pools/comments/0' });
    if (credits > 0) await db().insert(creditEntries).values({ workspaceId: owner.workspaceId, amount: credits, reason: 'test grant' });
    return { ...owner, id: await onlyOf(owner.user) };
  }
  /** A community and who asks for it. */
  interface Place {
    user: User | undefined;
    id: string;
  }
  const pageOf = async ({ user, id }: Place) => ((await ask(loadPosts, user, undefined, id)) as { data: Page }).data;
  const look = ({ user, id }: Place, keyword = '') => ask(postActions.refresh, user, { keyword }, id);
  interface Refusal {
    status: number;
    message: string;
    values?: Record<string, string>;
    field?: string;
  }
  const refused = ({ status, message, values = {}, field = 'form' }: Refusal) => ({ failure: { status, data: { errors: { [field]: message }, values } } });
  const GONE = refused({ status: 404, message: 'That post is not on your list any more.' });

  it('are also shown for the other groups of a platform that counts together, never for another subreddit', async () => {
    const { user, workspaceId } = await newOwner();
    const at = (url: string) => joinAt(db(), workspaceId, url);
    const [one, two] = [await at('https://www.linkedin.com/groups/1'), await at('https://www.linkedin.com/groups/2')];
    const [pools, spas] = [await at('https://www.reddit.com/r/pools'), await at('https://www.reddit.com/r/spas')];
    for (const communityId of [two, spas]) await addPost(db(), { workspaceId, communityId }, communityId);
    const elsewhere = async (id: string) => ((await ask(loadPosts, user, undefined, id)) as { data: { elsewhere: unknown[] } }).data.elsewhere;
    expect(await elsewhere(one)).toEqual([{ id: two, name: 'LinkedIn group 2', waiting: 1 }]);
    expect(await elsewhere(pools)).toEqual([]);
  });

  it('are looked for at random or by a keyword, answered by hand and counted', async () => {
    const { user, workspaceId, id } = await newCommunity();
    expect(await pageOf({ user, id })).toMatchObject({ toAnswer: [], waiting: 0, answered: [], credits: LOOK, most: 18 });
    found('a', 'b', 'c');
    picked(1, 2, 3);
    expect(await look({ user, id }, ' ')).toEqual({ data: { added: 3, keyword: null } });
    expect(claudeRequest(single(outside.received().slice(-1))).context).toEqual({ community: 'r/pools', topic: null });
    expect(await creditBalance(db(), workspaceId)).toBe(LOOK);
    const before = await pageOf({ user, id });
    expect(before).toMatchObject({ waiting: 3 });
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

  it('start with the client whose page the user came from, unless the workspace has no such client', async () => {
    const [{ user, workspaceId, id }, other] = [await newCommunity(), await newOwner()];
    const client = { name: 'Acme', tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: false, email: false, nextAt: new Date('2460-01-01T00:00:00Z') };
    const [acme, best, theirs] = (await db().insert(clients).values([{ ...client, workspaceId }, { ...client, workspaceId, name: 'Best' }, { ...client, workspaceId: other.workspaceId }]).returning({ id: clients.id })).map(row => row.id) as [string, string, string];
    await db().insert(clientDays).values({ clientId: best, day: '2026-12-01', wanted: 1, picked: 1 });
    await db().insert(clientTasks).values({ workspaceId, findId: await addFind({ workspaceId, url: 'https://www.reddit.com/r/pools/comments/8' }), clientId: best, day: '2026-12-01' });
    const from = async (query: string) => {
      const event = await webEvent(app.connection, `/app/communities/${id}${query}`, { method: 'GET', token: await tokenFor(app.connection, user) });
      Object.assign(event, { params: { id } });
      return ((await outcomeOf(() => (loadPosts as (event: never) => unknown)(event as never))) as { data: { forClient: string | null } }).data.forClient;
    };
    expect(await from(`?client=${acme}`)).toBe(acme);
    for (const query of ['', `?client=${theirs}`, '?client=x']) expect(await from(query)).toBe(best);
  });

  it('are looked for by a keyword of up to 100 characters', async () => {
    const own = await newCommunity();
    const keyword = 'a'.repeat(100);
    found('a');
    picked(1);
    expect(await look(own, ` ${keyword} `)).toEqual({ data: { added: 1, keyword } });
    expect(claudeRequest(single(outside.received().slice(-1))).context).toEqual({ community: 'r/pools', topic: keyword });
  });

  it('refuse what the form may not hold', async () => {
    const { user, id } = await newCommunity();
    const calls = outside.received().length;
    const long = 'a'.repeat(101);
    expect(await look({ user, id }, long)).toEqual(refused({ status: 400, message: 'Use 100 characters or fewer.', values: { keyword: long }, field: 'keyword' }));
    for (const keyword of ['@nextjs', 'u/ana ana@example.com', 'instagram: joe', 'ask for Dave', 'pumps ana@example.com', '\u200b', '?!']) expect(await look({ user, id }, keyword)).toEqual(refused({ status: 400, message: 'Type a topic in words, without usernames, names of people, links, email addresses or phone numbers.', values: { keyword }, field: 'keyword' }));
    expect(outside.received()).toHaveLength(calls);
    const post = randomUUID();
    expect(await ask(postActions.done, user, { post, type: 'bid', link: 'pools' }, id)).toMatchObject({ failure: { status: 400, data: { errors: { type: 'Pick what you did.', link: expect.stringContaining('Use the full link') }, values: { post, type: 'bid', link: 'pools' } } } });
    for (const action of [postActions.done, postActions.undo, postActions.dismiss]) expect(await ask(action, user, { post: 'x', type: 'comment' }, id)).toMatchObject({ failure: { status: 400, data: { errors: { post: 'Pick a post from the list.' } } } });
  });

  it('say why none were looked for, and take no credits for it', async () => {
    const { user, workspaceId, id } = await newCommunity(LOOK);
    outside.answer(PERPLEXITY, { status: 500, body: 'down' });
    expect(await look({ user, id }, ' pumps ')).toEqual(refused({ status: 503, message: 'Perplexity could not run the search. Try again in a minute. No credits were taken.', values: { keyword: 'pumps' } }));
    found('a');
    outside.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await look({ user, id }, ' pumps ')).toEqual(refused({ status: 422, message: 'Claude could not pick posts from what this search found. Try again. No credits were taken.', values: { keyword: 'pumps' } }));
    found('a');
    outside.answer(MESSAGES_PATH, { status: 529, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'No.' } } });
    expect(await look({ user, id }, ' pumps ')).toEqual(refused({ status: 503, message: 'Claude is busy or down. Try again in a minute. No credits were taken.', values: { keyword: 'pumps' } }));
    expect(await creditBalance(db(), workspaceId)).toBe(LOOK);
    await db().update(communities).set({ refreshingAt: new Date() }).where(eq(communities.id, id));
    expect(await look({ user, id }, ' pumps ')).toEqual(refused({ status: 409, message: 'A search for posts here is still running. Reload the page in a few minutes.', values: { keyword: 'pumps' } }));
    const poor = await newCommunity(0);
    expect(await look(poor, 'pumps')).toEqual(refused({ status: 409, message: 'You have too few credits left for this search.', values: { keyword: 'pumps' } }));
    // On the lifetime plan the keys are the user's own, and none is saved.
    await db().update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, poor.workspaceId));
    expect(await look(poor, 'pumps')).toEqual(refused({ status: 409, message: 'Save the key of a search service that covers the whole web in Provider keys first, such as Perplexity or Brave.', values: { keyword: 'pumps' } }));
    expect(await pageOf(poor)).toMatchObject({ credits: 0 });
  });

  it('tell when a search took so long that its posts were not kept', async () => {
    const { user, id } = await newCommunity(LOOK);
    outside.answer(PERPLEXITY, { body: { results: [] }, delayMs: 500 });
    const before = outside.received().length;
    const asked = look({ user, id });
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + 1), { timeout: 5_000, interval: 5 });
    await db().update(communities).set({ refreshingAt: null }).where(eq(communities.id, id));
    expect(await asked).toEqual(refused({ status: 503, message: 'This search took too long, so its posts were not kept. Try again. No credits were taken.', values: { keyword: '' } }));
  });

  it('are looked for a limited number of times an hour', async () => {
    const { user, id } = await newCommunity(0);
    for (let at = 0; at < LIMITS.ordinaryPosts.max; at += 1) expect(await look({ user, id })).toMatchObject({ failure: { status: 409 } });
    expect(await look({ user, id }, 'pumps')).toMatchObject({ failure: { status: 429, data: { values: { keyword: 'pumps' } } } });
  });

  it('stop being looked for when the user leaves, and take no credits for it', async () => {
    const { user, workspaceId, id } = await newCommunity(LOOK);
    const leaving = new AbortController();
    outside.answer(PERPLEXITY, { body: { results: [] }, delayMs: 2_000 });
    const event = await webEvent(app.connection, '/app', { method: 'POST', token: await tokenFor(app.connection, user), form: {} });
    Object.assign(event, { params: { id }, request: new Request(event.request, { signal: leaving.signal }) });
    const before = outside.received().length;
    const asked = outcomeOf(() => (postActions.refresh as (event: never) => unknown)(event as never));
    asked.catch(() => undefined);
    await vi.waitFor(() => expect(outside.received()).toHaveLength(before + 1), { timeout: 5_000, interval: 5 });
    expect(await creditBalance(db(), workspaceId)).toBe(0);
    leaving.abort();
    await asked.catch(() => undefined);
    expect(await creditBalance(db(), workspaceId)).toBe(LOOK);
  });

  it('are for the workspace’s owner only', async () => {
    const [owner, other, member] = [await newCommunity(), await newCommunity(), await newOwner()];
    const post = single(await db().insert(communityPosts).values({ workspaceId: owner.workspaceId, communityId: owner.id, url: 'https://www.reddit.com/r/pools/comments/z', urlHash: 'z', title: 'Post z', summary: 'Asks.' }).returning({ id: communityPosts.id }));
    const form = { post: post.id, type: 'comment', link: '' };
    const NOT_FOUND = { error: { status: 404, message: 'Not Found' } };
    expect(await ask(loadPosts, other.user, undefined, owner.id)).toEqual(NOT_FOUND);
    expect(await ask(loadPosts, owner.user, undefined, 'x')).toEqual(NOT_FOUND);
    expect(await look({ ...owner, user: other.user })).toEqual(refused({ status: 404, message: 'That community is not there any more.', values: { keyword: '' } }));
    expect(await ask(postActions.done, other.user, form, owner.id)).toEqual(GONE);
    expect(await ask(postActions.dismiss, other.user, form, owner.id)).toEqual(GONE);
    expect(await ask(postActions.done, owner.user, form, owner.id)).toEqual({ data: { did: 'done' } });
    expect(await ask(postActions.undo, other.user, form, owner.id)).toMatchObject({ failure: { status: 404 } });
    expect((await pageOf(owner)).answered).toMatchObject([{ title: 'Post z' }]);
    await db().update(memberships).set({ workspaceId: owner.workspaceId, role: 'member' }).where(eq(memberships.userId, member.user.id));
    for (const handler of [actions.on, actions.off, postActions.refresh, postActions.done, postActions.undo, postActions.dismiss]) {
      expect(await ask(handler, member.user, form, owner.id)).toEqual(NOT_OWNER);
      await expect(ask(handler, undefined, form, owner.id)).rejects.toThrow(SIGNED_OUT);
    }
    expect(await ask(loadPosts, member.user, undefined, owner.id)).toEqual(NOT_OWNER);
    await expect(ask(loadPosts, undefined, undefined, owner.id)).rejects.toThrow(SIGNED_OUT);
  });
});
