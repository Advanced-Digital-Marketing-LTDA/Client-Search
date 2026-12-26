import { z } from 'zod';
import { credential, domainsOf, envelope, parseItems, postJson, publishedField, webUrl, type SearchAdapter } from '../adapter.js';
import { LANGUAGE_NAMES } from '../../../search/languages.js';
import { dayBounds, isoDay } from '../window.js';

const item = z.object({ url: webUrl, title: z.string().nullable(), publish_date: publishedField, excerpts: z.array(z.string()) });

/** Parallel Search, Turbo: up to 20 results and 200 domains a call, and a first day with no last one. */
export const parallel: SearchAdapter = {
  provider: 'parallel',
  sitesPerCall: 200,
  paths: false,
  sites: null,
  window: { recency: [], range: 'after' },
  request(call, credentials, endpoints) {
    if (call.window.kind !== 'range') throw new Error('Parallel takes only a first day');
    const domains = domainsOf(call);
    return postJson(endpoints.parallel, { 'x-api-key': credential(credentials, 'apiKey') }, {
      objective: call.language === null ? call.text : `${call.text}. Only posts written in ${LANGUAGE_NAMES[call.language]}.`,
      search_queries: [call.text],
      mode: 'turbo',
      advanced_settings: {
        source_policy: { ...(domains.length > 0 && { include_domains: domains }), after_date: isoDay(dayBounds(call.window).first) },
        max_results: 20
      }
    });
  },
  async parse(body) {
    const { results } = envelope('Parallel', body, z.object({ results: z.array(z.unknown()) }));
    const { items, skipped } = parseItems(results, item);
    return { results: items.map(found => ({ url: found.url, title: found.title, snippet: found.excerpts.join(' … '), published: found.publish_date })), skipped, postsFetched: 0 };
  }
};
