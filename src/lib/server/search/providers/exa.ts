import { z } from 'zod';
import { credential, envelope, parseItems, postJson, publishedField, webUrl, type ProviderCall, type SearchAdapter } from '../adapter.js';

/** Exa takes paths in its domain filter, such as facebook.com/groups. */
const domainsOf = (call: ProviderCall) => [...new Set(call.filters.map(filter => `${filter.domain}${filter.path ?? ''}`.replace(/\/$/, '')))];

const item = z.object({ title: z.string().nullable(), url: webUrl, publishedDate: publishedField, highlights: z.array(z.string()) });

/** Exa Lite search: up to 20 results a call, domains with paths, and a published-date range to the second. */
export const exa: SearchAdapter = {
  provider: 'exa',
  sitesPerCall: 1200,
  paths: true,
  sites: null,
  window: { recency: [], range: 'exact' },
  request(call, credentials, endpoints) {
    if (call.window.kind !== 'range') throw new Error('Exa takes only a date range');
    const domains = domainsOf(call);
    return postJson(endpoints.exa, { 'x-api-key': credential(credentials, 'apiKey') }, {
      query: call.text,
      type: 'lite',
      numResults: 20,
      ...(domains.length > 0 && { includeDomains: domains }),
      startPublishedDate: call.window.since.toISOString(),
      ...(!call.window.toNow && { endPublishedDate: call.window.until.toISOString() }),
      contents: { highlights: true }
    });
  },
  async parse(body) {
    const { results } = envelope('Exa', body, z.object({ results: z.array(z.unknown()) }));
    const { items, skipped } = parseItems(results, item);
    return { results: items.map(found => ({ url: found.url, title: found.title, snippet: found.highlights.join(' … '), published: found.publishedDate })), skipped, postsFetched: 0 };
  }
};
