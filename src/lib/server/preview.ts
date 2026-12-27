import { and, eq, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { normalPhrase } from '../search/phrases.js';
import { isGood, isLow } from '../search/budgets.js';
import type { GroupFound } from '../search/estimate.js';
import { SITE_IDS, SITES } from '../search/sites.js';
import type { Outside } from './app.js';
import { ClaudeDeclined, ClaudeTooSlow } from './ai/claude.js';
import { scorePost, sharedBrief, type Score } from './ai/score.js';
import { claudeOf } from './assistant.js';
import { businessOf } from './business.js';
import type { Database } from './db/client.js';
import { workspaces } from './db/schema.js';
import type { KeySettings } from './providers/keys.js';
import { PROVIDERS } from './providers/registry.js';
import { findLink, LOOK_BACK_MS } from './runner/plan.js';
import { CALL_TIMEOUT_MS } from './runner/runs.js';
import { distinct, eachAtOnce, SCORING_AT_ONCE } from './runner/scoring.js';
import { checkKeys, NoProviderKey, validSearch, type NewSearch, type ValidSearch } from './runner/searches.js';
import { searchProvider, type Find } from './search/run.js';
import { DAY_MS } from './search/window.js';

/** The most finds a preview scores and shows. */
export const PREVIEW_FINDS = 20;
/** How many searches a preview makes at once. */
const SEARCHES_AT_ONCE = 8;

/** The preview's searches took longer than it may. */
export class PreviewTooLate extends Error {}

export interface PreviewContext extends Pick<Outside, 'claude' | 'search'> {
  db: Database;
  logger: Logger;
  keys: KeySettings;
  /** How long the preview may take, in milliseconds. */
  timeoutMs: number;
  signal: AbortSignal;
  now: Date;
}

/** A scored post as a preview shows it. Its text is not in it. */
export interface PreviewFind extends Score {
  url: string;
  site: string;
  title: string | null;
  publishedAt: Date | null;
  /** Whether it pays under the search's smallest budget, so a saved search would leave it out. */
  low: boolean;
  /** Whether it pays the search's smallest budget or more. */
  good: boolean;
}

export interface Preview {
  /** Some of the newest finds of each platform, scored, the newest first. */
  finds: PreviewFind[];
  /** How many posts the search found in all. */
  found: number;
  /** The days its look-back covers. */
  days: number;
  /** What it found on each platform that has any. */
  groups: GroupFound[];
}

/** Newest first, then those with no date. */
const newestFirst = (a: Find, b: Find) => (b.published?.at.getTime() ?? -Infinity) - (a.published?.at.getTime() ?? -Infinity) || 0;

/** The posts of each platform. */
const byPlatform = (posts: readonly Find[]) => SITE_IDS.map(id => posts.filter(post => post.site === id));

/** Newest first, with those as new as each other by the hash of their link, which puts no platform before another. */
const fairly = (posts: readonly Find[]) => posts.map(post => ({ post, urlHash: findLink(post.url).urlHash })).sort((a, b) => newestFirst(a.post, b.post) || (a.urlHash < b.urlHash ? -1 : 1)).map(({ post }) => post);

/** The posts to score: the newest of each platform in turn, so one platform's many new posts leave room for the others'. The places left in the last turn go to its newest posts. Newest first. */
function sampleOf(posts: readonly Find[]): Find[] {
  const platforms = byPlatform(posts.toSorted(newestFirst));
  const inTurn = Array.from({ length: PREVIEW_FINDS }, (_, at) => fairly(platforms.flatMap(ofPlatform => ofPlatform.slice(at, at + 1)))).flat();
  return inTurn.slice(0, PREVIEW_FINDS).toSorted(newestFirst);
}

/** Searches every phrase on every engine over the look-back. */
async function searchAll(context: PreviewContext, signal: AbortSignal, workspaceId: string, search: ValidSearch): Promise<Find[]> {
  const { db, logger, keys, now } = context;
  const since = new Date(now.getTime() - LOOK_BACK_MS[search.lookBack]);
  const asks = search.phrases.flatMap(phrase => search.routes.map(route => ({ ...route, text: normalPhrase(phrase) })));
  const found: Find[] = [];
  await eachAtOnce(asks, SEARCHES_AT_ONCE, signal, async ({ provider, text, sites }, stopping) => {
    const { finds } = await searchProvider({ db, logger, keys, endpoints: context.search, signal: stopping, timeoutMs: CALL_TIMEOUT_MS, now }, workspaceId, provider, { text, language: search.language, sites, subreddits: search.subreddits, exclusions: search.exclusions, since, until: null });
    found.push(...finds);
  });
  return found;
}

/** Logs why a preview was not made, and returns the error to throw for it: when its time was up, one that names the step it was at. */
function notMade({ logger, signal }: PreviewContext, workspaceId: string, at: { timeout: AbortSignal; scoring: boolean }, err: unknown): unknown {
  const { scoring } = at;
  const late = at.timeout.aborted && !signal.aborted;
  logger.warn({ workspaceId, late, scoring, err }, 'Search not previewed');
  if (!late) return err;
  return scoring ? new ClaudeTooSlow('Claude took too long to score a preview', { cause: err }) : new PreviewTooLate('The preview’s searches took too long', { cause: err });
}

/** Searches, and scores some of what it finds, within the time a preview may take. */
async function makePreview(context: PreviewContext, workspaceId: string, search: ValidSearch): Promise<Preview> {
  const timeout = AbortSignal.timeout(context.timeoutMs);
  const signal = AbortSignal.any([context.signal, timeout]);
  let scoring = false;
  try {
    const posts = [...distinct(await searchAll(context, signal, workspaceId, search)).values()];
    scoring = true;
    const scored = await scoreEach(context, signal, workspaceId, search, sampleOf(posts));
    if (posts.length > 0 && scored.length === 0) throw new ClaudeDeclined('Claude scored none of the posts the preview found');
    signal.throwIfAborted();
    const groups = byPlatform(posts).map(inGroup => {
      const ofGroup = scored.filter(({ post }) => inGroup.includes(post)).map(({ find }) => find);
      return { found: inGroup.length, scored: ofGroup.length, scores: ofGroup.filter(find => !find.low).map(find => find.intent) };
    });
    return { finds: scored.map(({ find }) => find), found: posts.length, days: LOOK_BACK_MS[search.lookBack] / DAY_MS, groups: groups.filter(({ found }) => found > 0) };
  } catch (err) {
    throw notMade(context, workspaceId, { timeout, scoring }, err);
  }
}

/**
 * Runs a search once over its look-back, before it is saved, and scores the newest of what it finds on each platform. It stores nothing
 * and takes no credits. On the app's keys a workspace gets one, which counts only once it has finds to show;
 * after that the answer is `used`. The free sources are left out. Throws, after logging, a NoProviderKey when a key is
 * missing, a SearchStopped when a provider fails, a PreviewTooLate when its searches take
 * too long, a ClaudeDeclined when Claude scores none of what it finds, and as `askClaude` does when Claude fails.
 */
export async function previewSearch(context: PreviewContext, workspaceId: string, input: NewSearch): Promise<Preview | 'used'> {
  const { db, logger, keys, now } = context;
  const search = validSearch(logger, workspaceId, input);
  const lifetime = await checkKeys(db, logger, keys, workspaceId, search);
  const once = keys.mode === 'hosted' && !lifetime;
  const unused = and(eq(workspaces.id, workspaceId), isNull(workspaces.previewedAt));
  if (once && (await db.select({ id: workspaces.id }).from(workspaces).where(unused)).length === 0) {
    logger.info({ workspaceId }, 'Search not previewed: the workspace had its free preview');
    return 'used';
  }
  const preview = await makePreview(context, workspaceId, search);
  // Another preview may have finished meanwhile, and only one is free. One with nothing to show does not count.
  if (once && preview.found > 0 && (await db.update(workspaces).set({ previewedAt: now }).where(unused).returning({ id: workspaces.id })).length === 0) {
    logger.warn({ workspaceId }, 'Preview not shown: another one of the workspace finished first');
    return 'used';
  }
  logger.debug({ workspaceId, found: preview.found, scored: preview.finds.length }, 'Search previewed');
  return preview;
}

/** Has Claude score the posts, in their order. One it gives no usable answer for is left out, logged. */
async function scoreEach(context: PreviewContext, signal: AbortSignal, workspaceId: string, search: ValidSearch, posts: readonly Find[]): Promise<{ post: Find; find: PreviewFind }[]> {
  const { db, logger } = context;
  const claude = await claudeOf(context, workspaceId);
  // Removed while the engines searched.
  if (claude === null) throw new NoProviderKey(workspaceId, [PROVIDERS.anthropic.name]);
  const brief = sharedBrief({ ...search, business: await businessOf(db, logger, workspaceId) });
  const scored = new Map<Find, PreviewFind>();
  await eachAtOnce(posts, SCORING_AT_ONCE, signal, async (post, stopping) => {
    const { url, site, title, snippet, published } = post;
    const postLogger = logger.child({ workspaceId, site, urlHash: findLink(url).urlHash });
    try {
      const { score } = await scorePost(claude.reading, postLogger, stopping, brief, { title, snippet });
      scored.set(post, { ...score, url, site: SITES[site].name, title, publishedAt: published?.at ?? null, low: isLow(search.minBudgets, score), good: isGood(search.minBudgets, score) });
    } catch (err) {
      if (!(err instanceof ClaudeDeclined)) throw err;
      postLogger.warn({ err }, 'Find left out of the preview: Claude could not score it');
    }
  });
  return posts.flatMap(post => {
    const find = scored.get(post);
    return find === undefined ? [] : [{ post, find }];
  });
}
