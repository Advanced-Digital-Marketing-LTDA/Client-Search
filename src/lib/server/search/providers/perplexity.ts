import { z } from 'zod';
import { credential, domainsOf, envelope, parseItems, postJson, publishedField, webUrl, type SearchAdapter } from '../adapter.js';
import { DAY_MS, dayBounds, HOUR_MS, type Window } from '../window.js';

const usDay = (time: Date) => {
  const iso = time.toISOString();
  return `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
};

function timeFilter(window: Window): Record<string, string> {
  if (window.kind === 'recency') return { search_recency_filter: window.value };
  const { first, last } = dayBounds(window);
  const filter: Record<string, string> = { search_after_date_filter: usDay(first) };
  if (!window.toNow) filter.search_before_date_filter = usDay(last);
  return filter;
}

const item = z.object({ title: z.string(), url: webUrl, snippet: z.string(), date: publishedField });

/** Perplexity Search API, Fast: up to 20 results and 20 domains a call. */
export const perplexity: SearchAdapter = {
  provider: 'perplexity',
  sitesPerCall: 20,
  paths: false,
  sites: null,
  window: {
    recency: [
      { value: 'hour', ms: HOUR_MS },
      { value: 'day', ms: DAY_MS },
      { value: 'week', ms: 7 * DAY_MS },
      { value: 'month', ms: 28 * DAY_MS },
      { value: 'year', ms: 365 * DAY_MS }
    ],
    range: 'day'
  },
  request(call, credentials, endpoints) {
    const domains = domainsOf(call);
    return postJson(endpoints.perplexity, { authorization: `Bearer ${credential(credentials, 'apiKey')}` }, {
      query: call.text,
      max_results: 20,
      search_type: 'fast',
      ...(call.language !== null && { search_language_filter: [call.language] }),
      ...(domains.length > 0 && { search_domain_filter: domains }),
      ...timeFilter(call.window)
    });
  },
  async parse(body) {
    const { results } = envelope('Perplexity', body, z.object({ results: z.array(z.unknown()) }));
    const { items, skipped } = parseItems(results, item);
    return { results: items.map(found => ({ url: found.url, title: found.title, snippet: found.snippet, published: found.date })), skipped, postsFetched: 0 };
  }
};
