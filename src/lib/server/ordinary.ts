import type Anthropic from '@anthropic-ai/sdk';
import { and, asc, count, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { ORDINARY_TYPES } from '../finds.js';
import { communityOf } from '../search/communities.js';
import { actionForm, holdPost, type OwnPost } from './actions.js';
import { ClaudeDeclined } from './ai/claude.js';
import { pickOrdinary, type TakingPart } from './ai/ordinary.js';
import type { PostText } from './ai/score.js';
import { ASSISTANT_TIMEOUT_MS, claudeOf, inTime, type AssistantContext } from './assistant.js';
import { holdCredits, lockCredits, POSTS_HOLD, releaseHeld } from './billing/credits.js';
import type { Books } from './billing/desk.js';
import { businessOf } from './business.js';
import type { Queryable } from './db/client.js';
import { actions, communities, communityPosts, creditEntries, finds, workspaceFinds } from './db/schema.js';
import { providerKeyStatus, type KeySettings } from './providers/keys.js';
import type { KeySource } from './providers/registry.js';
import { creditsFor, findLink } from './runner/plan.js';
import { CALL_TIMEOUT_MS, countUsage } from './runner/runs.js';
import type { SearchEndpoints, SearchProviderId } from './search/adapter.js';
import { searchCommunity, type Find } from './search/run.js';

/** The reason of the charge for a search for ordinary posts once it is done. */
export const POSTS_REASON = 'ordinary posts';
/** How long after it started a search for ordinary posts was lost with its server. It is past any answer of the search service and of Claude. */
export const REFRESH_LOST_MS = 2 * (CALL_TIMEOUT_MS + ASSISTANT_TIMEOUT_MS);
/** The longest subject, in characters. */
export const TOPIC_LIMIT = 100;
/** The most ordinary posts a page lists of those to answer, and of those answered. */
export const POSTS_SHOWN = 50;

/** What the form that looks for ordinary posts must hold. */
export const topicForm = z.object({ topic: z.string().trim().min(1, 'Say what you can talk about there.').max(TOPIC_LIMIT, `Use ${TOPIC_LIMIT} characters or fewer.`) });
/** What a button of an ordinary post must send. */
export const postForm = z.object({ post: z.uuid('Pick a post from the list.') });

/** What the form that marks an ordinary post done must hold; an empty link is none. */
export const answeredForm = z.object({ ...postForm.shape, type: z.enum(ORDINARY_TYPES, 'Pick what you did.'), link: actionForm.shape.link });

/** The services that can look for ordinary posts: those that take the fewest credits first, and of these the ones that search a single group. */
const SERVICES: readonly SearchProviderId[] = ['brightdata', 'dataforseo', 'perplexity', 'parallel', 'brave', 'tavily', 'youcom', 'exa'];

/** The service a workspace's searches for ordinary posts run on, whose key, and the credits each takes; null when it has a key for none. */
export async function postsService(db: Queryable, logger: Logger, keys: KeySettings, workspaceId: string): Promise<{ provider: SearchProviderId; source: KeySource; credits: number } | null> {
  const status = new Map((await providerKeyStatus(db, logger, keys, workspaceId)).map(each => [each.provider, each]));
  const provider = SERVICES.find(service => status.get(service)?.on);
  if (provider === undefined) return null;
  const { source } = status.get(provider)!;
  return { provider, source, credits: source === 'app' ? creditsFor(provider, { calls: 1, postsFetched: 0 }) : 0 };
}

export interface RefreshContext extends AssistantContext {
  /** Where the search services are called. */
  search: SearchEndpoints;
}

/** How many ordinary posts a search added, or why it did not run: the community, key or credits are not there, another one runs, or Claude would not pick; 'lost' when it took so long that its posts were not kept. */
export type Refreshed = { added: number } | 'missing' | 'busy' | 'lost' | 'no-search-key' | 'no-claude-key' | 'no-credits' | 'declined';

/** A search for ordinary posts that was begun. */
interface Begun {
  workspaceId: string;
  communityId: string;
  key: string;
  topic: string;
  startedAt: Date;
  chargeId: string | null;
}

const isOf = (workspaceId: string, communityId: string) => and(eq(communities.workspaceId, workspaceId), eq(communities.id, communityId));
/** The community while this search still runs: a later one may have taken over from one that was lost. */
const stillRunning = ({ workspaceId, communityId, startedAt }: Begun) => and(isOf(workspaceId, communityId), eq(communities.refreshingAt, startedAt));

/** Records that a search for ordinary posts starts and holds its credits, or tells why it does not. */
async function begin(tx: Queryable, { logger, clock }: RefreshContext, asked: { workspaceId: string; communityId: string; topic: string }, credits: number): Promise<Begun | 'missing' | 'busy' | 'no-credits'> {
  const { workspaceId, communityId, topic } = asked;
  await lockCredits(tx, workspaceId);
  const [community] = await tx.select({ key: communities.key, refreshingAt: communities.refreshingAt }).from(communities).where(isOf(workspaceId, communityId)).for('update');
  if (!community) return 'missing';
  // Read once its turn has come, since a search counts as lost by how long ago it started.
  const startedAt = clock();
  if (community.refreshingAt !== null && startedAt.getTime() - community.refreshingAt.getTime() < REFRESH_LOST_MS) return 'busy';
  if (community.refreshingAt !== null) {
    // Before this one's credits are held, since what the lost one still holds may be the last.
    await releaseHeld(tx, POSTS_HOLD, and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.createdAt, community.refreshingAt)));
    logger.warn({ workspaceId, communityId, startedAt: community.refreshingAt }, 'A search for ordinary posts was lost with its server; its credits are given back');
  }
  const chargeId = credits > 0 ? await holdCredits(tx, logger, { workspaceId, credits, reason: POSTS_HOLD }, startedAt) : null;
  if (credits > 0 && chargeId === null) return 'no-credits';
  await tx.update(communities).set({ topic, refreshingAt: startedAt }).where(eq(communities.id, communityId));
  return { ...asked, key: community.key, startedAt, chargeId };
}

/** The found posts the workspace has neither as an ordinary post there nor as a find, each once. */
async function newPosts(db: Queryable, { workspaceId, communityId }: Begun, found: readonly Find<string>[]) {
  const posts = new Map(found.map(post => ({ ...post, ...findLink(post.url) })).map(post => [post.urlHash, post]));
  const hashes = [...posts.keys()];
  const kept = await db.select({ urlHash: communityPosts.urlHash }).from(communityPosts).where(and(eq(communityPosts.communityId, communityId), inArray(communityPosts.urlHash, hashes)));
  const asFinds = await db.select({ urlHash: finds.urlHash }).from(workspaceFinds).innerJoin(finds, eq(finds.id, workspaceFinds.findId)).where(and(eq(workspaceFinds.workspaceId, workspaceId), inArray(finds.urlHash, hashes)));
  for (const { urlHash } of [...kept, ...asFinds]) posts.delete(urlHash);
  return [...posts.values()];
}

/** Stores the picked posts, charges the credits held for the search and counts its usage. Null, after logging, when it no longer runs. */
async function finish({ db, logger, clock }: RefreshContext, begun: Begun, { provider, credits, calls }: { provider: SearchProviderId; credits: number; calls: number }, picked: readonly { post: { url: string; urlHash: string; title: string | null; published: { at: Date } | null }; summary: string }[]): Promise<number | null> {
  const { workspaceId, communityId, chargeId } = begun;
  return db.transaction(async tx => {
    const now = clock();
    await lockCredits(tx, workspaceId);
    const ours = await tx.update(communities).set({ refreshingAt: null, refreshedAt: now }).where(stillRunning(begun)).returning({ id: communities.id });
    if (ours.length === 0) {
      logger.warn({ workspaceId, communityId }, 'Ordinary posts not kept: their community was deleted, or the search took so long that it counted as lost');
      return null;
    }
    if (chargeId !== null) await tx.update(creditEntries).set({ reason: POSTS_REASON }).where(eq(creditEntries.id, chargeId));
    await countUsage(tx, workspaceId, provider, { calls, postsFetched: 0, credits }, now);
    if (picked.length === 0) return 0;
    const rows = picked.map(({ post: { url, urlHash, title, published }, summary }) => ({ workspaceId, communityId, url, urlHash, title: title?.trim() || null, summary, publishedAt: published?.at ?? null, createdAt: now }));
    return (await tx.insert(communityPosts).values(rows).onConflictDoNothing().returning({ id: communityPosts.id })).length;
  });
}

/** Ends a search for ordinary posts that brought nothing and gives its credits back. Throws, after logging, when that fails too. */
async function giveUp({ db, logger }: RefreshContext, begun: Begun, err: unknown): Promise<void> {
  const { workspaceId, communityId, chargeId } = begun;
  try {
    await db.transaction(async tx => {
      await lockCredits(tx, workspaceId);
      await tx.update(communities).set({ refreshingAt: null }).where(stillRunning(begun));
      // By its own id, since a later search may have taken over the community.
      if (chargeId !== null) await releaseHeld(tx, POSTS_HOLD, eq(creditEntries.id, chargeId));
    });
  } catch (cause) {
    logger.error({ workspaceId, communityId, chargeId, err: cause }, 'Credits of a search for ordinary posts not given back; the worker gives them back');
    throw new AggregateError([err, cause], 'The search for ordinary posts failed and its credits were not given back');
  }
}

/** The posts Claude picks. It is not asked when there are none. */
const pickOf = async <P extends PostText>(context: RefreshContext, client: Anthropic, part: TakingPart, posts: readonly P[]) =>
  posts.length === 0 ? [] : inTime(context, stopping => pickOrdinary(client, context.logger, stopping, part, posts));

/**
 * Looks for the last week's posts on a subject in a workspace's community and adds the ones Claude says its user can
 * answer without selling. It is one search, which on the app's keys takes that service's credits: they are held in the
 * transaction that records it, before anything is called, and given back when the search or Claude fails. Throws, after
 * logging, a SearchStopped when the search service fails, and as `askClaude` does when Claude is busy, down or turns down the key.
 */
export async function refreshPosts(context: RefreshContext, workspaceId: string, communityId: string, topic: string): Promise<Refreshed> {
  const { db, logger, keys, search, signal } = context;
  const refused = <Why extends Extract<Refreshed, string>>(why: Why): Why => {
    logger.info({ workspaceId, communityId, why }, 'Ordinary posts not looked for');
    return why;
  };
  const service = await postsService(db, logger, keys, workspaceId);
  if (service === null) return refused('no-search-key');
  const claude = await claudeOf(context, workspaceId);
  if (claude === null) return refused('no-claude-key');
  const business = await businessOf(db, logger, workspaceId);
  const begun = await db.transaction(tx => begin(tx, context, { workspaceId, communityId, topic }, service.credits));
  if (typeof begun === 'string') return refused(begun);
  const { key, startedAt } = begun;
  try {
    const { finds: found, calls } = await searchCommunity({ db, logger, keys, endpoints: search, signal, timeoutMs: CALL_TIMEOUT_MS, now: startedAt, keySource: service.source }, workspaceId, service.provider, { key, topic });
    const posts = found.length === 0 ? [] : await newPosts(db, begun, found);
    const picked = await pickOf(context, claude.client, { community: communityOf(key).name, topic, business }, posts);
    const added = await finish(context, begun, { ...service, calls }, picked);
    if (added === null) return 'lost';
    logger.debug({ workspaceId, communityId, provider: service.provider, found: found.length, posts: posts.length, added }, 'Ordinary posts looked for');
    return { added };
  } catch (err) {
    logger.warn({ workspaceId, communityId, err }, 'Ordinary posts not found');
    await giveUp(context, begun, err);
    if (err instanceof ClaudeDeclined) return 'declined';
    throw err;
  }
}

/** Gives back the credits held for searches for ordinary posts whose server stopped, and lets their communities be searched again. The worker runs it. */
export async function dropLostRefreshes(db: Queryable, logger: Logger, now: Date): Promise<void> {
  const lost = new Date(now.getTime() - REFRESH_LOST_MS);
  const { workspaceIds, communityIds } = await db.transaction(async tx => {
    // The communities before the credits, as a search that ends does, so the two cannot deadlock.
    const freed = await tx.update(communities).set({ refreshingAt: null }).where(lte(communities.refreshingAt, lost)).returning({ id: communities.id });
    return { workspaceIds: await releaseHeld(tx, POSTS_HOLD, lte(creditEntries.createdAt, lost)), communityIds: freed.map(({ id }) => id) };
  });
  if (workspaceIds.length + communityIds.length > 0) logger.warn({ workspaceIds, communityIds }, 'Searches for ordinary posts were lost; their credits are given back');
  else logger.debug('No searches for ordinary posts were lost');
}

const shownPost = { id: communityPosts.id, url: communityPosts.url, title: communityPosts.title, summary: communityPosts.summary, publishedAt: communityPosts.publishedAt, foundAt: communityPosts.createdAt };
const ofAction = and(eq(actions.workspaceId, communityPosts.workspaceId), eq(actions.postId, communityPosts.id));

/** A community's ordinary posts: those to answer, the newest first, how many there are, and those answered, the last first. */
export async function postsOf(db: Queryable, logger: Logger, workspaceId: string, communityId: string) {
  const own = and(eq(communityPosts.workspaceId, workspaceId), eq(communityPosts.communityId, communityId));
  const waiting = and(own, isNull(communityPosts.dismissedAt), isNull(actions.id));
  const toAnswer = await db
    .select({ ...shownPost, waiting: sql<number>`(count(*) over ())::int` })
    .from(communityPosts)
    .leftJoin(actions, ofAction)
    .where(waiting)
    .orderBy(desc(sql`coalesce(${communityPosts.publishedAt}, ${communityPosts.createdAt})`), asc(communityPosts.id))
    .limit(POSTS_SHOWN);
  const answered = await db
    .select({ ...shownPost, doneAt: actions.doneAt, type: actions.type, ownUrl: actions.ownUrl })
    .from(communityPosts)
    .innerJoin(actions, ofAction)
    .where(own)
    .orderBy(desc(actions.doneAt), asc(communityPosts.id))
    .limit(POSTS_SHOWN);
  logger.debug({ workspaceId, communityId, toAnswer: toAnswer.length, answered: answered.length }, 'Ordinary posts read');
  return { toAnswer: toAnswer.map(({ waiting: _waiting, ...post }) => post), waiting: toAnswer[0]?.waiting ?? 0, answered };
}

/** Takes an ordinary post its user has no answer for off their list for good. False when the workspace has no such post to answer. */
export async function dismissPost({ db, logger, now }: Books, { workspaceId, postId }: OwnPost): Promise<boolean> {
  const found = await db.transaction(async tx => {
    // Held first, which waits for it being marked done right now: only a second statement sees that.
    if (!(await holdPost(tx, { workspaceId, postId }))) return false;
    const answered = tx.select({ id: actions.postId }).from(actions).where(and(eq(actions.workspaceId, workspaceId), eq(actions.postId, postId)));
    return (await tx.update(communityPosts).set({ dismissedAt: now }).where(and(eq(communityPosts.id, postId), sql`not exists ${answered}`)).returning({ id: communityPosts.id })).length > 0;
  });
  logger.debug({ workspaceId, postId, found }, 'Ordinary post dismissed');
  return found;
}
