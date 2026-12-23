import { joinCommunities } from '../communities.js';
import type { Queryable } from '../db/client.js';
import { communityPosts } from '../db/schema.js';
import { captureLogs } from './log-capture.js';

/** Adds the community a link is in to a workspace, unless it has it, and returns its id. */
export async function joinAt(db: Queryable, workspaceId: string, url = 'https://www.reddit.com/r/pools/comments/0', site = 'web'): Promise<string> {
  const place = { url, site };
  return (await joinCommunities(db, captureLogs().logger, [{ ...place, workspaceIds: [workspaceId] }]))(workspaceId, place)!;
}

/** Adds an ordinary post to a community, as a search for them does. */
export async function addPost(db: Queryable, community: { workspaceId: string; communityId: string }, name: string, fields: Partial<typeof communityPosts.$inferInsert> = {}): Promise<string> {
  const [post] = await db.insert(communityPosts).values({ ...community, url: `https://www.reddit.com/r/pools/comments/${name}`, urlHash: name, title: name, summary: 'Asks.', ...fields }).returning({ id: communityPosts.id });
  return post!.id;
}
