import { z } from 'zod';
import { envelope, parseItems, type ProviderRequest } from '../search/adapter.js';
import { callProvider } from '../search/http.js';
import { DAY_MS } from '../search/window.js';
import { checkedQuery, leavesOut, logFinished, matchOf, type SourceContext, type SourceFailure, type SourceFind, type SourceOutcome, type SourceQuery, type ValidSourceQuery } from './source.js';
import { plainText } from './text.js';

const NAME = 'Hacker News';
/** Algolia's most hits a page, which is also the most it returns for one query, so one page holds them all. */
const PER_CALL = 1000;
const SEEKING = /^SEEKING FREELANCER\b/i;
/** How long into a month its freelancer thread may still be missing: it goes up on the month's first weekday. */
export const THREAD_GRACE_MS = 4 * DAY_MS;
/** Whether a comment, which has no text once deleted, is someone hiring. */
const seeking = (text: string | null | undefined) => text != null && SEEKING.test(plainText(text));

const answer = z.object({ hits: z.array(z.unknown()), nbHits: z.number().int().nonnegative() });
const id = z.string().regex(/^\d+$/);
const hit = z.object({
  objectID: id,
  created_at_i: z.number().int().positive(),
  title: z.string().nullish(),
  story_title: z.string().nullish(),
  story_text: z.string().nullish(),
  comment_text: z.string().nullish(),
  parent_id: z.number().int().nullish()
});
const thread = z.object({ objectID: id, title: z.string(), num_comments: z.number().int().nonnegative() });
type Hit = z.output<typeof hit>;

const seconds = (time: Date) => Math.floor(time.getTime() / 1000);
const between = (since: Date, until: Date) => `created_at_i>=${seconds(since)},created_at_i<=${seconds(until)}`;

function requestOf(endpoint: string, params: Record<string, string>): ProviderRequest {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ ...params, hitsPerPage: String(PER_CALL) }).toString();
  return { url, method: 'GET', headers: { accept: 'application/json' }, body: null };
}

/** The title of the monthly "Ask HN: Freelancer? Seeking freelancer?" thread for the month a time falls in. */
export function threadTitle(time: Date): string {
  return `Ask HN: Freelancer? Seeking freelancer? (${time.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })})`;
}

/** The first moment of every month the span touches, in UTC. */
export function monthsOf(since: Date, until: Date): Date[] {
  const months: Date[] = [];
  for (let at = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth())); at <= until; at = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1))) months.push(at);
  return months;
}

const itemUrl = (item: string) => {
  const url = new URL('https://news.ycombinator.com/item');
  url.searchParams.set('id', item);
  return url.toString();
};

const findOf = (found: Hit): SourceFind => ({
  url: itemUrl(found.objectID),
  title: found.title ?? found.story_title ?? null,
  snippet: plainText(found.comment_text ?? found.story_text ?? ''),
  published: { at: new Date(found.created_at_i * 1000), precision: 'time' },
  source: 'hackernews'
});

/**
 * Searches Hacker News through its free Algolia API: stories and comments that match the buyer phrase, and every
 * top-level "SEEKING FREELANCER" comment in the monthly Freelancer thread of each month the span touches, whatever its
 * words, since each one is someone hiring; those are in English, so a search in another language leaves them out. Throws, after logging, when the query is invalid or any call fails.
 */
export async function searchHackerNews(context: SourceContext, input: SourceQuery): Promise<SourceOutcome> {
  const { logger } = context;
  const query = checkedQuery(logger, 'hackernews', input, context.now);
  const until = query.until ?? context.now;
  const counts = { skipped: 0, unmatched: 0, leftOut: 0 };
  const finds = new Map<string, SourceFind>();
  const cutShort: SourceFailure[] = [];
  // Search hits must hold every word of the phrase, as on the other sources; thread comments are kept whatever their
  // words. Only what a hit says itself is matched: a comment's title is its thread's.
  const keep = (hits: readonly Hit[], wordsNeeded: boolean) => {
    for (const found of hits) {
      const find = findOf(found);
      const text = [found.title, find.snippet].join('\n');
      const outcome = wordsNeeded ? matchOf(text, query) : leavesOut(text, query.exclusions) ? 'leftOut' : 'matched';
      if (outcome === 'matched') finds.set(find.url, find);
      else counts[outcome] += 1;
    }
  };
  // `at` names the call in the outcome when Algolia matched more than it sent.
  const call = async <T>(label: string, params: Record<string, string>, item: z.ZodType<T>, at = label) => {
    try {
      const body = envelope(NAME, await callProvider(logger, requestOf(context.endpoints.hackernews, params), { name: NAME, signal: context.signal, timeoutMs: context.timeoutMs }), answer);
      if (body.nbHits > body.hits.length) {
        logger.warn({ source: 'hackernews', call: label, matched: body.nbHits, returned: body.hits.length }, 'Free source results cut short');
        cutShort.push({ at, error: new Error(`Hacker News matched ${body.nbHits} hits and sent ${body.hits.length}`) });
      }
      const { items, skipped } = parseItems(body.hits, item);
      counts.skipped += skipped;
      return items;
    } catch (err) {
      logger.warn({ source: 'hackernews', call: label, err }, 'Free source search stopped');
      throw err;
    }
  };

  keep(await call('search', { query: query.text, tags: '(story,comment)', numericFilters: between(query.since, until) }, hit), true);
  const { threads, failures } = query.language === 'en' ? await freelancerThreads(context, query, until, (params, item) => call('threads', params, item)) : { threads: [], failures: [] };
  for (const { objectID, title } of threads) {
    const comments = await call('thread', { tags: `comment,story_${objectID}`, numericFilters: between(query.since, until) }, hit, title);
    keep(comments.filter(comment => comment.parent_id === Number(objectID) && seeking(comment.comment_text)), false);
  }
  logFinished(logger, 'hackernews', { finds: finds.size, threads: threads.length, ...counts });
  return { finds: [...finds.values()], failures: [...cutShort, ...failures] };
}

/**
 * The busiest thread titled for each month of the span. A month with none is a failure, logged and returned, once it
 * is THREAD_GRACE_MS old; before that its thread may simply not be up yet, which is logged as a warning.
 */
async function freelancerThreads(
  context: SourceContext,
  query: ValidSourceQuery,
  until: Date,
  call: (params: Record<string, string>, item: typeof thread) => Promise<z.output<typeof thread>[]>
) {
  const months = monthsOf(query.since, until);
  const posted = await call({ query: 'Freelancer Seeking freelancer', tags: 'story', numericFilters: between(months[0]!, until) }, thread);
  const threads = [];
  const failures: SourceFailure[] = [];
  for (const month of months) {
    const title = threadTitle(month);
    const busiest = posted.filter(story => story.title === title).sort((a, b) => b.num_comments - a.num_comments)[0];
    if (busiest !== undefined) threads.push(busiest);
    else if (context.now.getTime() - month.getTime() < THREAD_GRACE_MS) context.logger.warn({ source: 'hackernews', title }, 'Hacker News freelancer thread not up yet');
    else {
      context.logger.error({ source: 'hackernews', title }, 'Hacker News freelancer thread not found');
      failures.push({ at: title, error: new Error(`Hacker News has no thread titled “${title}”`) });
    }
  }
  return { threads, failures };
}
