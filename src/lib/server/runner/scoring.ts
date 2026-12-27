import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { claudeClient, ClaudeDeclined, ClaudeKeyRefused, ClaudeLimited, ClaudeModelRefused, ClaudeRefused, ClaudeTooSlow, ClaudeUnusable, type Claude } from '../ai/claude.js';
import { EXAMPLES_LIMIT, scorePost, sharedBrief, type RatedExample, type Scoring as PostScoring, type SharedBrief } from '../ai/score.js';
import { businessOf } from '../business.js';
import type { Database, Queryable } from '../db/client.js';
import { declinedPosts, expiredFinds, findRatings, finds, findScores, searches, workspaceFinds, workspaces } from '../db/schema.js';
import type { Found } from '../search/adapter.js';
import type { Language } from '../../search/languages.js';
import type { SiteId } from '../../search/sites.js';
import type { FreeSourceId } from '../sources/source.js';
import { findLink } from './plan.js';
import type { Recipient } from './runs.js';

/** How many posts are scored at once. */
export const SCORING_AT_ONCE = 16;
/** About how many scores are stored together, so work that stops midway loses no more than these. */
export const SCORES_AT_A_TIME = 160;

/** A post a run or the live stream found, with the site or free source it is on. Its snippet is read here and goes no further. */
export interface FoundPost extends Found {
  site: SiteId | FreeSourceId;
}

/** A find to store: a post without its text, and its score for each workspace that gets it. */
export interface ScoredFind extends Omit<FoundPost, 'snippet'> {
  urlHash: string;
  scores: (PostScoring & { recipient: Recipient })[];
}

/** What was given out: how many finds were stored, how many the workspaces were given in all, and how many posts were left out since a retention sweep expired their link. */
export interface Given {
  stored: number;
  given: number;
  expired: number;
}

export interface Scored extends Given {
  /** Posts every workspace the run is for already had, scored for a search in the same language or in the post's own, which are not scored again. */
  repeated: number;
  /** Posts not asked about since Claude gave no usable answer for them before, for each workspace that does not have them. */
  refused: number;
  /** Scores Claude gave no usable answer for in this run, in an attempt before this one too, each logged; their finds are left out for that workspace. */
  declined: number;
  /** Scores not asked for or given because their workspace was left out. */
  skipped: number;
  /** Workspaces left out because Claude turned down their own key, each logged. */
  turnedDown: string[];
  /** Workspaces left out because their own Claude account does not have the model picked, each logged. */
  noModel: string[];
  /** Workspaces left out because Claude takes no more calls on their own key for now, each logged. */
  limited: string[];
  /** Workspaces left out because Claude takes too long with the model picked for their own key, each logged. */
  tooSlow: string[];
}

export interface ScoringContext {
  logger: Logger;
  signal: AbortSignal;
  /** Where Claude is called. */
  claude: string;
  now: Date;
  /** When the run began: what Claude refused from then on, it refused in this run. */
  startedAt: Date;
  /** Stores a group of scored finds and gives them to their workspaces. */
  store: (finds: readonly ScoredFind[]) => Promise<Given>;
}

/** What a search's posts are scored by. */
async function briefOf(db: Queryable, logger: Logger, { workspaceId, searchId, asks }: Recipient): Promise<SharedBrief> {
  const rated: RatedExample[] = await db
    .select({ title: finds.title, summary: findScores.summary, relevant: findRatings.relevant })
    .from(findRatings)
    .innerJoin(findScores, and(eq(findScores.workspaceId, findRatings.workspaceId), eq(findScores.findId, findRatings.findId)))
    .innerJoin(finds, eq(finds.id, findRatings.findId))
    .where(eq(findRatings.searchId, searchId))
    .orderBy(desc(findRatings.ratedAt), desc(findRatings.findId))
    .limit(EXAMPLES_LIMIT);
  // The finds marked since it was saved come first, then those marked in its previews.
  return sharedBrief({ ...asks, business: await businessOf(db, logger, workspaceId), examples: [...rated, ...(asks.examples ?? [])].slice(0, EXAMPLES_LIMIT) });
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

/** Which of the links, by their hashes, a retention sweep expired, as finds or as ordinary posts: they are never stored again. */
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

/** Of a stored score: whether its post was found to be in none of the languages it was scored for so far, and a search in this one has not scored it. */
export const languageUntried = (language: Language) => sql<boolean>`(${findScores.notIn} is not null and ${language} <> all(${findScores.notIn}))`;

/** What there is to score: each post's tasks, for the workspaces that do not have it yet, unless Claude declined it for them before, or have it only as one in another language than their search's, how many posts there are and are not scored, and how many scores Claude declined since the run began. */
async function toScore(db: Database, startedAt: Date, found: readonly FoundPost[], recipients: readonly Recipient[]): Promise<{ posts: number; expired: number; repeated: number; refused: number; declined: number; tasks: Task[][] }> {
  const posts = distinct(found);
  const hashes = [...posts.keys()];
  const expired = await expiredAmong(db, hashes);
  for (const urlHash of expired) posts.delete(urlHash);
  const workspaceIds = recipients.map(recipient => recipient.workspaceId);
  const held = await db
    .select({ urlHash: finds.urlHash, workspaceId: workspaceFinds.workspaceId, notIn: findScores.notIn })
    .from(workspaceFinds)
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .leftJoin(findScores, and(eq(findScores.workspaceId, workspaceFinds.workspaceId), eq(findScores.findId, workspaceFinds.findId)))
    .where(and(inArray(finds.urlHash, hashes), inArray(workspaceFinds.workspaceId, workspaceIds)));
  const languages = new Map(recipients.map(({ workspaceId, asks }) => [workspaceId, asks.language]));
  const settled = held.filter(({ workspaceId, notIn }) => notIn === null || notIn.includes(languages.get(workspaceId)!));
  const refused = await db.select({ urlHash: declinedPosts.urlHash, workspaceId: declinedPosts.workspaceId, declinedAt: declinedPosts.declinedAt }).from(declinedPosts).where(and(inArray(declinedPosts.urlHash, hashes), inArray(declinedPosts.workspaceId, workspaceIds)));
  const has = new Set([...settled, ...refused].map(({ urlHash, workspaceId }) => `${workspaceId} ${urlHash}`));
  const each = [...posts].map(([urlHash, { snippet, ...post }]) => {
    const find: ScoredFind = { ...post, urlHash, scores: [] };
    return recipients.filter(recipient => !has.has(`${recipient.workspaceId} ${urlHash}`)).map((recipient): Task => ({ find, snippet, recipient }));
  });
  const tasks = each.filter(missing => missing.length > 0);
  const unasked = [...posts.keys()].filter((_, at) => each[at]!.length === 0);
  const had = new Set(settled.map(({ urlHash }) => urlHash));
  const repeated = unasked.filter(urlHash => had.has(urlHash)).length;
  return { posts: posts.size, expired: expired.length, repeated, refused: unasked.length - repeated, declined: refused.filter(({ declinedAt }) => declinedAt >= startedAt).length, tasks };
}

/** Why a workspace is left out: Claude turned its own key down, has no such model as the one picked for it, takes no more calls on it for now, or is too slow with the model picked for it. */
type KeyFault = 'turnedDown' | 'noModel' | 'limited' | 'tooSlow';
const LEFT_OUT: Record<KeyFault, string> = {
  turnedDown: 'Workspace left out: Claude turned down its own key',
  noModel: 'Workspace left out: its Claude account does not have its picked model',
  limited: 'Workspace left out: Claude limits its own key',
  tooSlow: 'Workspace left out: Claude takes too long with its picked model'
};

/** What is wrong with a workspace's own key, or the model picked for it, when Claude did not work on it, or null when the failure is not that. */
function keyFault(err: unknown): KeyFault | null {
  if (err instanceof ClaudeKeyRefused) return 'turnedDown';
  if (err instanceof ClaudeModelRefused) return 'noModel';
  if (err instanceof ClaudeTooSlow) return 'tooSlow';
  return err instanceof ClaudeLimited ? 'limited' : null;
}

/** Posts being scored: what each workspace's are scored with, which workspaces were left out, and the counts so far. */
interface Scoring {
  logger: Logger;
  scorers: Map<string, { claude: Claude; brief: SharedBrief }>;
  leftOut: Map<string, KeyFault>;
  counts: { scored: number; skipped: number; declined: number };
  /** The posts not to ask about again. */
  refused: Declined[];
}

/** A post Claude refused or gave no usable answer for, and the workspace it was asked for. */
type Declined = Pick<typeof declinedPosts.$inferInsert, 'workspaceId' | 'urlHash'>;

/** Counts a post Claude declined, and notes it when Claude would decline it again. A request turned down for what it is, such as its size, tells nothing of the post. */
function noteDeclined({ counts, refused }: Scoring, post: Declined, err: ClaudeDeclined): void {
  counts.declined += 1;
  if (err instanceof ClaudeRefused || err instanceof ClaudeUnusable) refused.push(post);
}

/** Keeps the posts Claude declined for the workspaces that still exist, so it is not asked about them again. */
async function keepDeclined(db: Database, declinedAt: Date, declined: readonly Declined[]): Promise<void> {
  if (declined.length === 0) return;
  await db.transaction(async tx => {
    const there = await tx.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.id, declined.map(({ workspaceId }) => workspaceId))).orderBy(workspaces.id).for('key share');
    const lasting = declined.filter(({ workspaceId }) => there.some(({ id }) => id === workspaceId));
    if (lasting.length > 0) await tx.insert(declinedPosts).values(lasting.map(post => ({ ...post, declinedAt }))).onConflictDoNothing();
  });
}

/** Has Claude do one task, or counts why it did not. Throws when the failure is neither the post's nor a workspace's own key's. */
async function scoreOne(scoring: Scoring, { find, snippet, recipient }: Task, signal: AbortSignal): Promise<void> {
  const { logger, scorers, leftOut, counts } = scoring;
  const { workspaceId, searchId } = recipient;
  if (leftOut.has(workspaceId)) {
    counts.skipped += 1;
    return;
  }
  const { claude, brief } = scorers.get(workspaceId)!;
  const postLogger = logger.child({ workspaceId, searchId, site: find.site, urlHash: find.urlHash });
  try {
    find.scores.push({ recipient, ...(await scorePost(claude, postLogger, signal, brief, { title: find.title, snippet })) });
    counts.scored += 1;
  } catch (err) {
    if (err instanceof ClaudeDeclined) {
      noteDeclined(scoring, { workspaceId, urlHash: find.urlHash }, err);
      postLogger.warn({ err }, 'Find left out: Claude could not score it');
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
 * Has Claude score each post for each workspace that does not have it yet, or not in its search's language, by that workspace's search and on the key
 * its plan uses, and hands the scored finds to the context's `store` a group at a time, so what was scored before a failure is kept
 * and never scored again. A post Claude gives no usable answer for is left out for that workspace, logged, and not asked about again unless it was the request Claude turned down, and so is a
 * workspace whose own key Claude turns down or limits, or whose picked model is too slow or not on its account, so it never holds up the others. When Claude is down, or limits
 * or turns down the app's key, it throws, so the caller tries again.
 */
export async function scoreFound(db: Database, context: ScoringContext, found: readonly FoundPost[], recipients: readonly Recipient[]): Promise<Scored> {
  const { logger } = context;
  const { posts, expired, repeated, refused, declined, tasks } = await toScore(db, context.startedAt, found, recipients);
  const scorers: Scoring['scorers'] = new Map();
  for (const recipient of new Set(tasks.flat().map(task => task.recipient))) {
    scorers.set(recipient.workspaceId, { claude: { client: claudeClient(logger, context.claude, recipient.claudeKey), ...recipient.scoredBy }, brief: await briefOf(db, logger, recipient) });
  }
  const scoring: Scoring = { logger, scorers, leftOut: new Map(), counts: { scored: 0, skipped: 0, declined }, refused: [] };
  const given: Given = { stored: 0, given: 0, expired };
  try {
    for (const group of grouped(tasks)) {
      const before = scoring.refused.length;
      await eachAtOnce(group, SCORING_AT_ONCE, context.signal, (task, signal) => scoreOne(scoring, task, signal));
      await keepDeclined(db, context.now, scoring.refused.slice(before));
      const scored = [...new Set(group.map(task => task.find))].filter(find => find.scores.length > 0);
      if (scored.length === 0) continue;
      const kept = await context.store(scored);
      for (const count of ['stored', 'given', 'expired'] as const) given[count] += kept[count];
    }
  } catch (err) {
    logger.warn({ posts, refused, ...scoring.counts, ...given, err }, 'Scoring stopped');
    throw err;
  }
  const leftOutFor = (fault: KeyFault) => [...scoring.leftOut].filter(([, why]) => why === fault).map(([workspaceId]) => workspaceId);
  const { scored, ...unscored } = scoring.counts;
  const result: Scored = { ...given, ...unscored, repeated, refused, turnedDown: leftOutFor('turnedDown'), noModel: leftOutFor('noModel'), limited: leftOutFor('limited'), tooSlow: leftOutFor('tooSlow') };
  logger.debug({ posts, scored, ...result, turnedDown: result.turnedDown.length, noModel: result.noModel.length, limited: result.limited.length, tooSlow: result.tooSlow.length }, 'Finds scored');
  return result;
}
