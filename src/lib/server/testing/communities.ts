import { and, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { joinCommunities, setRatio, setStealth } from '../communities.js';
import type { Database, Queryable } from '../db/client.js';
import { communityPosts, findScores, workspaceFinds } from '../db/schema.js';
import { newWorkspaceFind, randomHash } from './finds.js';
import { captureLogs } from './log-capture.js';

/** Adds the community a link is in to a workspace, unless it has it, and returns its id. */
export async function joinAt(db: Queryable, workspaceId: string, url = 'https://www.reddit.com/r/pools/comments/0', site = 'web'): Promise<string> {
  const place = { url, site };
  const id = (await joinCommunities(db, captureLogs().logger, [{ ...place, workspaceIds: [workspaceId] }]))(workspaceId, place);
  if (!id) throw new Error(`${url} is in no community`);
  return id;
}

/** Adds an ordinary post to a community, as a search for them does. */
export async function addPost(db: Queryable, community: { workspaceId: string; communityId: string }, name: string, fields: Partial<typeof communityPosts.$inferInsert> = {}): Promise<string> {
  const [post] = await db.insert(communityPosts).values({ ...community, url: `https://www.reddit.com/r/pools/comments/${name}`, urlHash: name, title: name, summary: 'Asks.', ...fields }).returning({ id: communityPosts.id });
  return post!.id;
}

/** Any score of a find, with the ones around the line stealth mode locks at drawn often. */
export const anyScore = fc.oneof(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 47, max: 52 }));

/** Puts a workspace in stealth mode with finds of these scores in one new subreddit, which takes `ratio` ordinary interactions. */
export async function stealthWith(db: Database, workspaceId: string, scores: readonly number[], ratio: number) {
  await setStealth({ db, logger: captureLogs().logger, now: new Date() }, workspaceId, true);
  const subreddit = `p${randomHash().slice(0, 12)}`;
  const communityId = await joinAt(db, workspaceId, `https://www.reddit.com/r/${subreddit}/comments/0`);
  if (!(await setRatio(db, captureLogs().logger, { workspaceId, platform: `reddit.com/r/${subreddit}`, ratio }))) throw new Error('The ratio was not set');
  const finds = [];
  for (const intent of scores) {
    const find = await newWorkspaceFind(db, workspaceId);
    await db.update(workspaceFinds).set({ communityId }).where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, find.id)));
    await db.update(findScores).set({ intent }).where(and(eq(findScores.workspaceId, workspaceId), eq(findScores.findId, find.id)));
    finds.push(find);
  }
  return { workspaceId, communityId, finds };
}
