import { z } from 'zod';
import { credential, domainsOf, envelope, parseItems, postJson, publishedField, webUrl, type SearchAdapter } from '../adapter.js';
import { DAY_MS } from '../window.js';
import { freshness } from './brave.js';

const item = z.object({ url: webUrl, title: z.string(), description: z.string(), page_age: publishedField });

/** You.com Web Search: up to 20 results and 500 domains a call. */
export const youcom: SearchAdapter = {
  provider: 'youcom',
  sitesPerCall: 500,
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
    return postJson(endpoints.youcom, { 'x-api-key': credential(credentials, 'apiKey') }, {
      query: call.text,
      count: 20,
      freshness: freshness(call.window),
      ...(domains.length > 0 && { include_domains: domains })
    });
  },
  async parse(body) {
    const { results } = envelope('You.com', body, z.object({ results: z.object({ web: z.array(z.unknown()) }) }));
    const { items, skipped } = parseItems(results.web, item);
    return { results: items.map(found => ({ url: found.url, title: found.title, snippet: found.description, published: found.page_age })), skipped, postsFetched: 0 };
  }
};
