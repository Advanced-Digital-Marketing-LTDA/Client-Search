import { and, count, desc, eq, gt, gte, inArray, isNotNull, isNull, max, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { OrdinaryFirst } from '../tasks.js';
import { communityKey, communityOf, COUNTS_ALONE, isPlatform, LOCKED_FROM, MASTODON, PLATFORM_DOMAINS, platformOf, type Platform } from '../search/communities.js';
import type { Books } from './billing/desk.js';
import type { Queryable } from './db/client.js';
import { actions, communities, communityPosts, findScores, MOST_ORDINARY, workspaceFinds, workspaces } from './db/schema.js';
import { ofScore } from './finds.js';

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

/** A way to look up how many ordinary interactions go before each sales reply in a community that joins one of these workspaces: as many as on its platform already, or what fits the platform when it is the first there. */
async function ratiosFor(tx: Queryable, workspaceIds: Iterable<string>): Promise<(place: Placed) => number> {
  const set = new Map<string, number | null>();
  for (const workspaceId of workspaceIds) for (const { platform, ratio } of await ratiosIn(tx, workspaceId)) set.set(placeOf({ workspaceId, key: platform }), ratio);
  return ({ workspaceId, key }) => set.get(placeOf({ workspaceId, key: platformOf(key).key })) ?? communityOf(key).ratio;
}

/**
 * Adds the communities of posts to the workspaces that get them, unless they have them, and returns a way to look up the
 * id of a post's community in one of those workspaces: null for a post in none. The workspaces must be locked.
 */
export async function joinCommunities(tx: Queryable, logger: Logger, posts: readonly Given[]): Promise<(workspaceId: string, post: Pick<Given, 'url' | 'site'>) => string | null> {
  const placed = placesOf(posts);
  const ids = new Map<string, string>();
  if (placed.length > 0) {
    const ratios = await ratiosFor(tx, new Set(placed.map(place => place.workspaceId)));
    const joined = await tx.insert(communities).values(placed.map(place => ({ ...place, ratio: ratios(place) }))).onConflictDoNothing().returning({ id: communities.id });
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

const siteOfKey = sql`split_part(${communities.key}, '/', 1)`;
const PLATFORM_LIST = sql.raw(PLATFORM_DOMAINS.map(domain => `'${domain}'`).join(', '));
const MASTODON_KEY = sql.raw(`'${MASTODON.key}'`);
const ALONE_SITE = sql.raw(`'${COUNTS_ALONE}'`);
/** The key of the platform a community is on, as `platformOf` tells it. Its text is the same each time, so a query can group by it. */
const platformKey = sql<string>`case when ${siteOfKey} = ${ALONE_SITE} then ${communities.key} when ${siteOfKey} in (${PLATFORM_LIST}) then ${siteOfKey} else ${MASTODON_KEY} end`;

/** A platform, by its key, in a workspace. */
export interface OwnPlatform {
  workspaceId: string;
  platform: string;
}

/** The ids of a workspace's communities on a platform. */
export const idsOn = (db: Queryable, { workspaceId, platform }: OwnPlatform) => db.select({ id: communities.id }).from(communities).where(and(eq(communities.workspaceId, workspaceId), eq(platformKey, platform)));

/** How many ordinary interactions go before each sales reply on each platform of a workspace. Its communities on one hold the same number, except some from when each had its own: the highest counts. */
const ratiosIn = (db: Queryable, workspaceId: string) => db.select({ platform: platformKey.as('ratio_platform'), ratio: max(communities.ratio).as('platform_ratio') }).from(communities).where(eq(communities.workspaceId, workspaceId)).groupBy(platformKey);

/** Each of a workspace's communities with the sales replies made on its platform, and the ordinary interactions done anywhere there since the last one to a find that stealth mode locks. */
function standings(db: Queryable, workspaceId: string) {
  const ratios = ratiosIn(db, workspaceId).as('ratios');
  const sales = db
    .select({
      platform: platformKey.as('sales_platform'),
      replies: count().as('replies'),
      lastReplyAt: max(actions.doneAt).as('last_reply_at'),
      countsFrom: sql<Date | null>`max(${actions.doneAt}) filter (where ${findScores.intent} >= ${LOCKED_FROM})`.as('counts_from')
    })
    .from(actions)
    .innerJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, actions.workspaceId), eq(workspaceFinds.findId, actions.findId)))
    .innerJoin(findScores, ofScore)
    .innerJoin(communities, eq(communities.id, workspaceFinds.communityId))
    .where(eq(actions.workspaceId, workspaceId))
    .groupBy(platformKey)
    .as('sales');
  const ordinary = db
    .select({ platform: platformKey.as('ordinary_platform'), done: count().as('done') })
    .from(actions)
    .innerJoin(communityPosts, and(eq(communityPosts.workspaceId, actions.workspaceId), eq(communityPosts.id, actions.postId)))
    .innerJoin(communities, eq(communities.id, communityPosts.communityId))
    .leftJoin(sales, eq(sales.platform, platformKey))
    .where(and(eq(actions.workspaceId, workspaceId), or(isNull(sales.countsFrom), gt(actions.doneAt, sales.countsFrom))))
    .groupBy(platformKey)
    .as('ordinary');
  return db
    .select({ id: communities.id, key: communities.key, ratio: sql<number>`${ratios.ratio}`.mapWith(Number), refreshedAt: communities.refreshedAt, ordinary: sql<number>`coalesce(${ordinary.done}, 0)`.mapWith(Number), replies: sql<number>`coalesce(${sales.replies}, 0)`.mapWith(Number), lastReplyAt: sales.lastReplyAt })
    .from(communities)
    .innerJoin(ratios, eq(ratios.platform, platformKey))
    .leftJoin(sales, eq(sales.platform, platformKey))
    .leftJoin(ordinary, eq(ordinary.platform, platformKey))
    .orderBy(sql`${sales.lastReplyAt} desc nulls last`, desc(communities.createdAt), communities.key);
}

const named = <C extends { key: string }>({ key, ...row }: C) => {
  const { name, url, rulesUrl } = communityOf(key);
  return { ...row, name, url, rulesUrl, platform: platformOf(key) };
};

/** The platforms a workspace has communities on, with what its user did on each and its communities there: the ones replied on last first, then those with the newest community. */
export async function platformsOf(db: Queryable, logger: Logger, workspaceId: string) {
  const rows = (await standings(db, workspaceId).where(eq(communities.workspaceId, workspaceId))).map(named);
  const platforms = [...Map.groupBy(rows, ({ platform }) => platform.key).values()].map(on => {
    const { platform, ratio, ordinary, replies, lastReplyAt } = on[0]!;
    return { ...platform, ratio, ordinary, replies, lastReplyAt, communities: on.map(({ id, name, url, rulesUrl }) => ({ id, name, url, rulesUrl })) };
  });
  logger.debug({ workspaceId, communities: rows.length, platforms: platforms.length }, 'Communities read');
  return platforms;
}

/** One community of a workspace with what its user did on its platform, or null when the workspace has no such community. */
export async function communityWith(db: Queryable, logger: Logger, workspaceId: string, communityId: string) {
  const [row] = await standings(db, workspaceId).where(and(eq(communities.workspaceId, workspaceId), eq(communities.id, communityId)));
  logger.debug({ workspaceId, communityId, found: row !== undefined }, 'Community read');
  return row ? named(row) : null;
}

/** How many ordinary interactions go before each sales reply in each of a workspace's communities now, by their ids. */
export async function ratiosOf(db: Queryable, workspaceId: string): Promise<Record<string, number>> {
  return Object.fromEntries((await standings(db, workspaceId).where(eq(communities.workspaceId, workspaceId))).map(({ id, ratio }) => [id, ratio]));
}

/** A community finds are in, with how many ordinary interactions its user did anywhere on its platform since their last sales reply there to a find that scores `LOCKED_FROM` or more. */
export interface Place {
  id: string;
  name: string;
  platform: Platform;
  ratio: number;
  ordinary: number;
}

/** In stealth mode, those of a workspace's finds that score `LOCKED_FROM` or more, are in a community and are not marked done, each with that community; none while it is off. */
async function toReply(db: Queryable, workspaceId: string, findIds: readonly string[]): Promise<{ findId: string; place: Place }[]> {
  const held = await db
    .select({ findId: workspaceFinds.findId, communityId: communities.id })
    .from(workspaceFinds)
    .innerJoin(findScores, ofScore)
    .innerJoin(workspaces, eq(workspaces.id, workspaceFinds.workspaceId))
    .innerJoin(communities, and(eq(communities.workspaceId, workspaceFinds.workspaceId), eq(communities.id, workspaceFinds.communityId)))
    .leftJoin(actions, and(eq(actions.workspaceId, workspaceFinds.workspaceId), eq(actions.findId, workspaceFinds.findId)))
    .where(and(eq(workspaceFinds.workspaceId, workspaceId), inArray(workspaceFinds.findId, [...findIds]), isNotNull(workspaces.stealthSince), isNull(actions.id), gte(findScores.intent, LOCKED_FROM)));
  if (held.length === 0) return [];
  const rows = await standings(db, workspaceId).where(and(eq(communities.workspaceId, workspaceId), inArray(communities.id, held.map(({ communityId }) => communityId))));
  return rows.flatMap(({ id, key, ratio, ordinary }) => {
    const place = { id, name: communityOf(key).name, platform: platformOf(key), ratio, ordinary };
    return held.filter(({ communityId }) => communityId === id).map(({ findId }) => ({ findId, place }));
  });
}

/** Whether finds in a community wait for more ordinary interactions on its platform. */
const isLocked = ({ ordinary, ratio }: Place) => ordinary < ratio;

/** The locks of those of a workspace's finds that are locked: stealth mode is on, they score `LOCKED_FROM` or more and are not marked done, and its user did fewer ordinary interactions on their community's platform than go before a sales reply there. */
export async function locksOf(db: Queryable, logger: Logger, workspaceId: string, findIds: readonly string[]): Promise<Map<string, Place>> {
  const locks = new Map((await toReply(db, workspaceId, findIds)).filter(({ place }) => isLocked(place)).map(({ findId, place }) => [findId, place]));
  logger.debug({ workspaceId, finds: findIds.length, locked: locks.size }, 'Locks of finds read');
  return locks;
}

/** Why a workspace's find is locked, or null for one that is not. */
export const lockOf = async (db: Queryable, logger: Logger, workspaceId: string, findId: string): Promise<Place | null> => (await locksOf(db, logger, workspaceId, [findId])).get(findId) ?? null;

/** A find as its user may see it: in stealth mode, one that scores `LOCKED_FROM` or more comes with the community it is in until it is marked done, and without its link while it is locked. */
export type Guarded<F> = Omit<F, 'url'> & { url: string | null; place: Place | null };

/** A workspace's finds as its user may see them. A locked one goes without its link, so no page or message can open it. */
export async function guarded<F extends { id: string; url: string }>(db: Queryable, logger: Logger, workspaceId: string, finds: readonly F[]): Promise<Guarded<F>[]> {
  const places = new Map((await toReply(db, workspaceId, finds.map(({ id }) => id))).map(({ findId, place }) => [findId, place]));
  const shown = finds.map(({ url, ...find }) => {
    const place = places.get(find.id as string) ?? null;
    return { ...find, url: place && isLocked(place) ? null : url, place };
  });
  logger.debug({ workspaceId, finds: finds.length, locked: shown.filter(({ url }) => url === null).length }, 'Links of locked finds held back');
  return shown;
}

/** Each of these communities once, by the key of its platform. */
export const byPlatform = (places: Iterable<Place>) => Map.groupBy(placesIn(places), ({ platform }) => platform.key) as Map<string, [Place, ...Place[]]>;

/** Each of these communities once. */
const placesIn = (places: Iterable<Place>): Place[] => [...new Map([...places].map(place => [place.id, place])).values()];

/** What goes before the next sales reply on each platform where some of these finds of a workspace are locked. */
export async function ordinaryFirst(db: Queryable, logger: Logger, workspaceId: string, findIds: readonly string[]): Promise<OrdinaryFirst[]> {
  const locks = await locksOf(db, logger, workspaceId, findIds);
  return [...byPlatform(locks.values()).values()].map(([{ platform, ratio, ordinary }]) => ({ ...platform, left: ratio - ordinary }));
}

/** How many ordinary interactions replies to all of these finds of a workspace still take in stealth mode, for each community they are in: as many as its whole platform takes, where each reply takes a full set, and only the first one the set begun already. */
export async function ordinaryNeeded(db: Queryable, logger: Logger, workspaceId: string, findIds: readonly string[]): Promise<Map<string, number>> {
  const needed = new Map<string, number>();
  const places = (await toReply(db, workspaceId, findIds)).map(({ place }) => place);
  for (const { platform: { key }, ratio, ordinary } of places) needed.set(key, (needed.get(key) ?? -Math.min(ordinary, ratio)) + ratio);
  logger.debug({ workspaceId, finds: findIds.length, platforms: needed.size }, 'Ordinary interactions sales tasks need read');
  return new Map(placesIn(places).map(({ id, platform }) => [id, needed.get(platform.key)!] as const).filter(([, count]) => count > 0));
}

/** Turns stealth mode of a workspace on or off. Turned on again while it is on, it keeps since when. */
export async function setStealth({ db, logger, now }: Books, workspaceId: string, on: boolean): Promise<void> {
  await db.update(workspaces).set({ stealthSince: on ? sql`coalesce(${workspaces.stealthSince}, ${now})` : null }).where(eq(workspaces.id, workspaceId));
  logger.info({ workspaceId, on }, 'Stealth mode set');
}

const RATIO_ERROR = `Use a whole number from 1 to ${MOST_ORDINARY}.`;

/** What the form that changes a platform's ratio must hold. */
export const ratioForm = z.object({
  platform: z.string().refine(isPlatform, 'Pick a community from the list.'),
  ratio: z.string().trim().regex(/^\d{1,3}$/, RATIO_ERROR).transform(Number).refine(ratio => ratio >= 1 && ratio <= MOST_ORDINARY, RATIO_ERROR)
});

/** Sets how many ordinary interactions go before each sales reply on a platform, in all of a workspace's communities there. False when it has none there. */
export async function setRatio(db: Queryable, logger: Logger, { workspaceId, platform, ratio }: OwnPlatform & { ratio: number }): Promise<boolean> {
  const changed = await db.transaction(async tx => {
    // Waits for communities that are joining now, which take the number there was.
    await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('update');
    return tx.update(communities).set({ ratio }).where(inArray(communities.id, idsOn(tx, { workspaceId, platform }))).returning({ id: communities.id });
  });
  logger.debug({ workspaceId, platform, ratio, communities: changed.length }, 'Tried to set the ratio of a platform');
  return changed.length > 0;
}
