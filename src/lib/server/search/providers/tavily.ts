import { z } from 'zod';
import { credential, domainsOf, envelope, parseItems, postJson, publishedField, webUrl, type SearchAdapter } from '../adapter.js';
import { DAY_MS, dayBounds, isoDay, type Window } from '../window.js';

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
  window: {
    recency: [
      { value: 'day', ms: DAY_MS },
      { value: 'week', ms: 7 * DAY_MS },
      { value: 'month', ms: 28 * DAY_MS },
      { value: 'year', ms: 365 * DAY_MS }
    ],
    range: 'day'
  },
  request(call, credentials, endpoints) {
    const domains = domainsOf(call);
    return postJson(endpoints.tavily, { authorization: `Bearer ${credential(credentials, 'apiKey')}` }, {
      query: call.text,
      search_depth: 'basic',
      max_results: 20,
      include_published_date: true,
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
