import type { Logger } from 'pino';
import { z } from 'zod';
import type { Found } from '../search/adapter.js';
import { endingAfterStart, queryFields } from '../search/run.js';
import { spanRefusal } from '../search/window.js';
import { hasEveryWord, holdsPhrase, holdsWord } from './text.js';

/** The free sources: they need no key and cost no credits. */
export type FreeSourceId = 'hackernews' | 'mastodon' | 'bluesky';

/** What a free source looks for: the fields every search shares, with a buyer phrase that holds a word to match. */
export const sourceQuery = endingAfterStart(z.object(queryFields).refine(query => holdsWord(query.text), { message: 'must hold a word', path: ['text'] }));
export type SourceQuery = z.input<typeof sourceQuery>;
export type ValidSourceQuery = z.output<typeof sourceQuery>;

/** Where the free sources are called. Production uses SOURCE_ENDPOINTS; tests point these at local stand-ins. */
export interface SourceEndpoints {
  hackernews: string;
  /** The origins of the Mastodon instances whose hashtag timelines are read. */
  mastodon: readonly string[];
  jetstream: string;
}

/**
 * Mastodon instances that serve hashtag timelines without a sign-in (their `timelines_access.hashtag_feeds` is
 * `public`, checked 21 Dec 2026).
 */
export const SOURCE_ENDPOINTS: SourceEndpoints = {
  hackernews: 'https://hn.algolia.com/api/v1/search_by_date',
  mastodon: ['https://mastodon.social', 'https://mas.to', 'https://fosstodon.org', 'https://mastodon.online', 'https://techhub.social'],
  jetstream: 'wss://jetstream.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents'
};

export interface SourceContext {
  logger: Logger;
  endpoints: SourceEndpoints;
  signal: AbortSignal;
  /** How long one call may take. */
  timeoutMs: number;
  now: Date;
}

/** A post from a free source that matches the search. */
export interface SourceFind extends Found {
  source: FreeSourceId;
}

/** One instance or call that failed while the others went on, with the error that was logged. */
export interface SourceFailure {
  at: string;
  error: Error;
}

export interface SourceOutcome {
  finds: SourceFind[];
  failures: SourceFailure[];
}

/** Whether a post's text holds every word of the buyer phrase, and none of the phrases to leave out. */
export function matchOf(text: string, query: Pick<ValidSourceQuery, 'text' | 'exclusions'>): 'matched' | 'unmatched' | 'leftOut' {
  if (!hasEveryWord(text, query.text)) return 'unmatched';
  return leavesOut([text], query.exclusions) ? 'leftOut' : 'matched';
}

/** Whether any of the texts holds a phrase to leave out. */
export const leavesOut = (texts: readonly (string | null)[], exclusions: readonly string[]) => texts.some(text => text !== null && exclusions.some(phrase => holdsPhrase(text, phrase)));

/** The query, checked, or an error naming what is wrong with it, logged. */
export function checkedQuery(logger: Logger, source: FreeSourceId, input: SourceQuery, now: Date): ValidSourceQuery {
  const parsed = sourceQuery.safeParse(input);
  const reason = parsed.success ? spanRefusal(parsed.data, now) : z.prettifyError(parsed.error);
  if (reason === null && parsed.success) return parsed.data;
  logger.warn({ source, reason }, 'Free source search refused');
  throw new Error(`${source} search refused: ${reason}`);
}
