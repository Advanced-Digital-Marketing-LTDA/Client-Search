import { z } from 'zod';
import { credential, domainsOf, envelope, parseItems, postJson, publishedField, webUrl, type SearchAdapter } from '../adapter.js';
import type { Language } from '../../../search/languages.js';
import { NAMED_WINDOW } from '../window.js';
import { freshness } from './brave.js';

// The docs leave every field optional; a result with no link is not a find, so only the link is required.
const item = z.object({ url: webUrl, title: z.string().nullish(), description: z.string().nullish(), page_age: publishedField });

/** You.com has no code for Portuguese alone. */
const LANGUAGE: Record<Language, string> = { en: 'EN', es: 'ES', pt: 'PT-BR' };

/** You.com Web Search: up to 20 results and 500 domains a call. */
export const youcom: SearchAdapter = {
  provider: 'youcom',
  sitesPerCall: 500,
  paths: false,
  sites: null,
  window: NAMED_WINDOW,
  request(call, credentials, endpoints) {
    const domains = domainsOf(call);
    return postJson(endpoints.youcom, { 'x-api-key': credential(credentials, 'apiKey') }, {
      query: call.text,
      count: 20,
      freshness: freshness(call.window),
      ...(call.language !== null && { language: LANGUAGE[call.language] }),
      ...(domains.length > 0 && { include_domains: domains })
    });
  },
  async parse(body) {
    // The docs leave `results` and `web` optional: a search with no web results leaves them out.
    const { results } = envelope('You.com', body, z.object({ results: z.object({ web: z.array(z.unknown()).optional() }).optional() }));
    const { items, skipped } = parseItems(results?.web ?? [], item);
    return { results: items.map(found => ({ url: found.url, title: found.title ?? null, snippet: found.description ?? '', published: found.page_age })), skipped, postsFetched: 0 };
  }
};
