import type Anthropic from '@anthropic-ai/sdk';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Logger } from 'pino';
import { claudeClient, ClaudeDeclined, ClaudeKeyRefused, ClaudeLimited } from '../ai/claude.js';
import { scorePost, sharedBrief, type RatedExample, type Score, type SharedBrief } from '../ai/score.js';
import type { Database, Queryable } from '../db/client.js';
import { single } from '../db/rows.js';
import { expiredFinds, findRatings, finds, findScores, searches, workspaceFinds } from '../db/schema.js';
import type { Found } from '../search/adapter.js';
import type { SiteId } from '../search/sites.js';
import type { FreeSourceId } from '../sources/source.js';
import { findLink } from './plan.js';
import type { Recipient } from './runs.js';

/** How many posts are scored at once. */
export const SCORING_AT_ONCE = 16;
/** About how many scores are stored together, so work that stops midway loses no more than these. */
export const SCORES_AT_A_TIME = 160;
/** The most rated examples a search's posts are scored by: the latest ones. */
export const EXAMPLES_LIMIT = 20;

/** A post a run or the live stream found, with the site or free source it is on. Its snippet is read here and goes no further. */
export interface FoundPost extends Found {
  site: SiteId | FreeSourceId;
}

/** A find to store: a post without its text, and its score for each workspace that gets it. */
export interface ScoredFind extends Omit<FoundPost, 'snippet'> {
  urlHash: string;
  scores: { recipient: Recipient; score: Score }[];
}

/** What was given out: how many finds were stored, how many the workspaces were given in all, and how many posts were left out since a retention sweep expired their link. */
export interface Given {
  stored: number;
  given: number;
  expired: number;
}

export interface Scored extends Given {
  /** Posts every workspace the run is for already had, which are not scored again. */
  repeated: number;
  /** Scores Claude gave no usable answer for, each logged; their finds are left out for that workspace. */
  declined: number;
  /** Scores not asked for or given because their workspace was left out. */
  skipped: number;
  /** Workspaces left out because Claude turned down their own key, each logged. */
  turnedDown: string[];
  /** Workspaces left out because Claude takes no more calls on their own key for now, each logged. */
  limited: string[];
}

export interface ScoringContext {
  logger: Logger;
  signal: AbortSignal;
  /** Where Claude is called. */
  claude: string;
  /** Stores a group of scored finds and gives them to their workspaces. */
  store: (finds: readonly ScoredFind[]) => Promise<Given>;
}

/** What a search's posts are scored by. */
async function briefOf(db: Queryable, searchId: string): Promise<SharedBrief> {
  const search = single(await db.select({ offer: searches.offer, phrases: searches.phrases }).from(searches).where(eq(searches.id, searchId)));
  const examples: RatedExample[] = await db
    .select({ title: finds.title, summary: findScores.summary, relevant: findRatings.relevant })
    .from(findRatings)
    .innerJoin(findScores, and(eq(findScores.workspaceId, findRatings.workspaceId), eq(findScores.findId, findRatings.findId)))
    .innerJoin(finds, eq(finds.id, findRatings.findId))
    .where(eq(findRatings.searchId, searchId))
    .orderBy(desc(findRatings.ratedAt), desc(findRatings.findId))
    .limit(EXAMPLES_LIMIT);
  return sharedBrief({ ...search, examples });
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
function distinct(found: readonly FoundPost[]): Map<string, FoundPost> {
  const posts = new Map<string, FoundPost>();
  for (const post of found) {
    const { url, urlHash } = findLink(post.url);
    if (!posts.has(urlHash)) posts.set(urlHash, { ...post, url });
  }
  return posts;
}

/** Runs `work` on each item, at most `atOnce` at a time. The first failure stops the rest, and is thrown. */
async function eachAtOnce<T>(items: readonly T[], atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  const waiting = [...items];
  const worker = async () => {
    for (let item = waiting.shift(); item !== undefined; item = waiting.shift()) {
      try {
        await work(item);
      } catch (err) {
        waiting.length = 0;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: atOnce }, worker));
}

/** One score to ask Claude for. */
interface Task {
  find: ScoredFind;
  snippet: string;
  recipient: Recipient;
}

/** The tasks of whole posts in groups, each of `SCORES_AT_A_TIME` or a post's tasks more. */
function grouped(posts: readonly (readonly Task[])[]): Task[][] {
  const groups: Task[][] = [];
  for (const tasks of posts) {
    const last = groups.at(-1);
    if (last === undefined || last.length >= SCORES_AT_A_TIME) groups.push([...tasks]);
    else last.push(...tasks);
  }
  return groups;
}

/** What there is to score: each post's tasks, for the workspaces that do not have it yet, and how many posts there are and are not scored. */
async function toScore(db: Database, found: readonly FoundPost[], recipients: readonly Recipient[]): Promise<{ posts: number; expired: number; repeated: number; tasks: Task[][] }> {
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
  const each = [...posts].map(([urlHash, { snippet, ...post }]) => {
    const find: ScoredFind = { ...post, urlHash, scores: [] };
    return recipients.filter(recipient => !has.has(`${recipient.workspaceId} ${urlHash}`)).map((recipient): Task => ({ find, snippet, recipient }));
  });
  const tasks = each.filter(missing => missing.length > 0);
  return { posts: posts.size, expired: expired.length, repeated: each.length - tasks.length, tasks };
}

/** Why a workspace is left out: Claude turned its own key down, or takes no more calls on it for now. */
type KeyFault = 'turnedDown' | 'limited';
const LEFT_OUT: Record<KeyFault, string> = { turnedDown: 'Workspace left out: Claude turned down its own key', limited: 'Workspace left out: Claude limits its own key' };

/** What is wrong with a workspace's own key when Claude would not work on it, or null when the failure is not that. */
function keyFault(err: unknown): KeyFault | null {
  if (err instanceof ClaudeKeyRefused) return 'turnedDown';
  return err instanceof ClaudeLimited ? 'limited' : null;
}

/** Posts being scored: what each workspace's are scored with, which workspaces were left out, and the counts so far. */
interface Scoring {
  logger: Logger;
  signal: AbortSignal;
  scorers: Map<string, { client: Anthropic; brief: SharedBrief }>;
  leftOut: Map<string, KeyFault>;
  counts: { scored: number; declined: number; skipped: number };
}

/** Has Claude do one task, or counts why it did not. Throws when the failure is neither the post's nor a workspace's own key's. */
async function scoreOne({ logger, signal, scorers, leftOut, counts }: Scoring, { find, snippet, recipient }: Task): Promise<void> {
  const { workspaceId, searchId } = recipient;
  if (leftOut.has(workspaceId)) {
    counts.skipped += 1;
    return;
  }
  const { client, brief } = scorers.get(workspaceId)!;
  try {
    find.scores.push({ recipient, score: await scorePost(client, logger, signal, brief, { title: find.title, snippet }) });
    counts.scored += 1;
  } catch (err) {
    if (err instanceof ClaudeDeclined) {
      counts.declined += 1;
      logger.warn({ workspaceId, searchId, site: find.site, urlHash: find.urlHash, err }, 'Find left out: Claude could not score it');
      return;
    }
    const fault = recipient.ownClaudeKey ? keyFault(err) : null;
    if (fault === null) throw err;
    counts.skipped += 1;
    if (!leftOut.has(workspaceId)) logger.error({ workspaceId, searchId, err }, LEFT_OUT[fault]);
    leftOut.set(workspaceId, fault);
  }
}

/**
 * Has Claude score each post for each workspace that does not have it yet, by that workspace's search and on the key
 * its plan uses, and hands the scored finds to the context's `store` a group at a time, so what was scored before a failure is kept
 * and never scored again. A post Claude gives no usable answer for is left out for that workspace, logged, and so is a
 * workspace whose own key Claude turns down or limits, so it never holds up the others. When Claude is down, or limits
 * or turns down the app's key, it throws, so the caller tries again.
 */
export async function scoreFound(db: Database, context: ScoringContext, found: readonly FoundPost[], recipients: readonly Recipient[]): Promise<Scored> {
  const { logger } = context;
  const { posts, expired, repeated, tasks } = await toScore(db, found, recipients);
  const scorers: Scoring['scorers'] = new Map();
  for (const { workspaceId, searchId, claudeKey } of new Set(tasks.flat().map(task => task.recipient))) {
    scorers.set(workspaceId, { client: claudeClient(logger, context.claude, claudeKey), brief: await briefOf(db, searchId) });
  }
  const stop = new AbortController();
  const scoring: Scoring = { logger, signal: AbortSignal.any([context.signal, stop.signal]), scorers, leftOut: new Map(), counts: { scored: 0, declined: 0, skipped: 0 } };
  const given: Given = { stored: 0, given: 0, expired };
  try {
    for (const group of grouped(tasks)) {
      await eachAtOnce(group, SCORING_AT_ONCE, task => scoreOne(scoring, task));
      const scored = [...new Set(group.map(task => task.find))].filter(find => find.scores.length > 0);
      if (scored.length === 0) continue;
      const kept = await context.store(scored);
      for (const count of ['stored', 'given', 'expired'] as const) given[count] += kept[count];
    }
  } catch (err) {
    // The calls still going have nowhere to put their scores.
    stop.abort();
    logger.warn({ posts, ...scoring.counts, ...given, err }, 'Scoring stopped');
    throw err;
  }
  const leftOutFor = (fault: KeyFault) => [...scoring.leftOut].filter(([, why]) => why === fault).map(([workspaceId]) => workspaceId);
  const { scored, declined, skipped } = scoring.counts;
  const result: Scored = { ...given, repeated, declined, skipped, turnedDown: leftOutFor('turnedDown'), limited: leftOutFor('limited') };
  logger.debug({ posts, scored, ...result, turnedDown: result.turnedDown.length, limited: result.limited.length }, 'Finds scored');
  return result;
}
