import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { markDone } from '#lib/server/actions.js';
import { createUser, type User } from '#lib/server/auth/users.js';
import { joinCommunities } from '#lib/server/communities.js';
import { single } from '#lib/server/db/rows.js';
import { communities, findScores, memberships, workspaceFinds } from '#lib/server/db/schema.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { newWorkspaceFind } from '#lib/server/testing/finds.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const db = () => app.connection.db;
const quiet = () => captureLogs().logger;
const NOT_OWNER = { error: { status: 403, message: 'Only the workspace’s owner can see and change its communities.' } };
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';

async function newOwner() {
  const user = await createUser(db(), quiet(), { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  return { user, workspaceId: single(await db().select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id))).id };
}
/** Gives a workspace a find in the community its link is in, as a run does. */
async function addFind(workspaceId: string, url: string) {
  const { id } = await newWorkspaceFind(db(), workspaceId);
  const place = { url, site: 'web' };
  const communityIn = await joinCommunities(db(), quiet(), [{ ...place, workspaceIds: [workspaceId] }]);
  await db().update(workspaceFinds).set({ communityId: communityIn(workspaceId, place) }).where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, id)));
  return id;
}
const reply = (workspaceId: string, findId: string, at: string) => markDone({ db: db(), logger: quiet(), now: new Date(at) }, { workspaceId, findId }, { type: 'comment', clientId: null, ownUrl: null });

async function ask(handler: unknown, user: User | undefined, form?: Record<string, string>): Promise<Outcome> {
  const event = await webEvent(app.connection, '/app/communities', { method: form ? 'POST' : 'GET', token: user && (await tokenFor(app.connection, user)), form });
  return outcomeOf(() => (handler as (event: never) => unknown)(event as never));
}
type Listed = { id: string; name: string; ratio: number };
const listedTo = async (user: User) => ((await ask(load, user)) as { data: { communities: Listed[] } }).data.communities;

describe('the communities of a workspace', () => {
  it('are those its finds come from, with the replies in each, the last replied in first', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    expect(await listedTo(user)).toEqual([]);
    const [first, second] = [await addFind(workspaceId, 'https://www.reddit.com/r/Pools/comments/1'), await addFind(workspaceId, 'https://www.reddit.com/r/pools/comments/2')];
    const onX = await addFind(workspaceId, 'https://x.com/ana/status/1');
    await addFind(workspaceId, 'https://www.upwork.com/jobs/1');
    await addFind(workspaceId, 'https://news.ycombinator.com/item?id=1');
    // The same subreddit of another workspace has its own replies.
    await reply(other.workspaceId, await addFind(other.workspaceId, 'https://www.reddit.com/r/pools/comments/3'), '2026-12-04T12:00:00Z');
    // So has a post both workspaces found.
    const community = single(await listedTo(other.user)).id;
    await db().insert(workspaceFinds).values({ workspaceId: other.workspaceId, findId: first, communityId: community });
    await db().insert(findScores).values({ workspaceId: other.workspaceId, findId: first, type: 'request', intent: 90, summary: 'Wants a pool.', scoredAt: new Date() });
    await reply(other.workspaceId, first, '2026-12-05T12:00:00Z');
    // Even a find of another workspace that points at a community of this one adds nothing to it.
    const astray = await addFind(other.workspaceId, 'https://www.reddit.com/r/spas/comments/4');
    await db().update(workspaceFinds).set({ communityId: single((await listedTo(user)).filter(({ name }) => name === 'r/pools')).id }).where(and(eq(workspaceFinds.workspaceId, other.workspaceId), eq(workspaceFinds.findId, astray)));
    await reply(other.workspaceId, astray, '2026-12-06T12:00:00Z');
    expect(await listedTo(user)).toMatchObject([{ name: 'Hacker News' }, { name: 'X' }, { name: 'r/pools' }].map(each => ({ ...each, replies: 0, lastReplyAt: null })));
    await reply(workspaceId, first, '2026-12-01T12:00:00Z');
    await reply(workspaceId, second, '2026-12-02T12:00:00Z');
    await reply(workspaceId, onX, '2026-12-03T12:00:00Z');
    expect(await listedTo(user)).toEqual([
      { id: expect.any(String), name: 'X', url: 'https://x.com/', rulesUrl: 'https://help.x.com/en/rules-and-policies/x-rules', ratio: 5, replies: 1, lastReplyAt: new Date('2026-12-03T12:00:00Z') },
      { id: expect.any(String), name: 'r/pools', url: 'https://www.reddit.com/r/pools/', rulesUrl: 'https://www.reddit.com/r/pools/about/rules/', ratio: 9, replies: 2, lastReplyAt: new Date('2026-12-02T12:00:00Z') },
      { id: expect.any(String), name: 'Hacker News', url: 'https://news.ycombinator.com/', rulesUrl: 'https://news.ycombinator.com/newsguidelines.html', ratio: 5, replies: 0, lastReplyAt: null }
    ]);
  });

  it('list the newest first where no reply was made, and stay as their user set them once their finds are gone', async () => {
    const { user, workspaceId } = await newOwner();
    for (const { url, key, day } of [{ url: 'https://news.ycombinator.com/item?id=1', key: 'news.ycombinator.com', day: 2 }, { url: 'https://x.com/ana/status/1', key: 'x.com', day: 3 }, { url: 'https://www.quora.com/q', key: 'quora.com', day: 1 }]) {
      await addFind(workspaceId, url);
      await db().update(communities).set({ createdAt: new Date(Date.UTC(2026, 11, day)) }).where(and(eq(communities.workspaceId, workspaceId), eq(communities.key, key)));
    }
    const [onX, ...rest] = (await listedTo(user)) as [Listed, ...Listed[]];
    expect([onX, ...rest].map(({ name }) => name)).toEqual(['X', 'Hacker News', 'Quora']);
    await ask(actions.ratio, user, { community: onX.id, ratio: '12' });
    await db().delete(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId));
    expect(await listedTo(user)).toEqual([{ ...onX, ratio: 12 }, ...rest]);
    await addFind(workspaceId, 'https://x.com/ana/status/2');
    expect((await listedTo(user)).at(0)).toMatchObject({ id: onX.id, ratio: 12 });
  });

  it('take the number of ordinary interactions their user picks, and keep it when more finds come', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    await addFind(workspaceId, 'https://www.reddit.com/r/pools/comments/1');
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
    await addFind(workspaceId, 'https://www.reddit.com/r/pools/comments/2');
    expect(await listedTo(user)).toMatchObject([{ id: community, ratio: 12 }]);
    await expect(save(undefined, '3')).rejects.toThrow(SIGNED_OUT);
  });

  it('are for the workspace’s owner only', async () => {
    const [{ workspaceId }, member] = [await newOwner(), await newOwner()];
    await addFind(workspaceId, 'https://x.com/ana/status/1');
    await db().update(memberships).set({ workspaceId, role: 'member' }).where(eq(memberships.userId, member.user.id));
    const [{ id }] = (await db().select({ id: communities.id }).from(communities).where(eq(communities.workspaceId, workspaceId))) as [{ id: string }];
    expect(await ask(load, member.user)).toEqual(NOT_OWNER);
    expect(await ask(actions.ratio, member.user, { community: id, ratio: '3' })).toEqual(NOT_OWNER);
    await expect(ask(load, undefined)).rejects.toThrow(SIGNED_OUT);
  });
});
