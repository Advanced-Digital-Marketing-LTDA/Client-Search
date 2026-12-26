import { z } from 'zod';
import { credential, domainsOf, envelope, parseItems, postJson, publishedField, webUrl, type SearchAdapter } from '../adapter.js';
import { dayBounds, isoDay, NAMED_WINDOW, type Window } from '../window.js';

function timeFilter(window: Window): Record<string, string> {
  if (window.kind === 'recency') return { time_range: window.value };
  const { first, last } = dayBounds(window);
  return { start_date: isoDay(first), end_date: isoDay(last) };
}

const item = z.object({ title: z.string(), url: webUrl, content: z.string(), published_date: publishedField });

/** Tavily basic search: up to 20 results and 300 domains a call. */
export const tavily: SearchAdapter = {
  provider: 'tavily',
  sitesPerCall: 300,
  paths: false,
  sites: null,
  window: NAMED_WINDOW,
  request(call, credentials, endpoints) {
    const domains = domainsOf(call);
    return postJson(endpoints.tavily, { authorization: `Bearer ${credential(credentials, 'apiKey')}` }, {
      query: call.text,
      search_depth: 'basic',
      max_results: 20,
      include_published_date: true,
      ...(call.language !== null && { language: call.language, filter_by_language: true }),
      ...(domains.length > 0 && { include_domains: domains }),
      ...timeFilter(call.window)
    });
  },
  async parse(body) {
    const { results } = envelope('Tavily', body, z.object({ results: z.array(z.unknown()) }));
    const { items, skipped } = parseItems(results, item);
    return { results: items.map(found => ({ url: found.url, title: found.title, snippet: found.content, published: found.published_date })), skipped, postsFetched: 0 };
  }
};
