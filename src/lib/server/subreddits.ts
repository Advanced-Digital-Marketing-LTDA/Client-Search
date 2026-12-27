import { and, asc, count, desc, eq, like, ne, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { isSubreddit, MOST_SUBREDDITS } from '../search/subreddits.js';
import type { Queryable } from './db/client.js';
import { communities, findRatings, findScores, searches, workspaceFinds } from './db/schema.js';
import { goodEnough, ofScore } from './finds.js';

/** The most subreddits suggested for one search. */
export const MOST_SUGGESTED = 5;
const START = 'reddit.com/r/';

/** A subreddit where a search found posts worth showing, and how many. */
export interface SuggestedSubreddit {
  name: string;
  finds: number;
}

/**
 * The subreddits each of a workspace's searches could look in on their own, by the search's id: those where it found
 * posts it shows that its user neither hid nor marked not relevant, the ones with the most first. A search that does not
 * look on Reddit, or looks in as many subreddits as it may, has none, and a subreddit it looks in already is left out.
 */
export async function suggestedSubreddits(db: Queryable, logger: Logger, workspaceId: string): Promise<Map<string, SuggestedSubreddit[]>> {
  const rows = await db
    .select({ searchId: searches.id, key: communities.key, routes: searches.routes, own: searches.subreddits, finds: count() })
    .from(workspaceFinds)
    .innerJoin(communities, eq(communities.id, workspaceFinds.communityId))
    .innerJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .innerJoin(findScores, ofScore)
    .leftJoin(findRatings, and(eq(findRatings.searchId, workspaceFinds.searchId), eq(findRatings.findId, workspaceFinds.findId)))
    .where(and(eq(workspaceFinds.workspaceId, workspaceId), like(communities.key, `${START}%`), ne(workspaceFinds.status, 'hidden'), sql`${findRatings.relevant} is distinct from false`, goodEnough))
    .groupBy(searches.id, communities.key)
    .orderBy(desc(count()), asc(communities.key));
  const suggested = new Map<string, SuggestedSubreddit[]>();
  const named = rows.map(({ key, ...row }) => ({ ...row, name: key.slice(START.length) })).filter(({ name, own }) => isSubreddit(name) && !own?.includes(name)).filter(({ own }) => (own?.length ?? 0) < MOST_SUBREDDITS);
  for (const { searchId, name, finds } of named.filter(({ routes }) => routes.some(({ sites }) => sites.includes('reddit')))) {
    const list = suggested.get(searchId) ?? [];
    if (list.length < MOST_SUGGESTED) suggested.set(searchId, [...list, { name, finds }]);
  }
  logger.debug({ workspaceId, searches: suggested.size }, 'Subreddits suggested');
  return suggested;
}
