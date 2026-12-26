import { z } from 'zod';
import { credential, envelope, operatorQuery, parseItems, publishedField, webUrl, type SearchAdapter } from '../adapter.js';
import type { Language } from '../../../search/languages.js';
import { DAY_MS, dayBounds, isoDay, type Window } from '../window.js';

/** A recency value, or a range of days written YYYY-MM-DDtoYYYY-MM-DD. */
export function freshness(window: Window): string {
  if (window.kind === 'recency') return window.value;
  const { first, last } = dayBounds(window);
  return `${isoDay(first)}to${isoDay(last)}`;
}

/** Brave has no code for Portuguese alone. */
const SEARCH_LANG: Record<Language, string> = { en: 'en', es: 'es', pt: 'pt-br' };

const item = z.object({ title: z.string(), url: webUrl, description: z.string(), page_age: publishedField });

/** Brave Web Search: one site a call through site:, up to 20 results. */
export const brave: SearchAdapter = {
  provider: 'brave',
  sitesPerCall: 1,
  paths: false,
  sites: null,
  window: {
    recency: [
      { value: 'pd', ms: DAY_MS },
      { value: 'pw', ms: 7 * DAY_MS },
      { value: 'pm', ms: 31 * DAY_MS },
      { value: 'py', ms: 365 * DAY_MS }
    ],
    range: 'day'
  },
  request(call, credentials, endpoints) {
    const url = new URL(endpoints.brave);
    // Plain text, so a phrase to leave out is not hidden by the <strong> tags Brave adds to matches by default.
    url.search = new URLSearchParams({ q: operatorQuery(call, false), count: '20', freshness: freshness(call.window), text_decorations: 'false', ...(call.language !== null && { search_lang: SEARCH_LANG[call.language] }) }).toString();
    return { url, method: 'GET', headers: { accept: 'application/json', 'x-subscription-token': credential(credentials, 'apiKey') }, body: null };
  },
  async parse(body) {
    // The docs list `web` as optional: a search with no web results leaves it out.
    const { web } = envelope('Brave', body, z.object({ type: z.literal('search'), web: z.object({ results: z.array(z.unknown()) }).optional() }));
    const { items, skipped } = parseItems(web?.results ?? [], item);
    return { results: items.map(found => ({ url: found.url, title: found.title, snippet: found.description, published: found.page_age })), skipped, postsFetched: 0 };
  }
};
