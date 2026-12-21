import { z } from 'zod';
import { envelope, parseItems, webUrl, type ProviderRequest } from '../search/adapter.js';
import { callProvider } from '../search/http.js';
import { checkedQuery, logFinished, matchOf, type SourceContext, type SourceFailure, type SourceFind, type SourceOutcome, type SourceQuery, type ValidSourceQuery } from './source.js';
import { plainText } from './text.js';

/** The hashtags read on each instance; one call takes up to 4. */
export const MASTODON_TAGS = ['hiring', 'freelance', 'getfedihired'] as const;
/** The most statuses one page holds, as the docs give it. */
const PER_PAGE = 40;
/** Pages read on one instance before the rest is left, logged: 200 posts, well past what 15 minutes brings. */
const MAX_PAGES = 5;

const status = z.object({
  id: z.string().min(1),
  uri: z.string().min(1),
  url: webUrl,
  created_at: z.iso.datetime({ offset: true }).transform(text => new Date(text)),
  content: z.string(),
  spoiler_text: z.string()
});
type Status = z.output<typeof status>;

function requestOf(origin: string, maxId: string | null): ProviderRequest {
  const [first, ...more] = MASTODON_TAGS;
  const url = new URL(`/api/v1/timelines/tag/${first}`, origin);
  const params = new URLSearchParams({ limit: String(PER_PAGE) });
  for (const tag of more) params.append('any[]', tag);
  if (maxId !== null) params.set('max_id', maxId);
  url.search = params.toString();
  return { url, method: 'GET', headers: { accept: 'application/json' }, body: null };
}

const textOf = (post: Status) => plainText(`${post.spoiler_text}\n${post.content}`);

/**
 * Reads the hiring hashtag timelines of each Mastodon instance that serves them without a sign-in, and keeps the posts
 * holding every word of the buyer phrase. A post reached through several instances is kept once. An instance that
 * fails is logged and named in the outcome while the others go on; when every instance fails, the search throws.
 */
export async function searchMastodon(context: SourceContext, input: SourceQuery): Promise<SourceOutcome> {
  const { logger } = context;
  const query = checkedQuery(logger, 'mastodon', input, context.now);
  const finds = new Map<string, SourceFind>();
  const failures: SourceFailure[] = [];
  const counts = { read: 0, skipped: 0, unmatched: 0, leftOut: 0 };
  const instances = context.endpoints.mastodon;
  if (instances.length === 0) {
    logger.error({ source: 'mastodon' }, 'No Mastodon instance is set');
    throw new Error('No Mastodon instance is set');
  }
  const keep = (posts: readonly Status[]) => {
    for (const post of posts) {
      const text = textOf(post);
      const match = matchOf(text, query);
      if (match !== 'matched') counts[match] += 1;
      else if (!finds.has(post.uri)) finds.set(post.uri, { url: post.url, title: null, snippet: text, published: { at: post.created_at, precision: 'time' }, source: 'mastodon' });
    }
  };
  let failed = 0;
  for (const origin of instances) {
    let whole: boolean;
    try {
      whole = await readInstance(context, origin, query, counts, keep);
    } catch (err) {
      // A search called off stops here, rather than read as every instance failing.
      if (context.signal.aborted) throw err;
      logger.warn({ source: 'mastodon', instance: origin, err }, 'Mastodon instance failed');
      failures.push({ at: origin, error: new Error(`Mastodon instance ${origin} failed`, { cause: err }) });
      failed += 1;
      continue;
    }
    if (!whole) failures.push({ at: origin, error: new Error(`Mastodon instance ${origin} has more posts in the span than ${MAX_PAGES} pages hold`) });
  }
  if (failed === instances.length) {
    logger.error({ source: 'mastodon', instances: failures.map(failure => failure.at) }, 'Every Mastodon instance failed');
    throw new AggregateError(failures.map(failure => failure.error), 'Every Mastodon instance failed');
  }
  logFinished(logger, 'mastodon', { finds: finds.size, failed, ...counts });
  return { finds: [...finds.values()], failures };
}

/**
 * Hands on the instance's posts in the span, newest first, page by page until one reaches back past its start; so the
 * pages read before a failure are kept. False when MAX_PAGES did not reach the start.
 */
async function readInstance(
  context: SourceContext,
  origin: string,
  query: ValidSourceQuery,
  counts: { read: number; skipped: number },
  keep: (posts: readonly Status[]) => void
): Promise<boolean> {
  const until = query.until ?? context.now;
  let maxId: string | null = null;
  for (let page = 1; ; page += 1) {
    const body = await callProvider(context.logger, requestOf(origin, maxId), { name: `Mastodon (${new URL(origin).host})`, signal: context.signal, timeoutMs: context.timeoutMs });
    const posts = envelope('Mastodon', body, z.array(z.unknown()));
    const { items, skipped } = parseItems(posts, status);
    counts.read += items.length;
    counts.skipped += skipped;
    // With no post to read an id from, there is no next page to ask for.
    if (posts.length > 0 && items.length === 0) throw new Error(`Mastodon sent a page of ${posts.length} posts with none that could be read`);
    keep(items.filter(post => post.created_at >= query.since && post.created_at <= until));
    const oldest = items.at(-1);
    if (oldest === undefined || oldest.created_at < query.since) return true;
    if (page === MAX_PAGES) {
      context.logger.warn({ source: 'mastodon', instance: origin, pages: page, oldest: oldest.created_at }, 'Free source results cut short');
      return false;
    }
    maxId = oldest.id;
  }
}
