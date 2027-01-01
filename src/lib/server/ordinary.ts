import { and, asc, count, desc, eq, exists, inArray, isNotNull, isNull, lte, ne, not, sql, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { ORDINARY_TYPES } from '../finds.js';
import { communityOf, platformOf } from '../search/communities.js';
import { actionForm, holdPost, type OwnPost } from './actions.js';
import { ClaudeDeclined, type Claude } from './ai/claude.js';
import { pickOrdinary, type TakingPart } from './ai/ordinary.js';
import type { PostText } from './ai/score.js';
import { withoutContacts } from './ai/strip.js';
import { ASSISTANT_TIMEOUT_MS, claudeOf, inTime, type AssistantContext } from './assistant.js';
import { holdCredits, lockCredits, POSTS_HOLD, releaseHeld } from './billing/credits.js';
import type { Books } from './billing/desk.js';
import { byPlatform, idsOn, locksOf, type OwnPlatform, type Place } from './communities.js';
import type { Queryable } from './db/client.js';
import { enqueueJob } from './jobs/queue.js';
import { actions, clients, clientTasks, communities, communityPosts, creditEntries, finds, workspaceFinds, workspaces } from './db/schema.js';
import { providerKeyStatus, type KeySettings } from './providers/keys.js';
import type { KeySource } from './providers/registry.js';
import { inReport } from './reports.js';
import { CREDITS, findLink } from './runner/plan.js';
import { CALL_TIMEOUT_MS, countUsage } from './runner/runs.js';
import { expiredAmong } from './runner/scoring.js';
import type { SearchEndpoints, SearchProviderId } from './search/adapter.js';
import { searchCommunity, type Find } from './search/run.js';
import { HOUR_MS } from './search/window.js';
import { looksFor, sample } from './talk.js';

/** The reason of the charge for a search for ordinary posts once it is done. */
export const POSTS_REASON = 'ordinary posts';
/** How many calls a search for ordinary posts makes, each for other words (`looksFor`), so enough posts come back to pick from. */
export const LOOK_CALLS = 3;
/** How many ordinary posts a search gives its user to choose from, at most. */
export const POSTS_TO_CHOOSE = 18;
/** How long after it started a search for ordinary posts was lost with its server. It is past any answer of the search service and of Claude. */
export const REFRESH_LOST_MS = 2 * (LOOK_CALLS * CALL_TIMEOUT_MS + ASSISTANT_TIMEOUT_MS);
/** The most ordinary posts a page lists of those to answer, and of those answered. */
export const POSTS_SHOWN = 50;

/** The longest keyword posts are looked for by, in characters. */
const KEYWORD_LIMIT = 100;

/** Whether a keyword is words alone, with no contact details that would be taken out before Claude picks by it. */
function saysTopic(keyword: string): boolean {
  const kept = withoutContacts(keyword);
  return /[\p{L}\p{N}]/u.test(kept) && !/\[(?:email|link|username|phone|name)\]/.test(kept);
}

/** What the form that looks for ordinary posts must hold; an empty keyword is none, for random posts. */
export const lookForm = z.object({
  keyword: z
    .string()
    .trim()
    .max(KEYWORD_LIMIT, `Use ${KEYWORD_LIMIT} characters or fewer.`)
    .refine(keyword => keyword === '' || saysTopic(keyword), 'Type a topic in words, without usernames, names of people, links, email addresses or phone numbers.')
    .transform(keyword => keyword || null)
});

/** What a button of an ordinary post must send. */
export const postForm = z.object({ post: z.uuid('Pick a post from the list.') });

/** What the form that marks an ordinary post done must hold; an empty link is none. */
export const answeredForm = z.object({ ...postForm.shape, type: z.enum(ORDINARY_TYPES, 'Pick what you did.'), client: actionForm.shape.client, link: actionForm.shape.link });

/** The services that can look for ordinary posts: those that take the fewest credits first, and of these the ones that search a single group. */
const SERVICES = ['perplexity', 'brightdata', 'brave', 'youcom', 'tavily', 'parallel', 'dataforseo', 'exa'] as const satisfies readonly SearchProviderId[];

interface Service {
  provider: SearchProviderId;
  source: KeySource;
  credits: number;
}

/** The service a workspace's searches for ordinary posts run on, whose key, and the credits each takes; null when it has a key for none. */
export async function postsService(db: Queryable, logger: Logger, keys: KeySettings, workspaceId: string): Promise<Service | null> {
  const status = new Map((await providerKeyStatus(db, logger, keys, workspaceId)).map(each => [each.provider, each]));
  const provider = SERVICES.find(service => status.get(service)?.on);
  if (provider === undefined) return null;
  const { source } = status.get(provider)!;
  return { provider, source, credits: source === 'app' ? LOOK_CALLS * CREDITS[provider].perCall : 0 };
}

export interface RefreshContext extends AssistantContext {
  /** Where the search services are called. */
  search: SearchEndpoints;
}

/** Why a search for ordinary posts does not begin: the community, a key or credits are not there, or another one runs. */
type NotBegun = 'missing' | 'busy' | 'no-search-key' | 'no-claude-key' | 'no-credits';
/** How many ordinary posts a search added, or why it added none: it did not begin, its community was deleted meanwhile, Claude would not pick, or it took so long that its posts were not kept, which is 'lost'. */
export type Refreshed = { added: number } | NotBegun | 'lost' | 'declined';

/** What a search for ordinary posts is asked for. */
interface Asked {
  workspaceId: string;
  communityId: string;
  /** What the posts should be about; null for random ones. */
  keyword: string | null;
}

/** A search for ordinary posts that was begun. */
interface Begun extends Asked {
  key: string;
  startedAt: Date;
  chargeId: string | null;
}

const isOf = (workspaceId: string, communityId: string) => and(eq(communities.workspaceId, workspaceId), eq(communities.id, communityId));
/** The community while this search still runs: a later one may have taken over from one that was lost. */
const stillRunning = ({ workspaceId, communityId, startedAt }: Begun) => and(isOf(workspaceId, communityId), eq(communities.refreshingAt, startedAt));

/** Records that a search for ordinary posts starts and holds its credits, or tells why it does not. */
async function begin(tx: Queryable, { logger, clock }: RefreshContext, asked: Asked, credits: number): Promise<Begun | NotBegun> {
  const { workspaceId, communityId } = asked;
  await lockCredits(tx, workspaceId);
  const [community] = await tx.select({ key: communities.key, refreshingAt: communities.refreshingAt }).from(communities).where(isOf(workspaceId, communityId)).for('update');
  if (!community) return 'missing';
  // Read once its turn has come, since a search counts as lost by how long ago it started.
  const startedAt = clock();
  if (community.refreshingAt !== null && startedAt.getTime() - community.refreshingAt.getTime() < REFRESH_LOST_MS) return 'busy';
  if (community.refreshingAt !== null) {
    // Before this one's credits are held, since what the lost one still holds may be the last.
    await releaseHeld(tx, POSTS_HOLD, and(eq(creditEntries.workspaceId, workspaceId), eq(creditEntries.createdAt, community.refreshingAt)));
    // It no longer runs, also when this one does not begin, so its posts are not kept should it still end.
    await tx.update(communities).set({ refreshingAt: null }).where(eq(communities.id, communityId));
    logger.warn({ workspaceId, communityId, startedAt: community.refreshingAt }, 'A search for ordinary posts was lost with its server; its credits are given back');
  }
  const chargeId = credits > 0 ? await holdCredits(tx, logger, { workspaceId, credits, reason: POSTS_HOLD }, startedAt) : null;
  if (credits > 0 && chargeId === null) return 'no-credits';
  await tx.update(communities).set({ refreshingAt: startedAt }).where(eq(communities.id, communityId));
  return { ...asked, key: community.key, startedAt, chargeId };
}

/** A post Claude picked, as it is stored. */
interface Picked {
  post: { url: string; urlHash: string; title: string | null; published: { at: Date } | null };
  summary: string;
}

/** The found posts the workspace has neither as an ordinary post there nor as a find, each once, without those a retention sweep deleted. */
async function newPosts(db: Queryable, { workspaceId, communityId }: Begun, found: readonly Find<string>[]) {
  const posts = new Map(found.map(post => ({ ...post, ...findLink(post.url) })).map(post => [post.urlHash, post]));
  const hashes = [...posts.keys()];
  const kept = await db.select({ urlHash: communityPosts.urlHash }).from(communityPosts).where(and(eq(communityPosts.communityId, communityId), inArray(communityPosts.urlHash, hashes)));
  const asFinds = await db.select({ urlHash: finds.urlHash }).from(workspaceFinds).innerJoin(finds, eq(finds.id, workspaceFinds.findId)).where(and(eq(workspaceFinds.workspaceId, workspaceId), inArray(finds.urlHash, hashes)));
  for (const urlHash of [...[...kept, ...asFinds].map(had => had.urlHash), ...(await expiredAmong(db, hashes))]) posts.delete(urlHash);
  return [...posts.values()];
}

/** Stores up to `POSTS_TO_CHOOSE` of the picked posts, at random, and returns how many were new. */
async function store(tx: Queryable, { workspaceId, communityId }: Begun, picked: readonly Picked[], now: Date): Promise<number> {
  if (picked.length === 0) return 0;
  const rows = sample(picked, POSTS_TO_CHOOSE).map(({ post: { url, urlHash, title, published }, summary }) => ({ workspaceId, communityId, url, urlHash, title: title?.trim() || null, summary, publishedAt: published?.at ?? null, createdAt: now }));
  return (await tx.insert(communityPosts).values(rows).onConflictDoNothing().returning({ id: communityPosts.id })).length;
}

/** Stores the picked posts, charges the credits held for the search and counts its usage. Tells, after logging, why it kept none: the community was deleted meanwhile, or it no longer runs, which takes no credits but still counts its calls. */
function finish({ db, logger, clock }: RefreshContext, begun: Begun, { provider, credits, calls }: { provider: SearchProviderId; credits: number; calls: number }, picked: readonly Picked[]): Promise<number | 'missing' | 'lost'> {
  const { workspaceId, communityId, startedAt, chargeId } = begun;
  return db.transaction(async tx => {
    const now = clock();
    await lockCredits(tx, workspaceId);
    const [community] = await tx.select({ refreshingAt: communities.refreshingAt }).from(communities).where(isOf(workspaceId, communityId)).for('update');
    if (!community) {
      logger.warn({ workspaceId, communityId }, 'Ordinary posts not kept: their community was deleted meanwhile');
      return 'missing';
    }
    const lost = community.refreshingAt?.getTime() !== startedAt.getTime();
    await countUsage(tx, workspaceId, provider, { calls, postsFetched: 0, credits: lost ? 0 : credits }, now);
    if (lost) {
      logger.warn({ workspaceId, communityId }, 'Ordinary posts not kept: the search took so long that it counted as lost');
      return 'lost';
    }
    await tx.update(communities).set({ refreshingAt: null, refreshedAt: now }).where(isOf(workspaceId, communityId));
    if (chargeId !== null) await tx.update(creditEntries).set({ reason: POSTS_REASON }).where(eq(creditEntries.id, chargeId));
    return store(tx, begun, picked, now);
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
const pickOf = async <P extends PostText>(context: RefreshContext, claude: Claude, part: TakingPart<P>) =>
  part.posts.length === 0 ? [] : inTime(context, stopping => pickOrdinary(claude, context.logger, stopping, part));

/** A search for ordinary posts that was begun, and what it runs with. */
interface Ready {
  begun: Begun;
  service: Service;
  claude: Claude;
}

/** Begins a search for ordinary posts once the keys it needs are there, or tells why it does not. */
async function prepare(context: RefreshContext, asked: Asked): Promise<Ready | NotBegun> {
  const { db, logger, keys } = context;
  const { workspaceId } = asked;
  const service = await postsService(db, logger, keys, workspaceId);
  if (service === null) return 'no-search-key';
  const claude = await claudeOf(context, workspaceId);
  if (claude === null) return 'no-claude-key';
  const begun = await db.transaction(tx => begin(tx, context, asked, service.credits));
  return typeof begun === 'string' ? begun : { begun, service, claude: claude.reading };
}

/** Makes the search, has Claude pick from what is new and keeps that. */
async function searchAndPick(context: RefreshContext, { begun, service, claude }: Ready): Promise<Refreshed> {
  const { db, logger, keys, search, signal } = context;
  const { workspaceId, communityId, keyword, key, startedAt } = begun;
  const { finds: found, calls } = await searchCommunity({ db, logger, keys, endpoints: search, signal, timeoutMs: CALL_TIMEOUT_MS, now: startedAt, keySource: service.source }, workspaceId, service.provider, { key, texts: looksFor(keyword, LOOK_CALLS) });
  const posts = found.length === 0 ? [] : await newPosts(db, begun, found);
  const picked = await pickOf(context, claude, { community: communityOf(key).name, topic: keyword, posts });
  const added = await finish(context, begun, { ...service, calls }, picked);
  if (typeof added === 'string') return added;
  logger.debug({ workspaceId, communityId, provider: service.provider, found: found.length, posts: posts.length, added, byKeyword: keyword !== null }, 'Ordinary posts looked for');
  return { added };
}

/**
 * Looks for the last week's posts in a workspace's community, by a keyword or else by random ways to start ordinary talk, and adds up to
 * `POSTS_TO_CHOOSE` of the ones Claude says can be answered without selling, at random. On the app's keys it takes its service's credits for `LOOK_CALLS` calls: they are held in the
 * transaction that records it, before anything is called, and given back when the search or Claude fails. Throws, after
 * logging, a SearchStopped when the search service fails, and as `askClaude` does when Claude is busy, down or turns down the key.
 */
export async function refreshPosts(context: RefreshContext, asked: Asked): Promise<Refreshed> {
  const { logger } = context;
  const { workspaceId, communityId } = asked;
  const ready = await prepare(context, asked);
  if (typeof ready === 'string') {
    logger.info({ workspaceId, communityId, why: ready }, 'Ordinary posts not looked for');
    return ready;
  }
  try {
    return await searchAndPick(context, ready);
  } catch (err) {
    logger.warn({ workspaceId, communityId, err }, 'Ordinary posts not found');
    await giveUp(context, ready.begun, err);
    if (err instanceof ClaudeDeclined) return 'declined';
    throw err;
  }
}

/** The job that looks for the ordinary posts a client's sales tasks of a day still need in one community. */
export const TASK_POSTS_JOB = 'task-posts';
/** How long after the tasks are picked it runs, so the messages of the day go first. */
export const TASK_POSTS_WAIT_MS = 60_000;
/** How long after a search for posts in a community the worker runs none there: under a day, so one runs each day at most, also when the last began late. */
export const LOOK_AGAIN_MS = 20 * HOUR_MS;

/** Queues a look for posts in each community where replies to a client's sales tasks of a day take ordinary interactions first. */
export async function queueTaskPosts({ db, logger, now }: Books, { workspaceId, clientId, day }: { workspaceId: string; clientId: string; day: string }, needed: ReadonlyMap<string, number>): Promise<void> {
  const runAt = new Date(now.getTime() + TASK_POSTS_WAIT_MS);
  for (const [communityId, count] of needed) await enqueueJob(db, logger, { kind: TASK_POSTS_JOB, payload: { workspaceId, communityId, needed: count }, runAt, dedupeKey: `${TASK_POSTS_JOB}:${communityId}:${clientId}:${day}` });
}

const taskPosts = z.object({ workspaceId: z.uuid(), communityId: z.uuid(), needed: z.int().positive() });

/** Whether a community was searched for posts too short a time ago for the worker to search it again. */
const lookedLately = (refreshedAt: Date | null, now: Date) => refreshedAt !== null && now.getTime() - refreshedAt.getTime() < LOOK_AGAIN_MS;

/**
 * Looks for ordinary posts in a community when its platform has fewer to answer than a client's sales tasks there need. It does not when
 * stealth mode was turned off, its user never looked for posts there, or it was searched within `LOOK_AGAIN_MS`.
 * Throws, after logging, as `refreshPosts` does, and when another search there got in its way, so it is tried again.
 */
export async function findTaskPosts(context: RefreshContext, payload: unknown): Promise<void> {
  const { db, logger, clock } = context;
  const { workspaceId, communityId, needed } = taskPosts.parse(payload);
  const [community] = await db.select({ key: communities.key, refreshedAt: communities.refreshedAt }).from(communities).innerJoin(workspaces, eq(workspaces.id, communities.workspaceId)).where(and(isOf(workspaceId, communityId), isNotNull(workspaces.stealthSince)));
  const waiting = community ? ((await postsToAnswer(db, onPlatform(db, { workspaceId, platform: platformOf(community.key).key }), 1))[0]?.waiting ?? 0) : 0;
  const refreshedAt = community?.refreshedAt ?? null;
  const recent = lookedLately(refreshedAt, clock());
  const enough = recent || waiting >= needed;
  if (refreshedAt === null || enough) {
    logger.info({ workspaceId, communityId, found: community !== undefined, neverLooked: refreshedAt === null, recent, waiting, needed }, 'No posts looked for before sales tasks');
    return;
  }
  logTaskPosts(logger, { workspaceId, communityId, needed, waiting }, await refreshPosts(context, { workspaceId, communityId, keyword: null }));
}

/** Logs how a look for posts before sales tasks ended. Throws when it is worth another try. */
function logTaskPosts(logger: Logger, about: { workspaceId: string; communityId: string; needed: number; waiting: number }, refreshed: Refreshed): void {
  if (refreshed === 'busy') throw new Error(`Another search for posts in community ${about.communityId} got in the way of the one before its sales tasks`);
  if (refreshed === 'lost') throw new Error(`The search for posts in community ${about.communityId} before its sales tasks took too long`);
  if (typeof refreshed === 'string') logger.warn({ ...about, why: refreshed }, 'Posts not looked for before sales tasks');
  else logger.info({ ...about, ...refreshed }, 'Posts looked for before sales tasks');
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

const ownPosts = (workspaceId: string, communityId: string) => and(eq(communityPosts.workspaceId, workspaceId), eq(communityPosts.communityId, communityId));

/** A workspace's posts in its communities on a platform. */
const onPlatform = (db: Queryable, on: OwnPlatform) => and(eq(communityPosts.workspaceId, on.workspaceId), inArray(communityPosts.communityId, idsOn(db, on)));

/** Whether a workspace has a post as a find too, which a search may bring after the post. */
const isFind = (db: Queryable) => exists(db.select({ findId: workspaceFinds.findId }).from(workspaceFinds).innerJoin(finds, eq(finds.id, workspaceFinds.findId)).where(and(eq(workspaceFinds.workspaceId, communityPosts.workspaceId), eq(finds.urlHash, communityPosts.urlHash))));

/** Whether a post of these is one to answer: not marked done, not taken off the list, and no find, which is to sell to and may be locked. Its query joins what was done. */
const waits = (db: Queryable, these: SQL | undefined) => and(these, isNull(communityPosts.dismissedAt), isNull(actions.id), not(isFind(db)));

/** Those of a workspace's ordinary posts to answer, without those marked done and those that are finds, which are to sell to and may be locked, the newest first, each with how many there are in all. */
const postsToAnswer = (db: Queryable, these: SQL | undefined, most: number) =>
  db
    .select({ ...shownPost, communityId: communityPosts.communityId, waiting: sql<number>`(count(*) over ())::int` })
    .from(communityPosts)
    .leftJoin(actions, ofAction)
    .where(waits(db, these))
    .orderBy(desc(sql`coalesce(${communityPosts.publishedAt}, ${communityPosts.createdAt})`), asc(communityPosts.id))
    .limit(most);

/** What is left to do before the next sales reply on each platform these locks are on, with the posts to answer for it, the communities those are in, and, when they are too few, the other communities of the locks, where more can be looked for. */
export async function ordinaryTasks(db: Queryable, logger: Logger, workspaceId: string, locks: Iterable<Place>) {
  const tasks = [];
  for (const [key, places] of byPlatform(locks)) {
    const [{ platform: { name }, ratio, ordinary }] = places;
    const left = ratio - ordinary;
    const posts = await postsToAnswer(db, onPlatform(db, { workspaceId, platform: key }), left);
    const holding = await namesOf(db, posts);
    const more = posts.length < left ? places.filter(({ id }) => !holding.has(id)).map(({ id, name }) => ({ id, name })) : [];
    tasks.push({ key, name, ratio, ordinary, left, posts: posts.map(({ id, url, title, summary, communityId }) => ({ id, url, title, summary, community: holding.get(communityId)! })), holding: [...holding].map(([id, name]) => ({ id, name })), more });
  }
  logger.debug({ workspaceId, platforms: tasks.length }, 'Ordinary tasks read');
  return tasks;
}

/** The names of the communities these posts are in, by their ids. */
async function namesOf(db: Queryable, posts: readonly { communityId: string }[]): Promise<Map<string, string>> {
  const rows = await db.select({ id: communities.id, key: communities.key }).from(communities).where(inArray(communities.id, posts.map(({ communityId }) => communityId))).orderBy(asc(communities.key));
  return new Map(rows.map(({ id, key }) => [id, communityOf(key).name]));
}

/** The client whose sales tasks were in a community last, which is who taking part there is for; null when no client had any. */
export async function clientIn(db: Queryable, logger: Logger, workspaceId: string, communityId: string): Promise<string | null> {
  const [last] = await db
    .select({ clientId: clientTasks.clientId })
    .from(clientTasks)
    .innerJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, clientTasks.workspaceId), eq(workspaceFinds.findId, clientTasks.findId)))
    .where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.communityId, communityId)))
    .orderBy(desc(clientTasks.day), asc(clientTasks.clientId))
    .limit(1);
  logger.debug({ workspaceId, communityId, clientId: last?.clientId }, 'Client of a community read');
  return last?.clientId ?? null;
}

/** A community's ordinary posts: those to answer, the newest first, how many there are, and those answered, the last first. An answered one that is a locked find too goes without its link. */
export async function postsOf(db: Queryable, logger: Logger, workspaceId: string, communityId: string) {
  const toAnswer = await postsToAnswer(db, ownPosts(workspaceId, communityId), POSTS_SHOWN);
  const done = await db
    .select({ ...shownPost, findId: workspaceFinds.findId, doneAt: actions.doneAt, type: actions.type, ownUrl: actions.ownUrl, client: clients.name, final: inReport })
    .from(communityPosts)
    .innerJoin(actions, ofAction)
    .leftJoin(clients, eq(clients.id, actions.clientId))
    .leftJoin(finds, eq(finds.urlHash, communityPosts.urlHash))
    .leftJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, communityPosts.workspaceId), eq(workspaceFinds.findId, finds.id)))
    .where(ownPosts(workspaceId, communityId))
    .orderBy(desc(actions.doneAt), asc(communityPosts.id))
    .limit(POSTS_SHOWN);
  const locks = await locksOf(db, logger, workspaceId, done.flatMap(({ findId }) => findId ?? []));
  const answered = done.map(({ findId, url, ...post }) => ({ ...post, url: findId !== null && locks.has(findId) ? null : url }));
  logger.debug({ workspaceId, communityId, toAnswer: toAnswer.length, answered: answered.length }, 'Ordinary posts read');
  return { toAnswer: toAnswer.map(({ waiting: _waiting, communityId: _communityId, ...post }) => post), waiting: toAnswer[0]?.waiting ?? 0, answered };
}

/** The other communities on a community's platform with posts to answer, which count for it just as well, and how many each has, the most first. */
export async function waitingElsewhere(db: Queryable, logger: Logger, { workspaceId, communityId, platform }: OwnPlatform & { communityId: string }) {
  const rows = await db
    .select({ id: communities.id, key: communities.key, waiting: count() })
    .from(communityPosts)
    .innerJoin(communities, eq(communities.id, communityPosts.communityId))
    .leftJoin(actions, ofAction)
    .where(and(waits(db, onPlatform(db, { workspaceId, platform })), ne(communities.id, communityId)))
    .groupBy(communities.id)
    .orderBy(desc(count()), asc(communities.key));
  logger.debug({ workspaceId, communityId, platform, communities: rows.length }, 'Posts to answer elsewhere on the platform read');
  return rows.map(({ key, ...row }) => ({ ...row, name: communityOf(key).name }));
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
