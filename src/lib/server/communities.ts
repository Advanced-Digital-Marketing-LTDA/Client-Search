import { and, count, desc, eq, gt, isNotNull, isNull, max, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { communityKey, communityOf } from '../search/communities.js';
import type { Books } from './billing/desk.js';
import type { Queryable } from './db/client.js';
import { actions, communities, communityPosts, MOST_ORDINARY, workspaceFinds, workspaces } from './db/schema.js';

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

/** Each of a workspace's communities with the sales replies made in it, and the ordinary interactions done there since the last. */
function standings(db: Queryable, workspaceId: string) {
  const sales = db
    .select({ communityId: workspaceFinds.communityId, replies: count().as('replies'), lastReplyAt: max(actions.doneAt).as('last_reply_at') })
    .from(actions)
    .innerJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, actions.workspaceId), eq(workspaceFinds.findId, actions.findId)))
    .where(eq(actions.workspaceId, workspaceId))
    .groupBy(workspaceFinds.communityId)
    .as('sales');
  const ordinary = db
    .select({ communityId: communityPosts.communityId, done: count().as('done') })
    .from(actions)
    .innerJoin(communityPosts, and(eq(communityPosts.workspaceId, actions.workspaceId), eq(communityPosts.id, actions.postId)))
    .leftJoin(sales, eq(sales.communityId, communityPosts.communityId))
    .where(and(eq(actions.workspaceId, workspaceId), or(isNull(sales.lastReplyAt), gt(actions.doneAt, sales.lastReplyAt))))
    .groupBy(communityPosts.communityId)
    .as('ordinary');
  return db
    .select({ id: communities.id, key: communities.key, ratio: communities.ratio, topic: communities.topic, refreshedAt: communities.refreshedAt, ordinary: sql<number>`coalesce(${ordinary.done}, 0)`.mapWith(Number), replies: sql<number>`coalesce(${sales.replies}, 0)`.mapWith(Number), lastReplyAt: sales.lastReplyAt })
    .from(communities)
    .leftJoin(sales, eq(sales.communityId, communities.id))
    .leftJoin(ordinary, eq(ordinary.communityId, communities.id))
    .orderBy(sql`${sales.lastReplyAt} desc nulls last`, desc(communities.createdAt), communities.key);
}

const named = <C extends { key: string }>({ key, ...row }: C) => {
  const { name, url, rulesUrl } = communityOf(key);
  return { ...row, name, url, rulesUrl };
};

/** A workspace's communities with what its user did in each, the ones replied in last first, then the newest. */
export async function communitiesOf(db: Queryable, logger: Logger, workspaceId: string) {
  const rows = await standings(db, workspaceId).where(eq(communities.workspaceId, workspaceId));
  logger.debug({ workspaceId, communities: rows.length }, 'Communities read');
  return rows.map(named);
}

/** One community of a workspace with what its user did there, or null when the workspace has no such community. */
export async function communityWith(db: Queryable, logger: Logger, workspaceId: string, communityId: string) {
  const [row] = await standings(db, workspaceId).where(and(eq(communities.workspaceId, workspaceId), eq(communities.id, communityId)));
  logger.debug({ workspaceId, communityId, found: row !== undefined }, 'Community read');
  return row ? named(row) : null;
}

/** Why a workspace's find is locked: stealth mode is on, it is not marked done, and its user did fewer ordinary interactions in its community than go before a sales reply there. Null for one that is not. */
export async function lockOf(db: Queryable, logger: Logger, workspaceId: string, findId: string): Promise<{ id: string; name: string; ratio: number; ordinary: number } | null> {
  const [held] = await db
    .select({ communityId: communities.id })
    .from(workspaceFinds)
    .innerJoin(workspaces, eq(workspaces.id, workspaceFinds.workspaceId))
    .innerJoin(communities, and(eq(communities.workspaceId, workspaceFinds.workspaceId), eq(communities.id, workspaceFinds.communityId)))
    .leftJoin(actions, and(eq(actions.workspaceId, workspaceFinds.workspaceId), eq(actions.findId, workspaceFinds.findId)))
    .where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, findId), isNotNull(workspaces.stealthSince), isNull(actions.id)));
  const community = held ? await communityWith(db, logger, workspaceId, held.communityId) : null;
  const locked = community !== null && community.ordinary < community.ratio;
  logger.debug({ workspaceId, findId, locked }, 'Lock of a find read');
  return locked ? { id: community.id, name: community.name, ratio: community.ratio, ordinary: community.ordinary } : null;
}

/** Turns stealth mode of a workspace on or off. Turned on again while it is on, it keeps since when. */
export async function setStealth({ db, logger, now }: Books, workspaceId: string, on: boolean): Promise<void> {
  await db.update(workspaces).set({ stealthSince: on ? sql`coalesce(${workspaces.stealthSince}, ${now})` : null }).where(eq(workspaces.id, workspaceId));
  logger.info({ workspaceId, on }, 'Stealth mode set');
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
