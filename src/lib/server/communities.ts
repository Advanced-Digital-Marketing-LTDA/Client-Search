import { and, count, desc, eq, max, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { communityKey, communityOf } from '../search/communities.js';
import type { Queryable } from './db/client.js';
import { actions, communities, MOST_ORDINARY, workspaceFinds } from './db/schema.js';

/** A workspace and a community it has or gets. */
interface Placed {
  workspaceId: string;
  key: string;
}
const placeOf = ({ workspaceId, key }: Placed) => `${workspaceId} ${key}`;

/** A post with the workspaces that get it. */
interface Given {
  url: string;
  site: string;
  workspaceIds: readonly string[];
}

/** Each community of these posts once for each workspace that gets one, in one order everywhere, so two runs that add the same ones wait for each other rather than deadlock. */
function placesOf(posts: readonly Given[]): Placed[] {
  const places = posts.flatMap(post => {
    const key = communityKey(post);
    return key === null ? [] : post.workspaceIds.map(workspaceId => ({ workspaceId, key }));
  });
  return [...new Map(places.map(place => [placeOf(place), place]))].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, place]) => place);
}

/**
 * Adds the communities of posts to the workspaces that get them, unless they have them, and returns a way to look up the
 * id of a post's community in one of those workspaces: null for a post in none. The workspaces must be locked.
 */
export async function joinCommunities(tx: Queryable, logger: Logger, posts: readonly Given[]): Promise<(workspaceId: string, post: Pick<Given, 'url' | 'site'>) => string | null> {
  const placed = placesOf(posts);
  const ids = new Map<string, string>();
  if (placed.length > 0) {
    const joined = await tx.insert(communities).values(placed.map(place => ({ ...place, ratio: communityOf(place.key).ratio }))).onConflictDoNothing().returning({ id: communities.id });
    logger.debug({ workspaceIds: [...new Set(placed.map(place => place.workspaceId))], joined: joined.length }, 'Communities joined');
    const rows = await tx.select().from(communities).where(or(...placed.map(({ workspaceId, key }) => and(eq(communities.workspaceId, workspaceId), eq(communities.key, key)))));
    for (const row of rows) ids.set(placeOf(row), row.id);
  }
  return (workspaceId, post) => {
    const key = communityKey(post);
    if (key === null) return null;
    const id = ids.get(placeOf({ workspaceId, key }));
    if (id === undefined) throw new Error(`Community ${key} of workspace ${workspaceId} was not joined`);
    return id;
  };
}

/** A workspace's communities with the sales replies made in each, the ones replied in last first, then the newest. */
export async function communitiesOf(db: Queryable, logger: Logger, workspaceId: string) {
  const lastReplyAt = max(actions.doneAt);
  const rows = await db
    .select({ id: communities.id, key: communities.key, ratio: communities.ratio, replies: count(actions.id), lastReplyAt })
    .from(communities)
    .leftJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, communities.workspaceId), eq(workspaceFinds.communityId, communities.id)))
    .leftJoin(actions, and(eq(actions.workspaceId, workspaceFinds.workspaceId), eq(actions.findId, workspaceFinds.findId)))
    .where(eq(communities.workspaceId, workspaceId))
    .groupBy(communities.id)
    .orderBy(sql`${lastReplyAt} desc nulls last`, desc(communities.createdAt), communities.key);
  logger.debug({ workspaceId, communities: rows.length }, 'Communities read');
  return rows.map(({ key, ...row }) => {
    const { name, url, rulesUrl } = communityOf(key);
    return { ...row, name, url, rulesUrl };
  });
}

const RATIO_ERROR = `Use a whole number from 1 to ${MOST_ORDINARY}.`;

/** What the form that changes a community's ratio must hold. */
export const ratioForm = z.object({
  community: z.uuid('Pick a community from the list.'),
  ratio: z.string().trim().regex(/^\d{1,3}$/, RATIO_ERROR).transform(Number).refine(ratio => ratio >= 1 && ratio <= MOST_ORDINARY, RATIO_ERROR)
});

/** Sets how many ordinary interactions go before each sales reply in a workspace's community. False when it has no such community. */
export async function setRatio(db: Queryable, logger: Logger, { workspaceId, communityId, ratio }: { workspaceId: string; communityId: string; ratio: number }): Promise<boolean> {
  const changed = await db.update(communities).set({ ratio }).where(and(eq(communities.id, communityId), eq(communities.workspaceId, workspaceId))).returning({ id: communities.id });
  logger.debug({ workspaceId, communityId, ratio, found: changed.length > 0 }, 'Tried to set a community ratio');
  return changed.length > 0;
}
