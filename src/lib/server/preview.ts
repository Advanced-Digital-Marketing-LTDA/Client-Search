import { and, eq, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { normalPhrase } from '../search/phrases.js';
import { SITES } from '../search/sites.js';
import type { Outside } from './app.js';
import { claudeClient, ClaudeDeclined, ClaudeUnavailable } from './ai/claude.js';
import { scorePost, sharedBrief, type Score } from './ai/score.js';
import { businessOf } from './business.js';
import type { Database } from './db/client.js';
import { workspaces } from './db/schema.js';
import { resolveProviderKey, type KeySettings } from './providers/keys.js';
import { PROVIDERS } from './providers/registry.js';
import { LOOK_BACK_MS } from './runner/plan.js';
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
}

export interface Preview {
  /** The newest finds, scored. */
  finds: PreviewFind[];
  /** How many posts the search found in all. */
  found: number;
  /** The days its look-back covers. */
  days: number;
}

/** Newest first, then those with no date. */
const newestFirst = (a: Find, b: Find) => (b.published?.at.getTime() ?? -Infinity) - (a.published?.at.getTime() ?? -Infinity) || 0;

/** Searches every phrase on every engine over the look-back. */
async function searchAll(context: PreviewContext, signal: AbortSignal, workspaceId: string, search: ValidSearch): Promise<Find[]> {
  const { db, logger, keys, now } = context;
  const since = new Date(now.getTime() - LOOK_BACK_MS[search.lookBack]);
  const asks = search.phrases.flatMap(phrase => search.routes.map(route => ({ ...route, text: normalPhrase(phrase) })));
  const found: Find[] = [];
  await eachAtOnce(asks, SEARCHES_AT_ONCE, signal, async ({ provider, text, sites }, stopping) => {
    const { finds } = await searchProvider({ db, logger, keys, endpoints: context.search, signal: stopping, timeoutMs: CALL_TIMEOUT_MS, now }, workspaceId, provider, { text, sites, exclusions: search.exclusions, since, until: null });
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
  return scoring ? new ClaudeUnavailable('Claude took too long to score a preview', { cause: err }) : new PreviewTooLate('The preview’s searches took too long', { cause: err });
}

/** Searches, and scores the newest of what it finds, within the time a preview may take. */
async function makePreview(context: PreviewContext, workspaceId: string, search: ValidSearch): Promise<Preview> {
  const timeout = AbortSignal.timeout(context.timeoutMs);
  const signal = AbortSignal.any([context.signal, timeout]);
  let scoring = false;
  try {
    const posts = [...distinct(await searchAll(context, signal, workspaceId, search)).values()];
    scoring = true;
    const finds = await scoreNewest(context, signal, workspaceId, search, posts);
    if (posts.length > 0 && finds.length === 0) throw new ClaudeDeclined('Claude scored none of the posts the preview found');
    signal.throwIfAborted();
    return { finds, found: posts.length, days: LOOK_BACK_MS[search.lookBack] / DAY_MS };
  } catch (err) {
    throw notMade(context, workspaceId, { timeout, scoring }, err);
  }
}

/**
 * Runs a search once over its look-back, before it is saved, and scores the newest of what it finds. It stores nothing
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

/** Has Claude score the newest posts, newest first. One it gives no usable answer for is left out, logged. */
async function scoreNewest({ db, logger, keys, claude }: PreviewContext, signal: AbortSignal, workspaceId: string, search: ValidSearch, posts: readonly Find[]): Promise<PreviewFind[]> {
  const key = await resolveProviderKey(db, logger, keys, workspaceId, 'anthropic');
  // Removed while the engines searched.
  if (key?.credentials.apiKey === undefined) throw new NoProviderKey(workspaceId, [PROVIDERS.anthropic.name]);
  const client = claudeClient(logger, claude, key.credentials.apiKey);
  const brief = sharedBrief({ ...search, business: await businessOf(db, logger, workspaceId) });
  const newest = posts.toSorted(newestFirst).slice(0, PREVIEW_FINDS);
  const scored = new Map<Find, PreviewFind>();
  await eachAtOnce(newest, SCORING_AT_ONCE, signal, async (post, stopping) => {
    const { url, site, title, snippet, published } = post;
    try {
      const score = await scorePost(client, logger, stopping, brief, { title, snippet });
      scored.set(post, { ...score, url, site: SITES[site].name, title, publishedAt: published?.at ?? null });
    } catch (err) {
      if (!(err instanceof ClaudeDeclined)) throw err;
      logger.warn({ workspaceId, site, err }, 'Find left out of the preview: Claude could not score it');
    }
  });
  return newest.flatMap(post => scored.get(post) ?? []);
}
