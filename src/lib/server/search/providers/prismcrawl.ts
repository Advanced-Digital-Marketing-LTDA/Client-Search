import type { Logger } from 'pino';
import { z } from 'zod';
import { envelope, parseItems, postJson, webUrl, type Found } from '../adapter.js';
import { callProvider } from '../http.js';

/** Where PrismCrawl reads Google's results. Production uses this; tests point it at a local stand-in. */
export const PRISMCRAWL_ENDPOINT = 'https://api.prismcrawl.com/v1/google/search';
/** The provider's name, as errors and logs give it. */
export const PRISMCRAWL = 'PrismCrawl';
/** How many results Google's pages are apart. */
export const PAGE_SIZE = 10;

/** What a call needs besides what it asks. */
export interface PrismCrawl {
  logger: Logger;
  endpoint: string;
  apiKey: string;
  signal: AbortSignal;
  timeoutMs: number;
}

/** One page of Google's results: the query, the two-letter code of the country it is searched from, and the page, from 0. */
export interface GooglePage {
  query: string;
  country: string;
  page: number;
}

export type GoogleResult = Pick<Found, 'url' | 'snippet'> & { title: string };

const answer = z.object({ success: z.literal(true), data: z.object({ content: z.object({ results: z.array(z.unknown()), has_next_page: z.boolean() }) }) });
const item = z.object({ url: webUrl, title: z.string(), snippet: z.string() });

/**
 * One page of Google's results, and whether Google has another. The query is searched as it is written, uncorrected, and
 * PrismCrawl is told to keep neither it nor its results. Throws, after logging, as `callProvider` does and when the answer or every result in it does not fit.
 */
export async function googlePage({ logger, endpoint, apiKey, signal, timeoutMs }: PrismCrawl, { query, country, page }: GooglePage): Promise<{ results: GoogleResult[]; more: boolean }> {
  const request = postJson(endpoint, { 'x-api-key': apiKey }, { query, gl: country, start: page * PAGE_SIZE, device: 'desktop', nfpr: 1, zero_trace: true });
  const { content } = envelope(PRISMCRAWL, await callProvider(logger, request, { name: PRISMCRAWL, signal, timeoutMs }), answer).data;
  const { items, skipped } = parseItems(content.results, item);
  if (skipped > 0 && items.length === 0) throw new Error(`None of the ${skipped} results ${PRISMCRAWL} gave can be read`);
  if (skipped > 0) logger.warn({ provider: PRISMCRAWL, skipped }, 'Google results left out');
  return { results: items, more: content.has_next_page };
}
