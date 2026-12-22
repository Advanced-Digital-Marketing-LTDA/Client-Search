import type Anthropic from '@anthropic-ai/sdk';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Logger } from 'pino';
import { claudeClient, ClaudeDeclined, ClaudeKeyRefused } from '../ai/claude.js';
import { EXAMPLES_LIMIT, scorePost, sharedBrief, type RatedExample, type Score, type SharedBrief } from '../ai/score.js';
import { businessOf } from '../business.js';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { expiredFinds, findRatings, finds, findScores, searches, workspaceFinds } from '../db/schema.js';
import type { Found } from '../search/adapter.js';
import type { SiteId } from '../../search/sites.js';
import type { FreeSourceId } from '../sources/source.js';
import { findLink } from './plan.js';
import type { Recipient } from './runs.js';

/** How many posts are scored at once. */
export const SCORING_AT_ONCE = 16;

/** A post a run or the live stream found, with the site or free source it is on. Its snippet is read here and goes no further. */
export interface FoundPost extends Found {
  site: SiteId | FreeSourceId;
}

/** A find to store: a post without its text, and its score for each workspace that gets it. */
export interface ScoredFind extends Omit<FoundPost, 'snippet'> {
  urlHash: string;
  scores: { recipient: Recipient; score: Score }[];
}

export interface Scored {
  finds: ScoredFind[];
  /** Posts every workspace the run is for already had, which are not scored again. */
  repeated: number;
  /** Posts whose link a retention sweep expired. */
  expired: number;
  /** Scores Claude gave no usable answer for, each logged; their finds are left out for that workspace. */
  declined: number;
  /** Workspaces left out because Claude turned down their own key, each logged. */
  turnedDown: string[];
}

export interface ScoringContext {
  logger: Logger;
  signal: AbortSignal;
  /** Where Claude is called. */
  claude: string;
}

/** What a search's posts are scored by. */
async function briefOf(db: Queryable, logger: Logger, searchId: string): Promise<SharedBrief> {
  const { examples: previewed, workspaceId, ...search } = single(await db.select({ workspaceId: searches.workspaceId, offer: searches.offer, phrases: searches.phrases, examples: searches.examples }).from(searches).where(eq(searches.id, searchId)));
  const rated: RatedExample[] = await db
    .select({ title: finds.title, summary: findScores.summary, relevant: findRatings.relevant })
    .from(findRatings)
    .innerJoin(findScores, and(eq(findScores.workspaceId, findRatings.workspaceId), eq(findScores.findId, findRatings.findId)))
    .innerJoin(finds, eq(finds.id, findRatings.findId))
    .where(eq(findRatings.searchId, searchId))
    .orderBy(desc(findRatings.ratedAt), desc(findRatings.findId))
    .limit(EXAMPLES_LIMIT);
  // The finds marked since it was saved come first, then those marked in its previews.
  return sharedBrief({ ...search, business: await businessOf(db, logger, workspaceId), examples: [...rated, ...(previewed ?? [])].slice(0, EXAMPLES_LIMIT) });
}

/**
 * Marks a find relevant or not to a search, or changes its mark, so later finds are scored by it. False when the
 * workspace has no such search or no such find with a score.
 */
export async function rateFind(db: Database, logger: Logger, workspaceId: string, rating: { searchId: string; findId: string; relevant: boolean }, now: Date): Promise<boolean> {
  const { searchId, findId, relevant } = rating;
  const [there] = await db
    .select({ findId: findScores.findId })
    .from(findScores)
    .innerJoin(searches, eq(searches.workspaceId, findScores.workspaceId))
    .where(and(eq(findScores.workspaceId, workspaceId), eq(findScores.findId, findId), eq(searches.id, searchId)));
  if (!there) {
    logger.debug({ workspaceId, searchId, findId }, 'Find not rated: the workspace has no such search or find');
    return false;
  }
  await db
    .insert(findRatings)
    .values({ searchId, workspaceId, findId, relevant, ratedAt: now })
    .onConflictDoUpdate({ target: [findRatings.searchId, findRatings.findId], set: { relevant, ratedAt: now } });
  logger.debug({ workspaceId, searchId, findId, relevant }, 'Find rated');
  return true;
}

/** Which of the links, by their hashes, a retention sweep expired: they are never stored again. */
export async function expiredAmong(db: Queryable, hashes: readonly string[]): Promise<string[]> {
  return (await db.select({ urlHash: expiredFinds.urlHash }).from(expiredFinds).where(inArray(expiredFinds.urlHash, [...hashes]))).map(row => row.urlHash);
}

/** Each distinct post by its link's hash, the first one found when a link comes more than once. */
export function distinct<P extends FoundPost>(found: readonly P[]): Map<string, P> {
  const posts = new Map<string, P>();
  for (const post of found) {
    const { url, urlHash } = findLink(post.url);
    if (!posts.has(urlHash)) posts.set(urlHash, { ...post, url });
  }
  return posts;
}

/** Runs `work` on each item, at most `atOnce` at a time, with a signal that stops with the given one. The first failure stops the rest through it, and is thrown. */
export async function eachAtOnce<T>(items: readonly T[], atOnce: number, stopped: AbortSignal, work: (item: T, signal: AbortSignal) => Promise<void>): Promise<void> {
  const waiting = [...items];
  const stop = new AbortController();
  const signal = AbortSignal.any([stopped, stop.signal]);
  const worker = async () => {
    for (let item = waiting.shift(); item !== undefined; item = waiting.shift()) {
      try {
        await work(item, signal);
      } catch (err) {
        waiting.length = 0;
        stop.abort();
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: atOnce }, worker));
}

/**
 * Has Claude score each post for each workspace that does not have it yet, by that workspace's search and on the key
 * its plan uses. A post Claude gives no usable answer for is left out for that workspace, logged, and so is a workspace
 * whose own key Claude turns down, so it never holds up the others. When Claude is busy or down, or turns down the app's
 * key, it throws, so the caller tries again.
 */
export async function scoreFound(db: Database, context: ScoringContext, found: readonly FoundPost[], recipients: readonly Recipient[]): Promise<Scored> {
  const { logger } = context;
  const posts = distinct(found);
  const hashes = [...posts.keys()];
  const expired = await expiredAmong(db, hashes);
  for (const urlHash of expired) posts.delete(urlHash);
  const workspaceIds = recipients.map(recipient => recipient.workspaceId);
  const held = await db
    .select({ urlHash: finds.urlHash, workspaceId: workspaceFinds.workspaceId })
    .from(workspaceFinds)
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .where(and(inArray(finds.urlHash, hashes), inArray(workspaceFinds.workspaceId, workspaceIds)));
  const has = new Set(held.map(({ urlHash, workspaceId }) => `${workspaceId} ${urlHash}`));

  const result: Scored = { finds: [], repeated: 0, expired: expired.length, declined: 0, turnedDown: [] };
  const tasks: { find: ScoredFind; snippet: string; recipient: Recipient }[] = [];
  for (const [urlHash, { snippet, ...post }] of posts) {
    const missing = recipients.filter(recipient => !has.has(`${recipient.workspaceId} ${urlHash}`));
    if (missing.length === 0) result.repeated += 1;
    const find: ScoredFind = { ...post, urlHash, scores: [] };
    result.finds.push(find);
    for (const recipient of missing) tasks.push({ find, snippet, recipient });
  }

  const scorers = new Map<string, { client: Anthropic; brief: SharedBrief }>();
  for (const { workspaceId, searchId, claudeKey } of new Set(tasks.map(task => task.recipient))) {
    scorers.set(workspaceId, { client: claudeClient(logger, context.claude, claudeKey), brief: await briefOf(db, logger, searchId) });
  }
  const turnedDown = new Set<string>();
  try {
    await eachAtOnce(tasks, SCORING_AT_ONCE, context.signal, async ({ find, snippet, recipient }, signal) => {
      const { workspaceId, searchId } = recipient;
      if (turnedDown.has(workspaceId)) return;
      const { client, brief } = scorers.get(workspaceId)!;
      try {
        find.scores.push({ recipient, score: await scorePost(client, logger, signal, brief, { title: find.title, snippet }) });
      } catch (err) {
        if (err instanceof ClaudeDeclined) {
          result.declined += 1;
          logger.warn({ workspaceId, searchId, site: find.site, urlHash: find.urlHash, err }, 'Find left out: Claude could not score it');
        } else if (err instanceof ClaudeKeyRefused && recipient.ownClaudeKey) {
          if (!turnedDown.has(workspaceId)) logger.error({ workspaceId, searchId, err }, 'Workspace left out: Claude turned down its own key');
          turnedDown.add(workspaceId);
        } else throw err;
      }
    });
  } catch (err) {
    logger.warn({ posts: posts.size, err }, 'Scoring stopped');
    throw err;
  }
  result.turnedDown = [...turnedDown];
  result.finds = result.finds.filter(find => find.scores.length > 0);
  logger.debug({ finds: result.finds.length, scored: result.finds.reduce((sum, find) => sum + find.scores.length, 0), repeated: result.repeated, expired: result.expired, declined: result.declined, turnedDown: turnedDown.size }, 'Finds scored');
  return result;
}
